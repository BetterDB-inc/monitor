import calculateSlot from 'cluster-key-slot';
import Valkey from 'iovalkey';
import type { MigrationConnectionConfig } from '../migration-endpoints';
import type { ExecutionJob } from './execution-job';
import { migrateKey } from './type-handlers';
import { createHashFieldTtlContext, type HashFieldTtlContext } from './hash-field-ttl';
import { attachTlsRefresh, createClient, createTargetClient, nodeClientAuthOptions } from './client-factory';
import { MetricsParser } from '../../database/parsers/metrics.parser';
import { parseNodeAddress } from '../function-presence';
import {
  SlotCoverage,
  SlotTally,
  assignedSlots,
  nodeAddresses,
  notServedHere,
  ownServedSlots,
  slotOwners,
  slotRangesText,
  type SourceNodeAddress,
} from './slot-coverage';

const SCAN_COUNT = 500;
const TYPE_BATCH = 500;
const MIGRATE_BATCH = 50;
/**
 * A cluster node is asked which slots it still serves before the next SCAN page once
 * this long has passed since it was last asked. A page of big keys can take longer.
 */
const OWNERSHIP_CHECK_MS = 5_000;
/** How many times the slots that moved are read again before the job gives up on them. */
const MAX_CATCH_UPS = 5;
/** The wait before the first of those reads, doubled before each later one. */
const CATCH_UP_WAIT_MS = 1_000;
/** The longest of those waits, as a multiple of the first. */
const MAX_CATCH_UP_WAIT_FACTOR = 16;
/** The `cluster-node-timeout` assumed when the source does not say. */
const DEFAULT_NODE_TIMEOUT_MS = 15_000;

export interface CommandMigrationOptions {
  sourceConfig: MigrationConnectionConfig;
  targetConfig: MigrationConnectionConfig;
  sourceIsCluster: boolean;
  targetIsCluster: boolean;
  job: ExecutionJob;
  maxLogLines: number;
  catchUpWaitMs?: number;
  /**
   * How long slots that had no live primary are still waited for and read again, counted
   * from when the catch-up reads are used up, before the job fails. Defaults to twice the
   * source's `cluster-node-timeout`, the time a replica needs to take over.
   */
  failoverWaitMs?: number;
  /**
   * The run was forced past the `hfe` blocker. If the target then cannot store
   * hash field TTLs, hashes are copied without them instead of being skipped.
   * Forcing past any other blocker leaves this false.
   */
  dropFieldTtls?: boolean;
}

interface SourceNode {
  name: string;
  client: Valkey;
}

/**
 * Run a command-based migration: SCAN source → TYPE → type-specific read/write → TTL.
 * Operates entirely in-process using iovalkey. No external binary needed.
 */
