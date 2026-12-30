import Valkey, { Cluster } from 'iovalkey';
import { callHfeForKey } from '../execution/hash-field-ttl';
import type { SampleValidationResult, SampleKeyResult, SampleKeyStatus } from '@betterdb/shared';
import { describeStreamGroups } from '../execution/stream-metadata';

const TYPE_BATCH_SIZE = 100;
const CLUSTER_TYPE_CONCURRENCY = 50;
const MAX_ISSUES = 50;
const LARGE_KEY_THRESHOLD = 100;

/**
 * Spot-check a random sample of keys: type match + value comparison on target, and whether
 * the key expires on both sides. Per-key value-read errors are captured as 'missing' with
 * detail. Failing to enumerate or TYPE the source sample (SCAN, DBSIZE, TYPE)
 * rejects, so an unreadable source is never reported as a clean sample.
 *
 * Key names stay Buffers: a name that is not valid UTF-8 (Java serialization, for example)
 * names no key at all once it has been decoded.
 *
 * A cluster source (a Cluster client, as createTargetClient() builds it) is
 * sampled on every master: SCAN runs on every master (it is node-local), and the
 * budget is split by each master's DBSIZE (see splitSampleBudget). TYPE and value
 * reads go through the Cluster client so MOVED/ASK during a slot migration or
 * failover are followed instead of being reported as missing keys.
 */
export async function validateSample(
  sourceClient: Valkey,
  targetClient: Valkey,
  sampleSize: number = 500,
): Promise<SampleValidationResult> {
  // 1. Collect sample keys from source via SCAN with random starting cursor
  const keys = await collectSampleKeysAcrossMasters(sourceClient, sampleSize);

  if (keys.length === 0) {
    return { sampledKeys: 0, matched: 0, missing: 0, typeMismatches: 0, valueMismatches: 0, issues: [] };
  }

  // 2. Batch TYPE lookup on source (a Cluster pipeline cannot span slots)
  const sourceTypes = isCluster(sourceClient)
    ? await batchTypeViaCluster(sourceClient, keys)
    : await batchType(sourceClient, keys);

  // 3. Validate each key against target
  let matched = 0;
  let missing = 0;
  let typeMismatches = 0;
  let valueMismatches = 0;
  const issues: SampleKeyResult[] = [];

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const sourceType = sourceTypes[i];

    if (sourceType === 'none') {
      // Key expired between SCAN and TYPE — skip, don't count toward any outcome
      continue;
    }

    try {
      const result = await validateKey(sourceClient, targetClient, key, sourceType);

      // Expired or deleted on the source in the meantime: there is nothing left to compare.
      if (result.status !== 'match' && (await sourceClient.type(key)) === 'none') continue;

      switch (result.status) {
        case 'match':
          matched++;
          break;
        case 'missing':
          missing++;
          if (issues.length < MAX_ISSUES) issues.push(result);
          break;
        case 'type_mismatch':
          typeMismatches++;
          if (issues.length < MAX_ISSUES) issues.push(result);
          break;
        case 'value_mismatch':
          valueMismatches++;
          if (issues.length < MAX_ISSUES) issues.push(result);
          break;
      }
    } catch {
      // Risk mitigation: never throw — count as missing on error
      missing++;
      if (issues.length < MAX_ISSUES) {
        issues.push({ key: key.toString(), type: sourceType, status: 'missing', detail: 'error checking key' });
      }
    }
  }

  return {
    sampledKeys: matched + missing + typeMismatches + valueMismatches,
    matched,
    missing,
    typeMismatches,
    valueMismatches,
    issues,
  };
}

// ── Helpers ──

function isCluster(client: Valkey): boolean {
  // createTargetClient() casts Cluster to Valkey, so narrow from unknown.
  const maybeCluster: unknown = client;
  return maybeCluster instanceof Cluster;
}

