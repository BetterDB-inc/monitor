import { createHash } from 'crypto';
import { bytesToHuman } from '../../common/utils/bytes-to-human';
import { InfoParser } from './info.parser';

/**
 * valkey-proxy answers INFO as one standalone server, but lists the backend
 * sections (memory, persistence, stats, errorstats, commandstats,
 * latencystats) once per shard, each field prefixed `shard<idx>_`, after a
 * `shard<idx>:addr=...,status=ok` line. Its plain `INFO` leaves those sections
 * out. This folds the shard fields back into the plain field names, so the
 * rest of the monitor reads a proxy like any server, and the fullest shard's
 * memory, for alerts.
 */

/** Valkey's default INFO sections, minus cpu and modules, which the proxy doesn't answer. */
export const PROXY_DEFAULT_INFO_SECTIONS = [
  'server',
  'clients',
  'memory',
  'persistence',
  'stats',
  'replication',
  'errorstats',
  'cluster',
  'keyspace',
];

/** The sections the proxy lists once per shard. */
export const PROXY_SHARD_SECTIONS = [
  'memory',
  'persistence',
  'stats',
  'commandstats',
  'errorstats',
  'latencystats',
];

const SHARD_FIELD = /^shard(\d+)_(.+)$/;
const SHARD_HEADER = /^shard\d+$/;

// Host-wide values: shards on one host would be counted once per shard.
const DROPPED = new Set(['total_system_memory', 'total_system_memory_human']);
// The oldest save, AOF on only if it is on everywhere, and the shard furthest from done loading.
const MIN = new Set([
  'rdb_last_save_time',
  'aof_enabled',
  'loading_start_time',
  'loading_loaded_perc',
]);
// Copied to every shard rather than split between them: FUNCTION LOAD and SCRIPT LOAD
// reach every shard. Also the longest wait for a shard to finish loading.
const LARGEST = new Set([
  'number_of_functions',
  'number_of_libraries',
  'number_of_cached_scripts',
  'loading_eta_seconds',
  'aof_pending_rewrite',
  // A flag: on if any shard has I/O threads active.
  'io_threads_active',
]);
// Ratios, percentages, flags and the last/current operation: the worst shard.
// A value taken from one shard keeps that shard's text.
const MAX =
  /_ratio$|_perc$|^latest_|^current_|_current_.*_time_sec$|_last_(.*_)?(time_sec|cow_size)$|_in_progress$|^loading$|^async_loading$|_running$|_scheduled$/;

/** A shard didn't answer the proxy's INFO, so the summed sections would miss it. */
export class ProxyShardsUnavailableError extends Error {
  readonly name = 'ProxyShardsUnavailableError';
}

/** True when INFO server comes from valkey-proxy. */
export function isProxyServer(server: Record<string, unknown> | undefined): boolean {
  return typeof server?.proxy_version === 'string';
}

/**
 * Folds every section's `shard<idx>_` fields into plain fields. Sections without them are kept as they are.
 * Throws when a shard didn't answer, as the sums would then be missing that shard.
 * With `shardsOptional`, the per-shard sections were asked only for the node ids:
 * a shard that didn't answer then leaves them out and keeps the proxy's own run_id.
 */
export function foldProxyShards(
  info: Record<string, unknown>,
  { shardsOptional = false }: { shardsOptional?: boolean } = {},
): Record<string, unknown> {
  try {
    return foldAllShards(info);
  } catch (error) {
    if (!shardsOptional) throw error;
    const out = { ...info };
    for (const section of PROXY_SHARD_SECTIONS) delete out[section];
    const server = out.server as Record<string, string> | undefined;
    if (server?.run_id) out.server = { ...server, proxy_run_id: server.run_id };
    return out;
  }
}

