import type { StoredLatencyHistogram } from '@app/common/interfaces/storage-port.interface';

/**
 * Per-interval latency percentiles from consecutive LATENCY HISTOGRAM snapshots.
 *
 * `histogram_usec` buckets (powers of two, in microseconds) hold CUMULATIVE call counts since
 * server start (or the last CONFIG RESETSTAT), so subtracting two consecutive snapshots gives the
 * real distribution of the calls made in between. The detector does not judge one interval on its
 * own: IntervalPooler adds consecutive intervals of a command together until they hold
 * MIN_POOLED_CALLS calls, so the P99 is not just the slowest call or two. Pure functions, no I/O.
 */

/** Floor for intervalP99(), the single-interval helper. The detector path pools instead. */
export const MIN_INTERVAL_CALLS = 20;
/**
 * Calls one detector sample must cover. Below ~100 calls the P99 is the interval's max, below
 * ~200 the second-largest, so a 0.5% slow tail at 60-80 calls/min fires several times a day. At
 * 1000 calls the P99 sits between the 10th and 11th slowest call.
 */
export const MIN_POOLED_CALLS = 1000;
/** A pool that cannot reach MIN_POOLED_CALLS within this span drops its oldest intervals. */
export const MAX_POOL_SPAN_MS = 30 * 60_000;
export const PERCENTILE = 0.99;

export interface IntervalPoint {
  command: string;
  p99Us: number;
  calls: number;
  /** Start of the first pooled interval. */
  startedAt: number;
  /** End of the last pooled interval = that interval's later snapshot timestamp. */
  capturedAt: number;
  /** Server version of every pooled interval (a pool never spans a version change). */
  serverVersion: string;
}

/**
 * Call volume of one command over one interval, recorded whether or not the interval ends up in
 * a sample. Volume gating must see idle and quiet minutes too, or the rate is inflated.
 */
export interface IntervalVolume {
  command: string;
  calls: number;
  startedAt: number;
  capturedAt: number;
}

/** Ascending by bucket upper bound; counts are cumulative (calls at or below the bound). */
export type Cumulative = Array<[bucketUs: number, count: number]>;

/** The calls one command made between two consecutive snapshots. */
export interface IntervalDistribution {
  command: string;
  calls: number;
  series: Cumulative;
  startedAt: number;
  capturedAt: number;
}

export interface SnapshotDiff {
  distributions: IntervalDistribution[];
  volumes: IntervalVolume[];
  /** True when the pair straddles a counter reset: nothing from it is usable. */
  reset: boolean;
}

type CommandHistogram = { calls: number; histogram: Record<string, number> };

function cumulative(histogram: Record<string, number>): Cumulative {
  return Object.entries(histogram)
    .map(([bucket, count]) => [Number(bucket), Number(count)] as [number, number])
    .filter(([b, c]) => Number.isFinite(b) && b > 0 && Number.isFinite(c) && c >= 0)
    .sort((a, b) => a[0] - b[0]);
}

/** Cumulative count at or below `bucket`, carrying the nearest lower bucket forward. */
function countAt(series: Cumulative, bucket: number): number {
  let count = 0;
  for (const [b, c] of series) {
    if (b > bucket) break;
    count = c;
  }
  return count;
}

/**
 * Cumulative distribution of the calls made between two snapshots of one command, or null when
 * the counters show a reset (restart, CONFIG RESETSTAT). Every bucket is checked before any
 * percentile is read, so a reset is caught even when the bad bucket sits above the one that
 * reaches the target.
 */
function intervalDistribution(
  before: CommandHistogram,
  after: CommandHistogram,
): { calls: number; series: Cumulative } | null {
  const calls = after.calls - before.calls;
  if (!Number.isFinite(calls) || calls < 0) return null;
  const prev = cumulative(before.histogram);
  const next = cumulative(after.histogram);
  const buckets = [...new Set([...prev.map(([b]) => b), ...next.map(([b]) => b)])].sort(
    (a, b) => a - b,
  );
  const series: Cumulative = [];
  let prevDelta = 0;
  for (const bucket of buckets) {
    const delta = countAt(next, bucket) - countAt(prev, bucket);
    // A real interval distribution is cumulative: never negative, never decreasing across
    // buckets, never above the interval's calls. Anything else means a reset hid in between.
    if (delta < 0 || delta < prevDelta || delta > calls) return null;
    series.push([bucket, delta]);
    prevDelta = delta;
  }
  return { calls, series };
}