async function collectSampleKeysAcrossMasters(client: Valkey, sampleSize: number): Promise<Buffer[]> {
  const maybeCluster: unknown = client;
  if (!(maybeCluster instanceof Cluster)) return collectSampleKeys(client, sampleSize);
  const masters = maybeCluster.nodes('master');
  if (masters.length === 0) throw new Error('No cluster masters available to sample keys');
  const sizes = await Promise.all(masters.map((node) => node.dbsize()));
  const quotas = splitSampleBudget(sampleSize, sizes);
  const perMaster = await Promise.all(
    masters.map((node, index) => (quotas[index] > 0 ? collectSampleKeys(node, quotas[index]) : [])),
  );
  return perMaster.flat();
}

/**
 * Split a sample budget across nodes in proportion to their key counts. Every
 * node that holds keys gets at least one sample while the budget allows, so a
 * small shard that never reached the target is still caught. Quotas never
 * exceed a node's key count and add up to min(total, sum of key counts).
 */
export function splitSampleBudget(total: number, sizes: number[]): number[] {
  const quotas = sizes.map(() => 0);
  const keyTotal = sizes.reduce((sum, size) => sum + Math.max(0, size), 0);
  let budget = Math.min(Math.max(0, Math.floor(total)), keyTotal);
  if (budget === 0) return quotas;

  const nonEmpty = sizes.filter((size) => size > 0).length;
  if (budget >= nonEmpty) {
    sizes.forEach((size, index) => {
      if (size > 0) quotas[index] = 1;
    });
    budget -= nonEmpty;
  }

  // Largest-remainder split of what is left, by the keys not yet counted.
  const remaining = sizes.map((size, index) => Math.max(0, size - quotas[index]));
  const remainingTotal = remaining.reduce((sum, size) => sum + size, 0);
  if (budget === 0 || remainingTotal === 0) return quotas;
  const shares = remaining.map((size) => (budget * size) / remainingTotal);
  let left = budget;
  shares.forEach((share, index) => {
    const whole = Math.floor(share);
    quotas[index] += whole;
    left -= whole;
  });
  const byRemainder = shares
    .map((share, index) => ({ index, remainder: share - Math.floor(share) }))
    .sort((a, b) => b.remainder - a.remainder);
  for (const { index } of byRemainder) {
    if (left === 0) break;
    if (quotas[index] < sizes[index]) {
      quotas[index] += 1;
      left -= 1;
    }
  }
  return quotas;
}

async function collectSampleKeys(client: Valkey, sampleSize: number): Promise<Buffer[]> {
  // By latin1, which has one character per byte, so different names never collide.
  const keys = new Map<string, Buffer>();
  // Skip a random number of initial SCAN iterations to avoid always sampling the same keys
  const skipIterations = Math.floor(Math.random() * 10);
  let cursor = '0';
  let skipped = 0;

  do {
    const [nextCursor, batch] = await client.scanBuffer(cursor, 'COUNT', 100);
    cursor = String(nextCursor);

    if (skipped < skipIterations) {
      skipped++;
      if (cursor === '0') break; // keyspace smaller than skip window
      continue;
    }

    for (const key of batch) {
      keys.set(key.toString('latin1'), key);
      if (keys.size >= sampleSize) return [...keys.values()];
    }
  } while (cursor !== '0');

  // If skipping caused us to collect fewer keys than needed, do a full pass
  if (keys.size < sampleSize && skipped > 0) {
    cursor = '0';
    do {
      const [nextCursor, batch] = await client.scanBuffer(cursor, 'COUNT', 100);
      cursor = String(nextCursor);
      for (const key of batch) {
        keys.set(key.toString('latin1'), key);
        if (keys.size >= sampleSize) return [...keys.values()];
      }
    } while (cursor !== '0');
  }

  return [...keys.values()];
}