export async function runCommandMigration(opts: CommandMigrationOptions): Promise<void> {
  const { sourceConfig, targetConfig, sourceIsCluster, targetIsCluster, job, maxLogLines } = opts;
  const sourceClients: Valkey[] = [];
  const sourceNodes: SourceNode[] = [];
  const onTlsRefreshError = (message: string) => log(job, maxLogLines, message);
  const targetClient = createTargetClient(targetConfig, 'BetterDB-Migration-Target', targetIsCluster, onTlsRefreshError);
  const hashFieldTtl = createHashFieldTtlContext({ dropFieldTtls: opts.dropFieldTtls === true });
  const dropConnections = () => {
    for (const client of [...sourceClients, targetClient]) client.disconnect();
  };
  job.dropConnections = dropConnections;

  const openSourceNode = async ({ host, port, hostname }: SourceNodeAddress): Promise<SourceNode> => {
    const client = new Valkey({
      host,
      port,
      ...nodeClientAuthOptions(sourceConfig, host, hostname),
      lazyConnect: true,
      connectTimeout: 10_000,
      commandTimeout: 15_000,
      connectionName: 'BetterDB-Migration-Source',
    });
    attachTlsRefresh(client, sourceConfig, host, hostname, onTlsRefreshError);
    // Register before connecting: a client whose first dial fails keeps
    // reconnecting in the background unless the outer cleanup quits it.
    sourceClients.push(client);
    try {
      await client.connect();
    } catch (err) {
      client.disconnect();
      throw err;
    }
    const node = { name: nodeName(host, port), client };
    sourceNodes.push(node);
    return node;
  };
  // Every node the copy has seen, replicas too. When none of the open clients answers
  // (each primary failed over during its own scan), the topology is read from one of these.
  const knownNodes = new Map<string, SourceNodeAddress>();
  const learnNodes = (nodesRaw: string) => {
    for (const address of nodeAddresses(nodesRaw)) knownNodes.set(nodeName(address.host, address.port), address);
  };
  const dropNode = (node: SourceNode) => {
    node.client.disconnect();
    const index = sourceNodes.findIndex((known) => known.client === node.client);
    if (index >= 0) sourceNodes.splice(index, 1);
  };
  /** The slot owners now, from an open client or else from any node seen so far. */
  const currentOwners = async (): Promise<Map<number, SourceNodeAddress>> => {
    for (const node of [...sourceNodes]) {
      try {
        const nodesRaw = (await node.client.call('CLUSTER', 'NODES')) as string;
        learnNodes(nodesRaw);
        return slotOwners(nodesRaw);
      } catch {
        // Try the next one.
      }
    }
    for (const [name, address] of knownNodes) {
      if (sourceNodes.some((node) => node.name === name)) continue;
      let node: SourceNode | undefined;
      try {
        node = await openSourceNode(address);
        const nodesRaw = (await node.client.call('CLUSTER', 'NODES')) as string;
        learnNodes(nodesRaw);
        return slotOwners(nodesRaw);
      } catch {
        if (node) dropNode(node);
      }
    }
    throw new Error('No node of the source cluster answered, so its slot owners could not be read');
  };
  // The slots the copy owes, from the first view of the cluster.
  let expected = new Set<number>();

  try {
    if (job.tunnelError !== undefined) return;
    await targetClient.connect();
    log(job, maxLogLines, `Connected to target${targetIsCluster ? ' (cluster mode)' : ''}`);

    // Build source clients (one per cluster master, or single standalone)
    if (sourceIsCluster) {
      const discoveryClient = createClient(sourceConfig, 'BetterDB-Migration-Discovery', onTlsRefreshError);
      try {
        // Inside the try so a failed first dial still reaches the cleanup below
        // and stops iovalkey's reconnect loop.
        await discoveryClient.connect();
        const nodesRaw = await discoveryClient.call('CLUSTER', 'NODES') as string;
        learnNodes(nodesRaw);
        expected = assignedSlots(nodesRaw);
        const masters = parseClusterMasters(nodesRaw);
        log(job, maxLogLines, `Cluster mode: ${masters.length} master(s) detected`);
        for (const master of masters) await openSourceNode(master);
      } finally {
        if (discoveryClient.status === 'ready') {
          await discoveryClient.quit().catch(() => discoveryClient.disconnect());
        } else {
          discoveryClient.disconnect();
        }
      }
    } else {
      const client = createClient(sourceConfig, 'BetterDB-Migration-Source', onTlsRefreshError);
      // Register before connecting so the outer cleanup quits it, and stop the
      // reconnect loop iovalkey starts when the first dial fails.
      sourceClients.push(client);
      if (job.tunnelError !== undefined) return;
      try {
        await client.connect();
      } catch (err) {
        client.disconnect();
        throw err;
      }
    }

    log(job, maxLogLines, `Connected to source (${sourceClients.length} node(s))`);

    // Count total keys across all source nodes for progress tracking
    let totalKeys = 0;
    for (const client of sourceClients) {
      const dbsize = await client.dbsize();
      totalKeys += dbsize;
    }
    job.totalKeys = totalKeys;
    log(job, maxLogLines, `Total keys to migrate: ${totalKeys.toLocaleString()}`);

    if (isCancelled(job)) return;

    if (totalKeys === 0) {
      log(job, maxLogLines, 'No keys to migrate');
      job.progress = 100;
      return;
    }

    // Scan and migrate each source node
    let keysProcessed = 0;
    let keysSkipped = 0;
    const coverage = new SlotCoverage();
    // The counts of the cluster node being scanned, per slot.
    let tally: SlotTally | null = null;

    const count = (key: string, outcome: 'transferred' | 'skipped' | 'gone') => {
      keysProcessed++;
      if (outcome === 'transferred') job.keysTransferred++;
      if (outcome === 'skipped') {
        keysSkipped++;
        job.keysSkipped = keysSkipped;
      }
      tally?.add(calculateSlot(key), outcome);
    };
    /** Take a scan's counts of every slot but `kept` back out of the totals. */
    const uncount = (scanned: SlotTally, kept: ReadonlySet<number>) => {
      const extra = scanned.except(kept);
      keysProcessed -= extra.processed;
      keysSkipped -= extra.skipped;
      job.keysSkipped = keysSkipped;
      job.keysTransferred -= extra.transferred;
    };

    /** Copy the keys of one node, all of them or only those of `wanted`. Returns false when the job was cancelled. */
    const copyNode = async (client: Valkey, name: string, wanted: ReadonlySet<number> | null): Promise<boolean> => {
      let checkedAt = Date.now();
      const pages = keyPages(client, wanted);
      for (;;) {
        if (isCancelled(job)) return false;

        // A read of a few slots, page by page, asks before each of its pages.
        if (sourceIsCluster && (wanted !== null || Date.now() - checkedAt >= OWNERSHIP_CHECK_MS)) {
          checkedAt = Date.now();
          // A node that serves no slot any more (its shard failed over) has nothing left to read.
          if (coverage.observe(name, await servedBy(client)) === 0) return true;
        }

        const page = await pages.next();
        if (page.done) break;

        // A slot an earlier read covered is copied already. Reading it again would risk
        // that copy for nothing: a list is deleted on the target before it is read, and a
        // failure of that second read would leave it missing.
        const keys = sourceIsCluster
          ? page.value.filter((key) => !coverage.isCovered(calculateSlot(key)))
          : page.value;
        if (keys.length === 0) continue;

        // The key is on another node now. It is not counted here: its slot is no
        // longer covered by this node, so it is read again from its new owner.
        const movedAway = (key: string) => {
          coverage.lose(name, calculateSlot(key));
          checkedAt = 0;
        };

        // A read failed and the node is gone: the rest of its keys would fail the same
        // way, one slow timeout at a time. A single slow key leaves the client ready.
        const disconnected = () => sourceIsCluster && client.status !== 'ready';

        // Batch TYPE lookup
        const types = await batchType(client, keys);
        const unread = types.find(({ error }) => error !== undefined && !notServedHere(error));
        if (unread && disconnected()) throw new Error(unread.error);

        // Migrate keys in parallel batches for throughput
        for (let batchStart = 0; batchStart < keys.length; batchStart += MIGRATE_BATCH) {
          if (isCancelled(job)) return false;

          const batchEnd = Math.min(batchStart + MIGRATE_BATCH, keys.length);
          const batchPromises: Promise<void>[] = [];
          let lost: string | undefined;

          for (let i = batchStart; i < batchEnd; i++) {
            const key = keys[i];
            const { type, error } = types[i];

            if (sourceIsCluster && notServedHere(error)) {
              movedAway(key);
              continue;
            }

            if (error !== undefined) {
              count(key, 'skipped');
              log(job, maxLogLines, `SKIP ${key}: could not read its type: ${error}`);
              continue;
            }

            if (type === 'none') {
              // Key expired between SCAN and TYPE
              count(key, 'gone');
              continue;
            }

            batchPromises.push(
              migrateKey(client, targetClient, key, type, { hashFieldTtl }).then(result => {
                if (result.ok) {
                  count(key, 'transferred');
                  if (result.warning) {
                    log(job, maxLogLines, `WARN ${key} (${type}): ${result.warning}`);
                  }
                } else if (sourceIsCluster && notServedHere(result.error)) {
                  movedAway(key);
                } else if (disconnected()) {
                  lost = result.error;
                } else {
                  count(key, 'skipped');
                  log(job, maxLogLines, `SKIP ${key} (${type}): ${result.error}`);
                }
              }),
            );
          }

          await Promise.all(batchPromises);
          if (lost !== undefined) throw new Error(lost);
          job.progress = Math.min(99, Math.round((keysProcessed / totalKeys) * 100));
        }

        // Periodic progress log
        if (keysProcessed % 5000 < keys.length) {
          log(job, maxLogLines,
            `Progress: ${keysProcessed.toLocaleString()}/${totalKeys.toLocaleString()} keys ` +
            `(${job.keysTransferred.toLocaleString()} transferred, ${keysSkipped} skipped)`);
        }
      }
      return true;
    };

    // The last error a source node gave while it was read, for the failure message.
    let lastNodeError: string | undefined;

    /** Copy one cluster node and record which slots that covered. Returns false when the job was cancelled. */
    const coverNode = async ({ name, client }: SourceNode, wanted: ReadonlySet<number> | null): Promise<boolean> => {
      const scanned = new SlotTally();
      tally = scanned;
      try {
        coverage.begin(name, await servedBy(client));
        if (!(await copyNode(client, name, wanted))) return false;
        // A key counts only in the scan that first covered its slot. Slots this scan did
        // not cover are read again, and slots an earlier scan covered are counted there.
        uncount(scanned, coverage.finish(name, await servedBy(client)));
      } catch (err: unknown) {
        coverage.abandon(name);
        uncount(scanned, new Set());
        // Stop its reconnect loop. A later read opens a new client if it owns slots again.
        dropNode({ name, client });
        if (isCancelled(job)) return false;
        // A node that crashed: its slots stay uncovered, and are read from the
        // replica that takes over. The job fails if none does.
        lastNodeError = `${name}: ${messageOf(err)}`;
        log(job, maxLogLines, `Could not finish reading ${lastNodeError}`);
      } finally {
        tally = null;
      }
      return true;
    };

    if (!sourceIsCluster) {
      if (!(await copyNode(sourceClients[0], '', null))) return;
    } else {
      const firstNodes = [...sourceNodes];
      for (const slot of (await currentOwners()).keys()) expected.add(slot);
      for (let nodeIdx = 0; nodeIdx < firstNodes.length; nodeIdx++) {
        if (isCancelled(job)) return;
        if (firstNodes.length > 1) {
          log(job, maxLogLines, `Scanning node ${nodeIdx + 1}/${firstNodes.length}...`);
        }
        if (!(await coverNode(firstNodes[nodeIdx], null))) return;
      }

      const copiedAgain = new Set<number>();
      const firstWait = opts.catchUpWaitMs ?? CATCH_UP_WAIT_MS;
      // Slots seen without a live owner, or whose owner refused a connection. Until they are
      // read, a replica may still be taking over, or loading, after the catch-up reads.
      const failingOver = new Set<number>();
      // The slots that had no live owner at the last look.
      let ownerless = new Set<number>();
      const lookForOwners = (slots: ReadonlySet<number>, owners: ReadonlyMap<number, SourceNodeAddress>) => {
        ownerless = new Set([...slots].filter((slot) => !owners.has(slot)));
        for (const slot of ownerless) failingOver.add(slot);
      };
      // Set once the catch-up reads are used up, so their waits do not eat into it.
      let failoverDeadline: number | undefined;
      let lastReadGiven = false;
      for (let attempt = 1; ; attempt++) {
        if (isCancelled(job)) return;
        const owners = await currentOwners();
        const missing = coverage.uncovered(new Set([...expected, ...owners.keys()]));
        if (missing.size === 0) break;
        const ownerAppeared = [...missing].some((slot) => ownerless.has(slot) && owners.has(slot));
        lookForOwners(missing, owners);
        if (attempt > MAX_CATCH_UPS) {
          let retry = false;
          if ([...missing].some((slot) => failingOver.has(slot))) {
            failoverDeadline ??=
              Date.now() + (opts.failoverWaitMs ?? 2 * (await nodeTimeoutOf(sourceNodes)));
            retry = Date.now() < failoverDeadline;
            // An owner that appeared since the last look has not been read at all. It gets one
            // read even past the deadline, once, so slots that keep flapping still end the job.
            if (!retry && ownerAppeared && !lastReadGiven) {
              lastReadGiven = true;
              retry = true;
            }
          }
          if (!retry) {
            throw new Error(
              `${slotsText(missing.size)} kept moving or could not be read, so keys of ` +
              `${slotRangesText(missing)} may be missing on the target. Wait until the source cluster ` +
              'has no slot migration or failover running, then start the migration again.' +
              (lastNodeError ? ` The last error from a source node was ${lastNodeError}` : ''),
            );
          }
        }
        log(job, maxLogLines,
          `${slotsText(missing.size)} changed owner during the copy (${slotRangesText(missing)}); ` +
          (ownerless.size > 0
            ? 'some have no live owner yet, waiting for a replica to take over'
            : 'reading them from the node that owns them now'));
        const wait = Math.min(firstWait * 2 ** (attempt - 1), firstWait * MAX_CATCH_UP_WAIT_FACTOR);
        await waitUnlessCancelled(
          job,
          failoverDeadline === undefined ? wait : Math.min(wait, failoverDeadline - Date.now()),
        );
        if (isCancelled(job)) return;

        for (const slot of missing) copiedAgain.add(slot);

        const readFrom = await currentOwners();
        lookForOwners(missing, readFrom);
        for (const owner of ownersOf(missing, readFrom)) {
          const name = nodeName(owner.host, owner.port);
          try {
            const node = sourceNodes.find((known) => known.name === name) ?? (await openSourceNode(owner));
            if (!(await coverNode(node, missing))) return;
          } catch (err: unknown) {
            lastNodeError = `${name}: ${messageOf(err)}`;
            log(job, maxLogLines, `Could not connect to ${lastNodeError}`);
            // Down, but not marked failed yet: its replica takes over only after that.
            for (const slot of missing) if (readFrom.get(slot) === owner) failingOver.add(slot);
          }
        }
      }
      if (copiedAgain.size > 0) {
        job.notices.push(
          `${slotsText(copiedAgain.size)} changed owner during the copy (a slot move or a failover). ` +
          'BetterDB read them again from the node that owns them now.',
        );
      }
    }

    if (isCancelled(job)) return;

    job.progress = 100;
    if (hashFieldTtl.fieldsWithTtl > 0) {
      log(job, maxLogLines, `Hash field TTLs preserved on ${hashFieldTtl.fieldsWithTtl.toLocaleString()} field(s)`);
    }
    log(job, maxLogLines,
      `Migration complete: ${job.keysTransferred.toLocaleString()} transferred, ${keysSkipped} skipped out of ${totalKeys.toLocaleString()} total`);

  } finally {
    // In the finally so a cancelled or failed run still explains the field TTLs it lost.
    pushHashFieldTtlNotices(job, hashFieldTtl);
    try {
      if (job.tunnelError !== undefined) {
        dropConnections();
      } else {
        await Promise.allSettled([...sourceClients, targetClient].map(c => c.quit()));
      }
    } finally {
      job.dropConnections = undefined;
    }
  }
}