/** Sum of several cumulative series over the union of their buckets. */
function mergeSeries(parts: ReadonlyArray<{ series: Cumulative }>): Cumulative {
  const buckets = [...new Set(parts.flatMap((p) => p.series.map(([b]) => b)))].sort(
    (a, b) => a - b,
  );
  return buckets.map(
    (b) => [b, parts.reduce((sum, p) => sum + countAt(p.series, b), 0)] as [number, number],
  );
}

/**
 * P99 of a distribution. Bucket `b` holds the calls in (b/2, b], so the estimate is interpolated
 * geometrically between b/2 and b. It must not start from the previous *emitted* bucket: Valkey
 * only emits buckets whose count ever grew, and a new regression usually lands several octaves
 * above the node's historical maximum with nothing emitted in between. `lowerCount` stays correct
 * across such gaps: no calls fall between the previous emitted bucket and b/2, so the cumulative
 * count at b/2 equals the previous emitted bucket's count. Merged series keep this property: the
 * union holds every bucket any of the pooled intervals emitted.
 */
function p99Of(dist: { calls: number; series: Cumulative }): number | null {
  const target = PERCENTILE * dist.calls;
  let lowerCount = 0;
  for (const [bucket, count] of dist.series) {
    if (count >= target) {
      const span = count - lowerCount;
      const fraction = span > 0 ? (target - lowerCount) / span : 1;
      const low = bucket / 2;
      return low * Math.pow(2, Math.min(1, Math.max(0, fraction)));
    }
    lowerCount = count;
  }
  return null; // buckets don't reach 99%: malformed snapshot
}

/** P99 of a single interval, or null when it is unusable. Single-interval helper; see IntervalPooler. */
export function intervalP99(
  before: CommandHistogram | undefined,
  after: CommandHistogram,
): { p99Us: number; calls: number } | null {
  if (!before) return null;
  const dist = intervalDistribution(before, after);
  if (!dist || dist.calls < MIN_INTERVAL_CALLS) return null;
  const p99Us = p99Of(dist);
  return p99Us === null ? null : { p99Us, calls: dist.calls };
}

/**
 * Every command's interval between two consecutive snapshots of one connection. Resets are
 * judged per PAIR, not per command: a command whose counts were small before a reset can pass
 * every per-command check (e.g. {1900, {1:1900}} -> {2005, {1:2000, 1024:2005}} yields an 885us
 * P99 when the real one is ~1us), but in the same pair the busier commands do go backwards. So if
 * any command went backwards or vanished, nothing from the pair is used.
 */
export function diffSnapshots(
  before: StoredLatencyHistogram,
  after: StoredLatencyHistogram,
): SnapshotDiff {
  const empty = (reset: boolean): SnapshotDiff => ({ distributions: [], volumes: [], reset });
  if (after.timestamp <= before.timestamp) return empty(false);
  // LATENCY HISTOGRAM keeps every command ever called until a restart or CONFIG RESETSTAT, so a
  // command that disappears means the counters were reset.
  for (const command of Object.keys(before.data)) {
    if (!(command in after.data)) return empty(true);
  }
  const distributions: IntervalDistribution[] = [];
  const volumes: IntervalVolume[] = [];
  for (const [command, data] of Object.entries(after.data)) {
    const prior = before.data[command];
    if (!prior) continue; // new command: no baseline yet
    const dist = intervalDistribution(prior, data);
    if (!dist) return empty(true);
    const name = command.toLowerCase();
    volumes.push({
      command: name,
      calls: dist.calls,
      startedAt: before.timestamp,
      capturedAt: after.timestamp,
    });
    distributions.push({
      command: name,
      calls: dist.calls,
      series: dist.series,
      startedAt: before.timestamp,
      capturedAt: after.timestamp,
    });
  }
  return { distributions, volumes, reset: false };
}

type PoolPart = IntervalDistribution & { serverVersion: string };

/**
 * Adds consecutive intervals of each command together until they hold `minCalls` calls, then
 * emits one sample and starts over (tumbling, not sliding: a sliding window would repeat one
 * burst in many consecutive samples and satisfy the consecutive-samples rule on its own).
 *
 * 'forward' takes intervals oldest-first (the per-poll path). 'backward' takes them newest-first
 * (the 24h backfill, which pages newest-first and diffs each pair as it goes). A pool restarts on
 * a gap between intervals or a server version change, and drops its far end once it spans more
 * than `maxSpanMs`, so a slow command never mixes latency from hours apart.
 */
export class IntervalPooler {
  private readonly pools = new Map<string, PoolPart[]>();