function foldAllShards(info: Record<string, unknown>): Record<string, unknown> {
  const failed = Number(
    (info.proxy as Record<string, string> | undefined)?.info_shards_failed ?? 0,
  );
  if (failed > 0)
    throw new ProxyShardsUnavailableError(
      `valkey-proxy couldn't read INFO from ${failed} shard(s)`,
    );
  const out: Record<string, unknown> = {};
  const nodeIds = new Set<string>();
  for (const [name, section] of Object.entries(info)) {
    out[name] =
      section && typeof section === 'object'
        ? foldSection(section as Record<string, string>, nodeIds)
        : section;
  }
  withShardsInRunId(out.server as Record<string, string> | undefined, nodeIds);
  return out;
}

/**
 * The proxy's run_id stays the same when a shard fails over or a shard is
 * added, so the counters summed over the shards jump while the run looks the
 * same. The run_id is made from the proxy's and the shards' node ids instead,
 * so it changes as a direct connection's does on a restart. The proxy's own is
 * kept as proxy_run_id.
 */
function withShardsInRunId(server: Record<string, string> | undefined, nodeIds: Set<string>) {
  if (!server?.run_id || nodeIds.size === 0) return;
  server.proxy_run_id = server.run_id;
  server.run_id = createHash('sha1')
    .update([server.run_id, ...[...nodeIds].sort()].join('\u0000'))
    .digest('hex');
}

function foldSection(
  section: Record<string, string>,
  nodeIds: Set<string>,
): Record<string, string> {
  const plain: Record<string, string> = {};
  const byField = new Map<string, string[]>();
  const byShard = new Map<string, Record<string, string>>(); // idx -> field -> value
  const addrOf = new Map<string, string>(); // idx -> addr from the header line
  for (const [key, value] of Object.entries(section)) {
    const m = SHARD_FIELD.exec(key);
    if (m) {
      const values = byField.get(m[2]) ?? [];
      values.push(value);
      byField.set(m[2], values);
      const fields = byShard.get(m[1]) ?? {};
      fields[m[2]] = value;
      byShard.set(m[1], fields);
    } else if (SHARD_HEADER.test(key)) {
      if (!/(^|,)status=ok(,|$)/.test(value)) {
        throw new ProxyShardsUnavailableError(`valkey-proxy couldn't read INFO from ${key}`);
      }
      const addr = /(?:^|,)addr=([^,]+)/.exec(value)?.[1];
      if (addr) addrOf.set(key.slice('shard'.length), addr);
      const nodeId = /(?:^|,)node_id=([^,]+)/.exec(value)?.[1];
      if (nodeId) nodeIds.add(nodeId);
    } else {
      plain[key] = value;
    }
  }
  // Plain fields alone, also when the shards had nothing to report (no errors yet).
  if (byField.size === 0) return plain;

  for (const [field, values] of byField) {
    if (DROPPED.has(field) || field.endsWith('_human')) continue;
    plain[field] = values.some((v) => v.includes('='))
      ? foldKv(field, values)
      : foldValue(field, values);
  }
  // Recomputed from the folded values rather than combined per shard.
  for (const field of byField.keys()) {
    if (field.endsWith('_human') && !DROPPED.has(field)) {
      const human = bytesToHuman(plain[field.slice(0, -'_human'.length)]);
      if (human !== null) plain[field] = human;
    }
  }
  withBusiestEventLoop(plain, byField);
  withFullestShardMemory(plain, byShard, addrOf);
  const rss = Number(plain.used_memory_rss);
  const used = Number(plain.used_memory);
  if (byField.has('mem_fragmentation_ratio') && rss > 0 && used > 0) {
    plain.mem_fragmentation_ratio = (rss / used).toFixed(2);
  }
  return plain;
}

const LOOP_DURATION = 'instantaneous_eventloop_duration_usec';
const LOOP_CYCLES = 'instantaneous_eventloop_cycles_per_sec';

/**
 * The time per cycle times the cycles per second is how busy a shard's event
 * loop is. Both are taken from the busiest shard, as the worst shard's time
 * times the summed cycles would describe no shard.
 */