// ── Helpers ──

/** Job notices for hash field TTLs that were not copied. Runs on every exit of a run. */
export function pushHashFieldTtlNotices(job: ExecutionJob, hashFieldTtl: HashFieldTtlContext): void {
  if (hashFieldTtl.sourceDenied) {
    job.notices.push(
      'Hash field TTLs were not copied: the source user may not run HPTTL (NOPERM). Allow +hpttl to preserve per-field expiry.',
    );
  }
  if (hashFieldTtl.fieldTtlsDropped > 0) {
    job.notices.push(
      `Hash field TTLs were dropped on ${hashFieldTtl.fieldTtlsDropped.toLocaleString()} field(s): the target does not support ` +
        'hash field expiry (needs Valkey 9.0+ or Redis 7.4+). The migration was forced, so those fields were copied without their TTLs and will not expire.',
    );
  }
  if (hashFieldTtl.keysNotCopiedCount > 0) {
    const more = hashFieldTtl.keysNotCopiedCount - hashFieldTtl.keysNotCopied.length;
    job.notices.push(
      `${hashFieldTtl.keysNotCopiedCount.toLocaleString()} hash(es) with field TTLs were not copied: the target does not support ` +
        `hash field expiry (needs Valkey 9.0+ or Redis 7.4+). Keys: ${hashFieldTtl.keysNotCopied.join(', ')}` +
        (more > 0 ? ` and ${more.toLocaleString()} more` : ''),
    );
  }
}

