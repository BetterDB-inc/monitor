import type Valkey from 'iovalkey';

/**
 * Per-field TTLs (Hash Field Expiry, Valkey 9.0+ / Redis 7.4+) for command-mode
 * hash migration. TTLs are copied relative (HPTTL -> HPEXPIRE), like the
 * key-level PTTL -> PEXPIRE in type-handlers, so the copy does not depend on
 * the two servers' clocks agreeing.
 *
 * Cluster routing: iovalkey's command table has no HFE commands, so a cluster
 * client cannot find their key and sends them to a random master (MOVED, plus a
 * slot-cache refresh inside a pipeline). Every HFE command here therefore rides
 * in a pipeline/MULTI with a command iovalkey does route (HLEN, HSET), which
 * gives the batch its slot. iovalkey looks command names up in a lowercase
 * table without lowercasing them, so routed commands must be queued through
 * the named methods (`.hlen`, `.hset`, `.hdel`) or as lowercase `call` names:
 * `call('HSET', …)` yields no key and is not routed.
 */

export type HfeSupport = 'unknown' | 'supported' | 'unsupported' | 'denied';

/** Hashes listed in the job notice when the target cannot store field TTLs. */
const MAX_LISTED_KEYS = 20;

/** One per migration run: memoizes each side's HFE support so the probe runs once. */
export interface HashFieldTtlContext {
  source: HfeSupport;
  /**
   * HPTTL was denied (NOPERM) at least once. Sticky: keys migrate concurrently,
   * so a probe that succeeds later must not erase the denial the notice reports.
   */
  sourceDenied: boolean;
  target: Exclude<HfeSupport, 'denied'>;
  /**
   * When the target cannot store field TTLs: copy the hash without them (true,
   * set for forced migrations) or fail the key (false).
   */
  dropFieldTtls: boolean;
  /** Fields whose TTL was re-applied on the target. */
  fieldsWithTtl: number;
  /** Fields copied without their TTL because the target lacks HFE (dropFieldTtls). */
  fieldTtlsDropped: number;
  /** Hashes not copied because the target lacks HFE (first MAX_LISTED_KEYS). */
  keysNotCopied: string[];
  keysNotCopiedCount: number;
}

export function createHashFieldTtlContext(
  opts: { dropFieldTtls?: boolean } = {},
): HashFieldTtlContext {
  return {
    source: 'unknown',
    sourceDenied: false,
    target: 'unknown',
    dropFieldTtls: opts.dropFieldTtls ?? false,
    fieldsWithTtl: 0,
    fieldTtlsDropped: 0,
    keysNotCopied: [],
    keysNotCopiedCount: 0,
  };
}

const UNKNOWN_COMMAND_RE = /unknown command|unknown subcommand/i;
const NOPERM_RE = /NOPERM/i;

function messageOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // EXECABORT carries the queue-time errors (unknown command, NOPERM) separately.
  const previous = (err as Error & { previousErrors?: unknown[] }).previousErrors;
  if (Array.isArray(previous) && previous.length > 0) {
    return [err.message, ...previous.map((e) => (e instanceof Error ? e.message : String(e)))].join('; ');
  }
  return err.message;
}

export function targetLacksHfeError(fieldCount: number): Error {
  return new Error(
    `target does not support hash field expiry (needs Valkey 9.0+ or Redis 7.4+); ` +
      `${fieldCount} field TTL(s) would be lost`,
  );
}

/**
 * Run one HFE command on `key`, slot-routed in cluster mode by pipelining it
 * behind HLEN (which iovalkey knows the key of). Same round trip as a plain call.
 */
export async function callHfeForKey(
  client: Valkey,
  key: string | Buffer,
  command: string,
  ...args: (string | Buffer)[]
): Promise<unknown> {
  const results = await client.pipeline().hlen(key).call(command, key, ...args).exec();
  if (!results || results.length < 2) throw new Error(`${command} returned no result`);
  const [err, reply] = results[1];
  if (err) throw err;
  return reply;
}

/**
 * HPTTL for one HSCAN page of field names. Returns null when field TTLs
 * cannot exist or cannot be read (source without HFE, or HPTTL denied), in
 * which case the caller copies the page without field TTLs, as before.
 */
export async function readFieldTtls(
  source: Valkey,
  key: string,
  fields: Buffer[],
  ctx: HashFieldTtlContext,
): Promise<number[] | null> {
  if (fields.length === 0 || ctx.source === 'unsupported' || ctx.source === 'denied') return null;
  try {
    const raw = (await callHfeForKey(
      source,
      key,
      'HPTTL',
      'FIELDS',
      String(fields.length),
      ...fields,
    )) as unknown[];
    // A concurrent probe may already have recorded a denial or a missing command; keep it.
    if (ctx.source === 'unknown') ctx.source = 'supported';
    return raw.map((v) => Number(v));
  } catch (err) {
    const msg = messageOf(err);
    if (UNKNOWN_COMMAND_RE.test(msg)) {
      ctx.source = 'unsupported';
      return null;
    }
    if (NOPERM_RE.test(msg)) {
      ctx.source = 'denied';
      ctx.sourceDenied = true;
      return null;
    }
    throw err;
  }
}