  constructor(
    private readonly direction: 'forward' | 'backward',
    private readonly minCalls: number = MIN_POOLED_CALLS,
    private readonly maxSpanMs: number = MAX_POOL_SPAN_MS,
  ) {}

  /** Drops every open pool, e.g. after a snapshot pair that straddles a reset. */
  clear(): void {
    this.pools.clear();
  }

  /** Calls waiting in `command`'s open pool. */
  pendingCalls(command: string): number {
    return (this.pools.get(command) ?? []).reduce((sum, p) => sum + p.calls, 0);
  }

  add(dist: IntervalDistribution, serverVersion: string): IntervalPoint | null {
    const forward = this.direction === 'forward';
    let parts = this.pools.get(dist.command);
    if (parts) {
      const edge = forward ? parts[parts.length - 1] : parts[0];
      const contiguous = forward
        ? edge.capturedAt === dist.startedAt
        : edge.startedAt === dist.capturedAt;
      if (!contiguous || edge.serverVersion !== serverVersion) parts = undefined;
    }
    const part: PoolPart = { ...dist, serverVersion };
    if (!parts) parts = [part];
    else if (forward) parts.push(part);
    else parts.unshift(part);
    // Drop the end the pool is growing away from.
    while (
      parts.length > 1 &&
      parts[parts.length - 1].capturedAt - parts[0].startedAt > this.maxSpanMs
    ) {
      if (forward) parts.shift();
      else parts.pop();
    }
    const calls = parts.reduce((sum, p) => sum + p.calls, 0);
    if (calls < this.minCalls) {
      this.pools.set(dist.command, parts);
      return null;
    }
    this.pools.delete(dist.command);
    const p99Us = p99Of({ calls, series: mergeSeries(parts) });
    if (p99Us === null) return null;
    return {
      command: dist.command,
      p99Us,
      calls,
      startedAt: parts[0].startedAt,
      capturedAt: parts[parts.length - 1].capturedAt,
      serverVersion,
    };
  }
}

/**
 * Calls per minute per command over the observations inside [from, to]. Pass IntervalVolume[]
 * (every interval), not samples: samples skip quiet minutes and inflate the rate.
 */
export function callsPerMinute(
  observations: ReadonlyArray<{
    command: string;
    calls: number;
    startedAt: number;
    capturedAt: number;
  }>,
  from: number,
  to: number,
): Map<string, number> {
  const calls = new Map<string, number>();
  const minutes = new Map<string, number>();
  for (const o of observations) {
    if (o.capturedAt < from || o.capturedAt > to) continue;
    calls.set(o.command, (calls.get(o.command) ?? 0) + o.calls);
    minutes.set(o.command, (minutes.get(o.command) ?? 0) + (o.capturedAt - o.startedAt) / 60_000);
  }
  return new Map([...calls].map(([c, n]) => [c, n / Math.max(minutes.get(c) ?? 1, 1e-9)]));
}

type VersionRow = { capturedAt: number; serverVersion: string };

/**
 * Builds a version lookup once: rows sorted by time, collapsed to the points where the version
 * changes, then binary-searched. O(n log n) to build, O(log n) per lookup. Same answers as a
 * linear scan: the latest row at or before `capturedAt`, else the earliest row, else ''.
 * Among rows tied on capturedAt, the later input row wins a match and the first input row is the
 * "earliest" fallback.
 */
export function versionTimeline(rows: ReadonlyArray<VersionRow>): (capturedAt: number) => string {
  const sorted = rows
    .filter((r) => Number.isFinite(r.capturedAt))
    .sort((a, b) => a.capturedAt - b.capturedAt); // stable: ties keep input order
  const earliest = sorted[0]?.serverVersion ?? '';
  const at: number[] = [];
  const version: string[] = [];
  for (const row of sorted) {
    const lastIdx = version.length - 1;
    if (lastIdx >= 0 && at[lastIdx] === row.capturedAt) {
      version[lastIdx] = row.serverVersion; // tie: later input row wins
      continue;
    }
    if (lastIdx >= 0 && version[lastIdx] === row.serverVersion) continue;
    at.push(row.capturedAt);
    version.push(row.serverVersion);
  }
  return (capturedAt: number): string => {
    let lo = 0;
    let hi = at.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid] <= capturedAt) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found === -1 ? earliest : version[found];
  };
}

/**
 * Server version for an interval ending at `capturedAt`. Convenience wrapper; for many lookups
 * build the timeline once with versionTimeline().
 */
export function versionAt(rows: ReadonlyArray<VersionRow>, capturedAt: number): string {
  return versionTimeline(rows)(capturedAt);
}