export function parseClusterMasters(nodesRaw: string): Array<{ host: string; port: number; hostname?: string }> {
  const results: Array<{ host: string; port: number; hostname?: string }> = [];
  for (const node of MetricsParser.parseClusterNodes(nodesRaw)) {
    // Exact flag match: a `fail?` (pfail) master is only suspected down and still serves.
    if (!node.flags.includes('master') || node.flags.includes('fail') || node.flags.includes('noaddr')) continue;
    const { host, port } = parseNodeAddress(node.address);
    // The announced hostname (cluster-announce-hostname) is what the node's certificate names.
    if (host && !isNaN(port)) results.push(node.hostname ? { host, port, hostname: node.hostname } : { host, port });
  }
  return results;
}

async function batchType(client: Valkey, keys: string[]): Promise<Array<{ type: string; error?: string }>> {
  const pipeline = client.pipeline();
  for (const key of keys) {
    pipeline.type(key);
  }
  const results = (await pipeline.exec()) ?? [];
  return keys.map((_key, index) => {
    const [err, val] = results[index] ?? [new Error('no reply')];
    return err ? { type: 'none', error: err.message } : { type: String(val) };
  });
}

const nodeName = (host: string, port: number) => `${host}:${port}`;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

const slotsText = (count: number) => `${count.toLocaleString()} slot${count === 1 ? '' : 's'}`;