/**
 * HPTTL -2 (field gone) and 0 (under 1 ms left) both mean the field must not
 * survive on the target — same rule as migrateString and RENAME_WITH_TTL_LUA.
 */
export function isExpiredFieldTtl(ttl: number): boolean {
  return ttl === -2 || ttl === 0;
}

async function execMulti(target: Valkey, build: (m: Chain) => void): Promise<void> {
  const multi = target.multi();
  build(multi);
  let results: Awaited<ReturnType<Chain['exec']>>;
  try {
    results = await multi.exec();
  } catch (err) {
    const msg = messageOf(err);
    // EXECABORT hides the real cause (OOM, NOPERM …) in previousErrors: put it in the message.
    throw msg === (err instanceof Error ? err.message : String(err)) ? err : new Error(msg, { cause: err });
  }
  if (!results) throw new Error('transaction returned no results');
  for (const [err] of results) if (err) throw err;
}

type Chain = ReturnType<Valkey['multi']>;

/**
 * Write one HSCAN page (field/value pairs) to `writeKey` together with its
 * field TTLs, in one MULTI so the fields never exist on the target without
 * their TTLs and the batch is slot-routed by HSET. ttls[i] belongs to the
 * i-th field; null means field TTLs are unknown (source without HFE).
 *
 * -1: no TTL. -2 or 0: the field expired (or is about to) after it was read,
 * so it is not written, and it is HDEL'd from `writeKey` in case HSCAN returned
 * it on an earlier page that already copied it. Returns the number of fields
 * written.
 *
 * When the target cannot store field TTLs: with ctx.dropFieldTtls the page is
 * written without them (counted in fieldTtlsDropped); otherwise it throws.
 */
export async function writeHashPage(
  target: Valkey,
  writeKey: string,
  pairs: Buffer[],
  ttls: number[] | null,
  ctx: HashFieldTtlContext,
): Promise<number> {
  const hsetArgs: Buffer[] = [];
  const expired: Buffer[] = [];
  const byTtl = new Map<number, Buffer[]>();
  for (let i = 0, f = 0; i < pairs.length; i += 2, f++) {
    const ttl = ttls ? ttls[f] : -1;
    if (isExpiredFieldTtl(ttl)) {
      expired.push(pairs[i]);
      continue;
    }
    hsetArgs.push(pairs[i], pairs[i + 1]);
    if (ttl > 0) {
      const group = byTtl.get(ttl);
      if (group) group.push(pairs[i]);
      else byTtl.set(ttl, [pairs[i]]);
    }
  }
  // HDEL on a key that does not exist yet is a no-op, so this is safe on any page.
  const queueHdel = (m: Chain) => {
    if (expired.length > 0) m.hdel(writeKey, ...expired);
  };
  if (hsetArgs.length === 0) {
    if (expired.length > 0) await target.hdel(writeKey, ...expired);
    return 0;
  }

  const withTtl = [...byTtl.values()].reduce((n, g) => n + g.length, 0);
  // HSET (+ HDEL of expired fields) without field TTLs. `.hset` so the cluster client routes it.
  const hsetOnly = async () => {
    if (expired.length === 0) {
      await target.hset(writeKey, ...hsetArgs);
    } else {
      await execMulti(target, (m) => {
        m.hset(writeKey, ...hsetArgs);
        queueHdel(m);
      });
    }
  };

  if (withTtl === 0) {
    await hsetOnly();
    return hsetArgs.length / 2;
  }

  if (ctx.target !== 'unsupported') {
    try {
      await execMulti(target, (m) => {
        // HSET first and through `.hset`: it is the command that gives the MULTI its slot.
        m.hset(writeKey, ...hsetArgs);
        queueHdel(m);
        for (const [ttl, group] of byTtl) {
          m.call('HPEXPIRE', writeKey, String(ttl), 'FIELDS', String(group.length), ...group);
        }
      });
      ctx.target = 'supported';
      ctx.fieldsWithTtl += withTtl;
      return hsetArgs.length / 2;
    } catch (err) {
      if (!UNKNOWN_COMMAND_RE.test(messageOf(err))) throw err;
      // An unknown command aborts the whole MULTI, so nothing of this page was written.
      ctx.target = 'unsupported';
    }
  }

  if (!ctx.dropFieldTtls) throw targetLacksHfeError(withTtl);
  await hsetOnly();
  ctx.fieldTtlsDropped += withTtl;
  return hsetArgs.length / 2;
}

/** Record a hash that was not copied because the target lacks HFE. */
export function noteKeyNotCopied(ctx: HashFieldTtlContext, key: string): void {
  ctx.keysNotCopiedCount++;
  if (ctx.keysNotCopied.length < MAX_LISTED_KEYS) ctx.keysNotCopied.push(key);
}