function withBusiestEventLoop(plain: Record<string, string>, byField: Map<string, string[]>) {
  const durations = byField.get(LOOP_DURATION);
  const cycles = byField.get(LOOP_CYCLES);
  if (!durations || !cycles || durations.length !== cycles.length) return;
  const busy = durations.map((d, i) => Number(d) * Number(cycles[i]));
  if (!busy.every((b) => Number.isFinite(b))) return;
  const busiest = busy.indexOf(Math.max(...busy));
  plain[LOOP_DURATION] = durations[busiest];
  plain[LOOP_CYCLES] = cycles[busiest];
}

/**
 * Each shard evicts, or refuses writes under noeviction, at its own maxmemory, so the summed
 * used_memory over the summed maxmemory (an average) can sit far below the shard that is full.
 * Records the shard with the highest used_memory / maxmemory among those with a limit; none
 * when no shard has one. The totals are left as they are.
 */
function withFullestShardMemory(
  plain: Record<string, string>,
  byShard: Map<string, Record<string, string>>,
  addrOf: Map<string, string>,
) {
  let best: { idx: string; used: number; max: number } | null = null;
  for (const [idx, fields] of byShard) {
    const used = Number(fields.used_memory);
    const max = Number(fields.maxmemory);
    if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) continue;
    if (!best || used / max > best.used / best.max) best = { idx, used, max };
  }
  if (!best) return;
  plain.proxy_fullest_shard_addr = addrOf.get(best.idx) ?? `shard${best.idx}`;
  plain.proxy_fullest_shard_used_memory = String(best.used);
  plain.proxy_fullest_shard_maxmemory = String(best.max);
}

function foldValue(field: string, values: string[]): string {
  const nums = values.map(Number);
  if (nums.every((n) => Number.isFinite(n)) && values.every((v) => v.trim() !== '')) {
    if (field === 'maxmemory') return nums.includes(0) ? '0' : format(sum(nums));
    if (MIN.has(field)) return values[nums.indexOf(Math.min(...nums))];
    if (LARGEST.has(field) || MAX.test(field)) return values[nums.indexOf(Math.max(...nums))];
    return format(sum(nums));
  }
  if (values.every((v) => v.endsWith('%'))) {
    return `${Math.max(...values.map((v) => parseFloat(v))).toFixed(2)}%`;
  }
  if (field.endsWith('_status')) return values.find((v) => v !== 'ok') ?? 'ok';
  return values[0];
}

/** `k=v,k=v` lines: cmdstat_*, errorstat_*, latency_percentiles_usec_*. */
function foldKv(field: string, values: string[]): string {
  const merged = new Map<string, string[]>();
  for (const value of values) {
    for (const [k, v] of Object.entries(InfoParser.parseKvLine(value, ','))) {
      merged.set(k, [...(merged.get(k) ?? []), v]);
    }
  }
  const worst = field.startsWith('latency_percentiles_usec_');
  const parts: string[] = [];
  for (const [k, vs] of merged) {
    const nums = vs.map(Number);
    if (!nums.every((n) => Number.isFinite(n))) {
      parts.push(`${k}=${vs[0]}`);
    } else if (k === 'usec_per_call') {
      continue; // recomputed below
    } else {
      parts.push(`${k}=${worst ? vs[nums.indexOf(Math.max(...nums))] : format(sum(nums))}`);
    }
  }
  if (merged.has('usec_per_call')) {
    const total =
      merged
        .get('usec')
        ?.map(Number)
        .reduce((a, b) => a + b, 0) ?? 0;
    const calls =
      merged
        .get('calls')
        ?.map(Number)
        .reduce((a, b) => a + b, 0) ?? 0;
    const at = parts.findIndex((p) => p.startsWith('usec='));
    parts.splice(at + 1, 0, `usec_per_call=${(calls > 0 ? total / calls : 0).toFixed(2)}`);
  }
  return parts.join(',');
}

function sum(nums: number[]): number {
  return nums.reduce((a, b) => a + b, 0);
}

function format(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}
