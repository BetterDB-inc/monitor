import { InfoParser } from './info.parser';

/**
 * valkey-proxy answers INFO as one standalone server, but lists the backend
 * sections (memory, persistence, stats, errorstats, commandstats,
 * latencystats) once per shard, each field prefixed `shard<idx>_`, after a
 * `shard<idx>:addr=...,status=ok` line. Its plain `INFO` leaves those sections
 * out. This folds the shard fields back into the plain field names, so the
 * rest of the monitor reads a proxy like any server.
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

const SHARD_FIELD = /^shard(\d+)_(.+)$/;
const SHARD_HEADER = /^shard\d+$/;

// Host-wide values: shards on one host would be counted once per shard.
const DROPPED = new Set(['total_system_memory', 'total_system_memory_human']);
// The oldest save, and AOF on only if it is on everywhere.
const MIN = new Set(['rdb_last_save_time', 'aof_enabled']);
// Ratios, percentages, flags and the last/current operation: the worst shard.
// A value taken from one shard keeps that shard's text.
const MAX =
  /_ratio$|_perc$|^latest_|^current_|_current_.*_time_sec$|_last_(.*_)?(time_sec|cow_size)$|_in_progress$|^loading$|^async_loading$|_running$|_scheduled$|^instantaneous_eventloop_duration/;

/** True when INFO server comes from valkey-proxy. */
export function isProxyServer(server: Record<string, unknown> | undefined): boolean {
  return typeof server?.proxy_version === 'string';
}

/**
 * Folds every section's `shard<idx>_` fields into plain fields. Sections without them are kept as they are.
 * Throws when a shard didn't answer, as the sums would then be missing that shard.
 */
export function foldProxyShards(info: Record<string, unknown>): Record<string, unknown> {
  const failed = Number(
    (info.proxy as Record<string, string> | undefined)?.info_shards_failed ?? 0,
  );
  if (failed > 0) throw new Error(`valkey-proxy couldn't read INFO from ${failed} shard(s)`);
  const out: Record<string, unknown> = {};
  for (const [name, section] of Object.entries(info)) {
    out[name] =
      section && typeof section === 'object'
        ? foldSection(section as Record<string, string>)
        : section;
  }
  return out;
}

function foldSection(section: Record<string, string>): Record<string, string> {
  const plain: Record<string, string> = {};
  const byField = new Map<string, string[]>();
  for (const [key, value] of Object.entries(section)) {
    const m = SHARD_FIELD.exec(key);
    if (m) {
      const values = byField.get(m[2]) ?? [];
      values.push(value);
      byField.set(m[2], values);
    } else if (SHARD_HEADER.test(key)) {
      if (!/(^|,)status=ok(,|$)/.test(value)) {
        throw new Error(`valkey-proxy couldn't read INFO from ${key}`);
      }
    } else {
      plain[key] = value;
    }
  }
  if (byField.size === 0) return section;

  for (const [field, values] of byField) {
    if (DROPPED.has(field) || field.endsWith('_human')) continue;
    plain[field] = values.some((v) => v.includes('='))
      ? foldKv(field, values)
      : foldValue(field, values);
  }
  // Recomputed from the folded values rather than combined per shard.
  for (const field of byField.keys()) {
    if (field.endsWith('_human') && !DROPPED.has(field)) {
      const bytes = Number(plain[field.slice(0, -'_human'.length)]);
      if (Number.isFinite(bytes)) plain[field] = bytesToHuman(bytes);
    }
  }
  const rss = Number(plain.used_memory_rss);
  const used = Number(plain.used_memory);
  if (byField.has('mem_fragmentation_ratio') && rss > 0 && used > 0) {
    plain.mem_fragmentation_ratio = (rss / used).toFixed(2);
  }
  return plain;
}

function foldValue(field: string, values: string[]): string {
  const nums = values.map(Number);
  if (nums.every((n) => Number.isFinite(n)) && values.every((v) => v.trim() !== '')) {
    if (field === 'maxmemory') return nums.includes(0) ? '0' : format(sum(nums));
    if (MIN.has(field)) return values[nums.indexOf(Math.min(...nums))];
    if (MAX.test(field)) return values[nums.indexOf(Math.max(...nums))];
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

/** Valkey's own `*_human` format: 1000B, 30.00K, 23.07M. */
function bytesToHuman(bytes: number): string {
  const units = ['B', 'K', 'M', 'G', 'T', 'P'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${bytes}B` : `${v.toFixed(2)}${units[i]}`;
}