async function batchType(client: Valkey, keys: Buffer[]): Promise<string[]> {
  const results: string[] = [];

  for (let i = 0; i < keys.length; i += TYPE_BATCH_SIZE) {
    const batch = keys.slice(i, i + TYPE_BATCH_SIZE);
    const pipeline = client.pipeline();
    for (const key of batch) {
      pipeline.type(key);
    }
    const pipelineResults = await pipeline.exec();
    if (!pipelineResults) throw new Error('TYPE returned no result');
    for (const [err, val] of pipelineResults) {
      if (err) throw err;
      results.push(String(val));
    }
  }

  return results;
}

/** One TYPE per key through the Cluster client (follows MOVED/ASK), in bounded chunks, order preserved. */
async function batchTypeViaCluster(client: Valkey, keys: Buffer[]): Promise<string[]> {
  const results: string[] = [];
  for (let i = 0; i < keys.length; i += CLUSTER_TYPE_CONCURRENCY) {
    const chunk = keys.slice(i, i + CLUSTER_TYPE_CONCURRENCY);
    results.push(...(await Promise.all(chunk.map((key) => client.type(key)))));
  }
  return results;
}

async function validateKey(
  source: Valkey,
  target: Valkey,
  key: Buffer,
  sourceType: string,
): Promise<SampleKeyResult> {
  const result = { key: key.toString(), type: sourceType };

  // Check target type
  const targetType = await target.type(key);

  if (targetType === 'none') {
    return { ...result, status: 'missing' };
  }

  if (targetType !== sourceType) {
    return {
      ...result,
      status: 'type_mismatch',
      detail: `source: ${sourceType}, target: ${targetType}`,
    };
  }

  // Types match — compare values based on type, then expiry
  const mismatch =
    (await compareValues(source, target, key, sourceType)) ??
    (await compareExpiry(source, target, key));
  if (mismatch) {
    return { ...result, status: 'value_mismatch', detail: mismatch };
  }

  return { ...result, status: 'match' };
}

/** TTL presence (the remaining time drifts between reads, so compare has/hasn't, not ms). */
async function compareExpiry(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceTtl, targetTtl] = await Promise.all([keyTtl(source, key), keyTtl(target, key)]);
  if (sourceTtl === null || targetTtl === null) return null;
  if (sourceTtl > 0 && targetTtl === -1) return 'TTL missing on target';
  if (sourceTtl === -1 && targetTtl > 0) return 'has a TTL on target but not on source';
  return null;
}

/** PTTL, or null when the user may not run it, so validation never fails for that. */
async function keyTtl(client: Valkey, key: Buffer): Promise<number | null> {
  try {
    return await client.pttl(key);
  } catch (err) {
    if (err instanceof Error && /NOPERM/i.test(err.message)) return null;
    throw err;
  }
}

async function compareValues(
  source: Valkey,
  target: Valkey,
  key: Buffer,
  type: string,
): Promise<string | null> {
  switch (type) {
    case 'string':
      return compareString(source, target, key);
    case 'hash':
      return compareHash(source, target, key);
    case 'list':
      return compareList(source, target, key);
    case 'set':
      return compareSet(source, target, key);
    case 'zset':
      return compareZset(source, target, key);
    case 'stream':
      return compareStream(source, target, key);
    default:
      // Unknown type — types match, skip value comparison
      return null;
  }
}

async function compareString(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceVal, targetVal] = await Promise.all([
    source.getBuffer(key),
    target.getBuffer(key),
  ]);
  if (sourceVal === null && targetVal === null) return null;
  if (sourceVal === null || targetVal === null) return 'value is null on one side';
  if (!sourceVal.equals(targetVal)) return 'string value differs';
  return null;
}