async function servedBy(client: Valkey): Promise<Set<number>> {
  return ownServedSlots((await client.call('CLUSTER', 'NODES')) as string);
}

/**
 * The keys of a node, page by page. With `wanted`, only the keys of those slots, read slot
 * by slot with CLUSTER GETKEYSINSLOT, or with a SCAN of the whole node when the source
 * refuses that command (an ACL rule).
 *
 * GETKEYSINSLOT returns at most as many keys as it is asked for, so its reply is all of the
 * slot only when it is shorter than that. COUNTKEYSINSLOT is just the first guess: a key
 * written after it would otherwise push another one out of the reply.
 */
async function* keyPages(client: Valkey, wanted: ReadonlySet<number> | null): AsyncGenerator<string[]> {
  let left = wanted;
  if (wanted) {
    const slots = [...wanted].sort((a, b) => a - b);
    let index = 0;
    let keys: string[];
    for (; index < slots.length; index++) {
      try {
        const slot = String(slots[index]);
        let limit = Number(await client.call('CLUSTER', 'COUNTKEYSINSLOT', slot)) + 1;
        for (;;) {
          keys = (await client.call('CLUSTER', 'GETKEYSINSLOT', slot, String(limit))) as string[];
          if (keys.length < limit) break;
          limit *= 2;
        }
      } catch (err) {
        if (client.status !== 'ready') throw err;
        break;
      }
      yield keys;
    }
    if (index === slots.length) return;
    left = new Set(slots.slice(index));
  }
  let cursor = '0';
  do {
    const [nextCursor, scanned] = await client.scan(cursor, 'COUNT', SCAN_COUNT);
    cursor = nextCursor;
    yield left ? scanned.filter((key) => left!.has(calculateSlot(key))) : scanned;
  } while (cursor !== '0');
}