async function compareHash(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceLen, targetLen] = await Promise.all([
    source.hlen(key),
    target.hlen(key),
  ]);

  if (sourceLen > LARGE_KEY_THRESHOLD || targetLen > LARGE_KEY_THRESHOLD) {
    // Risk #3: Large key — count-only comparison
    if (Math.abs(sourceLen - targetLen) / Math.max(sourceLen, 1) > 0.05) {
      return `field count differs (source: ${sourceLen}, target: ${targetLen}). Large key — value comparison skipped (compared element count only).`;
    }
    return null;
  }

  // Use HSCAN to preserve binary field names as raw Buffers
  // (hgetallBuffer returns Record<string, Buffer> which coerces field names to UTF-8 strings)
  const sourceEntries = await scanAllHashFields(source, key);
  const targetEntries = await scanAllHashFields(target, key);

  if (sourceEntries.length !== targetEntries.length) {
    return `field count differs (source: ${sourceEntries.length}, target: ${targetEntries.length})`;
  }

  // Sort by field name bytes for deterministic comparison
  sourceEntries.sort((a, b) => a.field.compare(b.field));
  targetEntries.sort((a, b) => a.field.compare(b.field));

  // Compare all sorted fields (fully binary-safe)
  for (let i = 0; i < sourceEntries.length; i++) {
    if (!sourceEntries[i].field.equals(targetEntries[i].field)) {
      return `field names differ at index ${i}`;
    }
    if (!sourceEntries[i].value.equals(targetEntries[i].value)) {
      return `field "${sourceEntries[i].field.toString()}" value differs`;
    }
  }

  // Per-field TTL presence (values drift between reads, so compare has/hasn't, not ms).
  const names = sourceEntries.map((e) => e.field);
  const [srcTtls, tgtTtls] = await Promise.all([
    fieldTtls(source, key, names),
    fieldTtls(target, key, names),
  ]);
  if (srcTtls && tgtTtls) {
    let lost = 0;
    let extra = 0;
    for (let i = 0; i < names.length; i++) {
      if (srcTtls[i] > 0 && tgtTtls[i] === -1) lost++;
      else if (srcTtls[i] === -1 && tgtTtls[i] > 0) extra++;
    }
    if (lost > 0) return `${lost} field TTL(s) missing on target`;
    if (extra > 0) return `${extra} field(s) have a TTL on target but not on source`;
  }

  return null;
}

/**
 * HPTTL for the given fields, or null when it cannot be read (no HFE on the
 * server, ACL denial, no fields) so validation never fails on such servers.
 */
async function fieldTtls(client: Valkey, key: Buffer, names: Buffer[]): Promise<number[] | null> {
  if (names.length === 0) return null;
  try {
    // Routed through HLEN: iovalkey has no slot info for HPTTL on a cluster client.
    const raw = (await callHfeForKey(client, key, 'HPTTL', 'FIELDS', String(names.length), ...names)) as unknown[];
    return Array.isArray(raw) ? raw.map((v) => Number(v)) : null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unknown command|unknown subcommand|NOPERM/i.test(msg)) return null;
    throw err;
  }
}

async function compareList(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceLen, targetLen] = await Promise.all([
    source.llen(key),
    target.llen(key),
  ]);

  if (sourceLen > LARGE_KEY_THRESHOLD || targetLen > LARGE_KEY_THRESHOLD) {
    if (sourceLen !== targetLen) {
      return `list length differs (source: ${sourceLen}, target: ${targetLen}). Large key — value comparison skipped (compared element count only).`;
    }
    return null;
  }

  const [sourceItems, targetItems] = await Promise.all([
    source.lrangeBuffer(key, 0, -1),
    target.lrangeBuffer(key, 0, -1),
  ]);

  if (sourceItems.length !== targetItems.length) {
    return `list length differs (source: ${sourceItems.length}, target: ${targetItems.length})`;
  }

  for (let i = 0; i < sourceItems.length; i++) {
    if (!sourceItems[i].equals(targetItems[i])) {
      return `list element differs at index ${i}`;
    }
  }

  return null;
}