/** The source's `cluster-node-timeout`, from the first node that tells it. */
async function nodeTimeoutOf(nodes: readonly SourceNode[]): Promise<number> {
  for (const { client } of nodes) {
    try {
      const reply = (await client.call('CONFIG', 'GET', 'cluster-node-timeout')) as unknown;
      const value = Array.isArray(reply) ? Number(reply[1]) : NaN;
      if (Number.isFinite(value) && value > 0) return value;
    } catch {
      // Try the next one.
    }
  }
  return DEFAULT_NODE_TIMEOUT_MS;
}

/** The distinct owners of some slots. */
function ownersOf(slots: ReadonlySet<number>, owners: ReadonlyMap<number, SourceNodeAddress>): SourceNodeAddress[] {
  const distinct = new Map<string, SourceNodeAddress>();
  for (const slot of slots) {
    const owner = owners.get(slot);
    if (owner) distinct.set(nodeName(owner.host, owner.port), owner);
  }
  return [...distinct.values()];
}

async function waitUnlessCancelled(job: ExecutionJob, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until && !isCancelled(job)) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())));
  }
}

function isCancelled(job: ExecutionJob): boolean {
  return (job.status as string) === 'cancelled' || job.tunnelError !== undefined;
}

function log(job: ExecutionJob, maxLines: number, message: string): void {
  const timestamp = new Date().toISOString().replace('T', ' ').replace('Z', '');
  const line = `[${timestamp}] ${message}`;
  job.logs.push(line);
  if (job.logs.length > maxLines) {
    job.logs.shift();
  }
}