async function compareSet(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceCard, targetCard] = await Promise.all([
    source.scard(key),
    target.scard(key),
  ]);

  if (sourceCard > LARGE_KEY_THRESHOLD || targetCard > LARGE_KEY_THRESHOLD) {
    if (sourceCard !== targetCard) {
      return `set cardinality differs (source: ${sourceCard}, target: ${targetCard}). Large key — value comparison skipped (compared element count only).`;
    }
    return null;
  }

  const [sourceMembers, targetMembers] = await Promise.all([
    source.smembersBuffer(key),
    target.smembersBuffer(key),
  ]);

  if (sourceMembers.length !== targetMembers.length) {
    return `set cardinality differs (source: ${sourceMembers.length}, target: ${targetMembers.length})`;
  }

  // Sort by raw bytes for deterministic comparison
  sourceMembers.sort((a, b) => a.compare(b));
  targetMembers.sort((a, b) => a.compare(b));

  for (let i = 0; i < sourceMembers.length; i++) {
    if (!sourceMembers[i].equals(targetMembers[i])) {
      return 'set members differ';
    }
  }

  return null;
}

async function compareZset(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceCard, targetCard] = await Promise.all([
    source.zcard(key),
    target.zcard(key),
  ]);

  if (sourceCard > LARGE_KEY_THRESHOLD || targetCard > LARGE_KEY_THRESHOLD) {
    if (sourceCard !== targetCard) {
      return `zset cardinality differs (source: ${sourceCard}, target: ${targetCard}). Large key — value comparison skipped (compared element count only).`;
    }
    return null;
  }

  const [sourceData, targetData] = await Promise.all([
    source.callBuffer('ZRANGE', key, '0', '-1', 'WITHSCORES') as Promise<Buffer[]>,
    target.callBuffer('ZRANGE', key, '0', '-1', 'WITHSCORES') as Promise<Buffer[]>,
  ]);

  if (!sourceData && !targetData) return null;
  if (!sourceData || !targetData) return 'zset data missing on one side';
  if (sourceData.length !== targetData.length) {
    return `zset element count differs (source: ${sourceData.length / 2}, target: ${targetData.length / 2})`;
  }

  // Members and scores alternate. Servers print the same score differently (Redis 7.0 prints 0.1
  // as 0.10000000000000001, Valkey as 0.1), so scores are compared as numbers.
  for (let i = 0; i < sourceData.length; i += 2) {
    const sourceScore = String(sourceData[i + 1]);
    const targetScore = String(targetData[i + 1]);
    const sameScore = sourceScore === targetScore || Number(sourceScore) === Number(targetScore);
    if (!sourceData[i].equals(targetData[i]) || !sameScore) {
      return 'zset member or score differs';
    }
  }

  return null;
}

async function scanAllHashFields(client: Valkey, key: Buffer): Promise<Array<{ field: Buffer; value: Buffer }>> {
  const entries: Array<{ field: Buffer; value: Buffer }> = [];
  let cursor = '0';
  do {
    const [next, fields] = await client.hscanBuffer(key, cursor, 'COUNT', 100);
    cursor = String(next);
    for (let i = 0; i < fields.length; i += 2) {
      entries.push({ field: fields[i], value: fields[i + 1] });
    }
  } while (cursor !== '0');
  return entries;
}

async function compareStream(source: Valkey, target: Valkey, key: Buffer): Promise<string | null> {
  const [sourceLen, targetLen] = await Promise.all([
    source.xlen(key),
    target.xlen(key),
  ]);

  if (sourceLen !== targetLen) {
    return `stream length differs (source: ${sourceLen}, target: ${targetLen})`;
  }

  // Equal length is not enough: a stream migrated without its consumer groups
  // looks identical to XLEN but breaks every XREADGROUP after cutover.
  // describeStreamGroups() is typed for text names but hands the name to XINFO as it is.
  const name = key as unknown as string;
  const [sourceGroups, targetGroups] = await Promise.all([
    describeStreamGroups(source, name),
    describeStreamGroups(target, name),
  ]);
  if (sourceGroups !== targetGroups) {
    return `consumer groups differ (source: ${sourceGroups || 'none'}, target: ${targetGroups || 'none'})`;
  }

  return null;
}
