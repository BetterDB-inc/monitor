import {
  SCALE_FORECAST_FIT_MS,
  SCALE_FORECAST_MIN_SPAN_MS,
  type ClusterLoadTotal,
  type ClusterNodeLoadSample,
  type ScaleContext,
  type ScaleCpuRead,
  type ScaleEvaluation,
  type ScaleKeyLevel,
  type ScaleMemoryForecast,
  type ScaleMemoryRead,
  type ScaleNote,
  type ScaleNotSupportedReason,
  type ScalePrimaryRead,
  type ScaleProjection,
  type ScaleRecommendationSettings,
  type ScaleRule,
  type ScaleSeriesPoint,
  type ScaleSlotStatsState,
} from '@betterdb/shared';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// The placement trigger's convention: the rule holds when 90% of the covered minutes
// are over the line, once 80% of the window is covered.
export const SCALE_OVER_SHARE = 0.9;
export const SCALE_MIN_COVERAGE = 0.8;

export interface ScalePinnedSlots {
  // Share of the primary's slot CPU carried by its pinned slots.
  share: number;
  slots: number[];
}

export interface ScaleSlotStatsFacts {
  state: ScaleSlotStatsState;
  // Per primary: the slots that each carry at least the planner's pinned share of the
  // shard's CPU. Empty without per-slot stats.
  pinned: ReadonlyMap<string, ScalePinnedSlots>;
}

export interface ScaleSlotMoveFacts {
  // Placement can recommend slot moves here: per-slot stats, a cluster-wide view, a
  // server that can move slots, and not a managed service.
  supported: boolean;
  // Whether the planner returns a plan for this shard now.
  planFor(nodeId: string): boolean;
}

export interface ScaleEvaluationInput {
  clusterId: string;
  now: number;
  settings: ScaleRecommendationSettings;
  // The rows of the window, ascending by timestamp.
  samples: readonly ClusterNodeLoadSample[];
  // Cluster totals per tick over the forecast's fit window.
  totals: readonly ClusterLoadTotal[];
  slotStats: ScaleSlotStatsFacts;
  slotMoves: ScaleSlotMoveFacts;
}

export const NO_SLOT_STATS: ScaleSlotStatsFacts = { state: 'unsupported', pinned: new Map() };
export const NO_SLOT_MOVES: ScaleSlotMoveFacts = { supported: false, planFor: () => false };

export interface Tick {
  timestamp: number;
  primaryCount: number;
  rows: ClusterNodeLoadSample[];
}

interface Thresholds {
  avg: number;
  max: number;
  floor: number;
}

interface Measure {
  avg: number | null;
  max: number | null;
  overShare: number | null;
  avgOverShare: number | null;
  coveredMinutes: number;
  fired: boolean;
  viaMaxOnly: boolean;
}

export const mean = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

// A tick is complete when every slot-owning primary discovery listed answered. Ticks
// with a primary missing count toward neither side of the window.
export function completeTicks(
  samples: readonly ClusterNodeLoadSample[],
  from: number,
  to: number,
): Tick[] {
  const byTimestamp = new Map<number, Tick>();
  for (const sample of samples) {
    if (sample.timestamp <= from || sample.timestamp > to) continue;
    const tick = byTimestamp.get(sample.timestamp) ?? {
      timestamp: sample.timestamp,
      primaryCount: sample.primaryCount,
      rows: [],
    };
    if (!tick.rows.some((row) => row.nodeId === sample.nodeId)) tick.rows.push(sample);
    byTimestamp.set(sample.timestamp, tick);
  }
  // One tick per minute: the collector runs once a minute, and a late tick that lands in
  // the same minute as the one before replaces it.
  const byMinute = new Map<number, Tick>();
  for (const tick of [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp)) {
    if (tick.primaryCount <= 0 || tick.rows.length < tick.primaryCount) continue;
    byMinute.set(Math.floor(tick.timestamp / MINUTE_MS), tick);
  }
  return [...byMinute.values()];
}

function thresholdsOf(avg: number, max: number, floor: number): Thresholds {
  return { avg: avg / 100, max: max / 100, floor: floor / 100 };
}

function measure(
  ticks: readonly Tick[],
  valuesOf: (tick: Tick) => number[] | null,
  thresholds: Thresholds,
  windowMinutes: number,
): Measure {
  let over = 0;
  let avgOver = 0;
  const avgs: number[] = [];
  const maxes: number[] = [];
  for (const tick of ticks) {
    const values = valuesOf(tick);
    if (!values || values.length === 0) continue;
    const avg = mean(values);
    const max = Math.max(...values);
    avgs.push(avg);
    maxes.push(max);
    if (avg >= thresholds.avg) avgOver++;
    if (avg >= thresholds.avg || (max >= thresholds.max && avg >= thresholds.floor)) over++;
  }
  const covered = avgs.length;
  if (covered === 0) {
    return {
      avg: null,
      max: null,
      overShare: null,
      avgOverShare: null,
      coveredMinutes: 0,
      fired: false,
      viaMaxOnly: false,
    };
  }
  const overShare = over / covered;
  const avgOverShare = avgOver / covered;
  const fired = covered / windowMinutes >= SCALE_MIN_COVERAGE && overShare >= SCALE_OVER_SHARE;
  return {
    avg: mean(avgs),
    max: mean(maxes),
    overShare,
    avgOverShare,
    coveredMinutes: covered,
    fired,
    viaMaxOnly: fired && avgOverShare < SCALE_OVER_SHARE,
  };
}

function isOver(values: number[] | null, thresholds: Thresholds): boolean {
  if (!values || values.length === 0) return false;
  const avg = mean(values);
  return (
    avg >= thresholds.avg || (Math.max(...values) >= thresholds.max && avg >= thresholds.floor)
  );
}

export function cpuValuesOf(adjust?: (row: ClusterNodeLoadSample) => number) {
  return (tick: Tick): number[] | null => {
    const values = tick.rows
      .filter((row) => row.cpuBusy !== null)
      .map((row) => (adjust ? adjust(row) : (row.cpuBusy as number)));
    // The CPU of a minute is read over the primaries that report a source, when at least
    // half of them do.
    return values.length * 2 >= tick.primaryCount ? values : null;
  };
}

export function memoryValuesOf(tick: Tick): number[] | null {
  // A missing used_memory is not an empty primary. The minute does not count for memory.
  if (tick.rows.some((row) => row.usedMemory === null || row.maxmemory <= 0)) return null;
  return tick.rows.map((row) => (row.usedMemory as number) / row.maxmemory);
}

// Unread primaries contribute zero only to the lower bound. If that still crosses
// a cluster-wide line, the missing readings cannot make the minute quiet.
function readableMemoryOver(tick: Tick, thresholds: Thresholds): boolean {
  return isOver(
    tick.rows.map((row) =>
      row.usedMemory === null || row.maxmemory <= 0 ? 0 : row.usedMemory / row.maxmemory,
    ),
    thresholds,
  );
}

function cpuRead(
  latest: Tick,
  ticks: readonly Tick[],
  settings: ScaleRecommendationSettings,
): { read: ScaleCpuRead; thresholds: Thresholds } {
  const thresholds = thresholdsOf(
    settings.cpuAvgPercent,
    settings.cpuMaxPercent,
    settings.cpuMaxAvgFloorPercent,
  );
  const withSource = latest.rows.filter((row) => row.cpuSource !== 'none').length;
  if (withSource * 2 < latest.primaryCount) {
    const ioThreads = latest.rows.some((row) => row.cpuSource === 'none' && row.ioThreadsActive);
    return {
      read: {
        ran: false,
        notRunReason: ioThreads ? 'io_threads' : 'few_sources',
        fired: false,
        viaMaxOnly: false,
        avg: null,
        max: null,
        overShare: null,
        coveredMinutes: 0,
      },
      thresholds,
    };
  }
  const result = measure(ticks, cpuValuesOf(), thresholds, settings.windowMinutes);
  return {
    read: {
      ran: true,
      notRunReason: null,
      fired: result.fired,
      viaMaxOnly: result.viaMaxOnly,
      avg: result.avg,
      max: result.max,
      overShare: result.overShare,
      coveredMinutes: result.coveredMinutes,
    },
    thresholds,
  };
}

/**
 * A straight line through the cluster's total used memory over up to 7 days, once at
 * least a day of complete ticks is stored. Null without enough data.
 */
export function memoryForecastOf(
  totals: readonly ClusterLoadTotal[],
  now: number,
  horizonDays: number,
): ScaleMemoryForecast | null {
  const points = totals.filter(
    (total) =>
      total.primaryCount > 0 &&
      total.rows >= total.primaryCount &&
      total.maxmemory > 0 &&
      total.timestamp > now - SCALE_FORECAST_FIT_MS &&
      total.timestamp <= now,
  );
  if (points.length < 3) return null;
  const span = points[points.length - 1].timestamp - points[0].timestamp;
  if (span < SCALE_FORECAST_MIN_SPAN_MS) return null;
  const xs = points.map((point) => (point.timestamp - now) / DAY_MS);
  const ys = points.map((point) => point.usedMemory);
  const xMean = mean(xs);
  const yMean = mean(ys);
  let covariance = 0;
  let variance = 0;
  for (let i = 0; i < xs.length; i++) {
    covariance += (xs[i] - xMean) * (ys[i] - yMean);
    variance += (xs[i] - xMean) ** 2;
  }
  const slope = variance === 0 ? 0 : covariance / variance;
  const atNow = yMean - slope * xMean;
  const totalMaxmemory = points[points.length - 1].maxmemory;
  const projected = atNow + slope * horizonDays;
  let reachesLimitAt: number | null = null;
  if (atNow >= totalMaxmemory) reachesLimitAt = now;
  else if (slope > 0) reachesLimitAt = now + ((totalMaxmemory - atNow) / slope) * DAY_MS;
  return {
    fired: slope > 0 && projected >= totalMaxmemory,
    spanHours: span / (60 * MINUTE_MS),
    bytesPerDay: slope,
    totalMaxmemory,
    reachesLimitAt,
    projectedShare: projected / totalMaxmemory,
  };
}

function memoryRead(
  latest: Tick,
  ticks: readonly Tick[],
  totals: readonly ClusterLoadTotal[],
  settings: ScaleRecommendationSettings,
  now: number,
): ScaleMemoryRead {
  const empty = {
    avg: null,
    max: null,
    overShare: null,
    coveredMinutes: 0,
    fired: false,
    forecast: null,
  };
  if (latest.rows.some((row) => row.maxmemory <= 0)) {
    return { ...empty, applies: false, leftOutReason: 'no_maxmemory' };
  }
  // On an eviction policy the cache is full by design, so memory never triggers.
  if (latest.rows.some((row) => row.maxmemoryPolicy !== 'noeviction')) {
    return { ...empty, applies: false, leftOutReason: 'eviction_policy' };
  }
  const thresholds = thresholdsOf(
    settings.memoryAvgPercent,
    settings.memoryMaxPercent,
    settings.memoryMaxAvgFloorPercent,
  );
  const result = measure(ticks, memoryValuesOf, thresholds, settings.windowMinutes);
  return {
    applies: true,
    leftOutReason: null,
    fired: result.fired,
    avg: result.avg,
    max: result.max,
    overShare: result.overShare,
    coveredMinutes: result.coveredMinutes,
    forecast:
      settings.forecastDays === null ? null : memoryForecastOf(totals, now, settings.forecastDays),
  };
}

// With the pinned-slot share stored on each minute, take away that minute's pinned CPU
// for each primary over the line that still has pinned slots now. The current snapshot
// is not applied to earlier minutes: a slot that becomes hot late must not erase CPU
// those minutes did not spend on it. A primary with no pinned slots now is left as it
// is, so the result does not name it with an empty slot list. When the CPU rule no
// longer holds, one key or hash tag explains the load. When it no longer holds without
// the pinned slots, but the primaries that were not adjusted meet it on their own, the
// load is not one key: the recommendation stands, and the hot slots are reported next
// to it.
function keyLevelOf(
  ticks: readonly Tick[],
  settings: ScaleRecommendationSettings,
  thresholds: Thresholds,
  slotStats: ScaleSlotStatsFacts,
): { keyLevel: ScaleKeyLevel | null; hotKeys: ScaleKeyLevel | null } {
  const none = { keyLevel: null, hotKeys: null };
  if (slotStats.state !== 'on' || slotStats.pinned.size === 0) return none;
  const adjusted = new Set<string>();
  const accountedSlots = new Set<number>();
  const adjust = (row: ClusterNodeLoadSample): number => {
    const busy = row.cpuBusy as number;
    const share = row.pinnedSlotShare ?? null;
    const slots = slotStats.pinned.get(row.nodeId)?.slots;
    const measuredSlots = row.pinnedSlots;
    if (
      busy < thresholds.avg ||
      share === null ||
      share <= 0 ||
      row.slotCpuUsecPerSec === null ||
      !slots?.length ||
      !measuredSlots?.length ||
      !measuredSlots.every((slot) => slots.includes(slot))
    ) {
      return busy;
    }
    adjusted.add(row.nodeId);
    for (const slot of measuredSlots) accountedSlots.add(slot);
    return Math.max(0, busy - (share * row.slotCpuUsecPerSec) / 1_000_000);
  };
  const result = measure(ticks, cpuValuesOf(adjust), thresholds, settings.windowMinutes);
  if (result.fired || adjusted.size === 0) return none;
  const nodeIds = [...adjusted].sort();
  const slots = [...accountedSlots].sort((a, b) => a - b);
  const found = { nodeIds, slots };
  const others = ticks
    .map((tick) => {
      const rows = tick.rows.filter((row) => !adjusted.has(row.nodeId));
      return { ...tick, rows, primaryCount: rows.length };
    })
    .filter((tick) => tick.rows.length > 0);
  if (others.length === 0) return { keyLevel: found, hotKeys: null };
  const rest = measure(others, cpuValuesOf(), thresholds, settings.windowMinutes);
  return rest.fired ? { keyLevel: null, hotKeys: found } : { keyLevel: found, hotKeys: null };
}

function primariesOf(latest: Tick, ticks: readonly Tick[]): ScalePrimaryRead[] {
  return [...latest.rows]
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .map((row) => {
      const busy = ticks.flatMap((tick) =>
        tick.rows
          .filter((each) => each.nodeId === row.nodeId && each.cpuBusy !== null)
          .map((each) => each.cpuBusy as number),
      );
      return {
        nodeId: row.nodeId,
        shardId: row.shardId,
        address: row.address,
        cpuBusy: busy.length > 0 ? mean(busy) : null,
        latestCpuMeasured: row.cpuBusy !== null,
        cpuSource: row.cpuSource,
        memoryShare:
          row.usedMemory !== null && row.maxmemory > 0 ? row.usedMemory / row.maxmemory : null,
        usedMemory: row.usedMemory,
        maxmemory: row.maxmemory,
        maxmemoryPolicy: row.maxmemoryPolicy,
        ioThreadsActive: row.ioThreadsActive,
      };
    });
}

function contextOf(latest: Tick): ScaleContext {
  const evictions = latest.rows
    .map((row) => row.evictedPerSec)
    .filter((value): value is number => value !== null);
  const loops = latest.rows
    .map((row) => row.eventLoopBusy)
    .filter((value): value is number => value !== null);
  return {
    evictedPerSec: evictions.length > 0 ? evictions.reduce((a, b) => a + b, 0) : null,
    opsPerSec: latest.rows.reduce((sum, row) => sum + row.opsPerSec, 0),
    connectedClients: latest.rows.reduce((sum, row) => sum + row.connectedClients, 0),
    eventLoopBusy: loops.length > 0 ? Math.max(...loops) : null,
  };
}

export function topologyOf(
  rows: readonly Pick<ClusterNodeLoadSample, 'nodeId' | 'slotCount'>[],
): string {
  return [...rows]
    .map((row) => `${row.nodeId}:${row.slotCount}`)
    .sort()
    .join(',');
}

// Shards needed to bring a cluster average down to the target, kept within N + 1 and 2N.
// A tiny tolerance keeps 3 x 0.5 / 0.5 at 3 when floating point reads it as 3.0000001.
export function shardsFor(shards: number, average: number, targetShare: number): number {
  return Math.ceil((shards * average) / targetShare - 1e-9);
}

function emptyCpu(): ScaleCpuRead {
  return {
    ran: false,
    notRunReason: null,
    fired: false,
    viaMaxOnly: false,
    avg: null,
    max: null,
    overShare: null,
    coveredMinutes: 0,
  };
}

function emptyMemory(): ScaleMemoryRead {
  return {
    applies: false,
    leftOutReason: null,
    fired: false,
    avg: null,
    max: null,
    overShare: null,
    coveredMinutes: 0,
    forecast: null,
  };
}

export function notSupportedEvaluation(
  clusterId: string,
  now: number,
  reason: ScaleNotSupportedReason,
  slotStats: ScaleSlotStatsState = 'unsupported',
): ScaleEvaluation {
  return {
    clusterId,
    evaluatedAt: now,
    state: 'not_supported',
    reason,
    readyInMs: null,
    coverage: 0,
    currentShards: 0,
    targetShards: null,
    uncappedTarget: null,
    rules: [],
    cpu: emptyCpu(),
    memory: emptyMemory(),
    keyLevel: null,
    hotKeys: null,
    rebalanceShardId: null,
    notes: [],
    projection: null,
    primaries: [],
    context: null,
    slotStats,
    latestMinuteOver: false,
    latestMinuteMeasured: false,
    latestCompleteAt: null,
    topology: '',
    scaleIn: null,
  };
}

function minuteClock(
  latest: Tick,
  now: number,
  cpu: { read: { ran: boolean }; thresholds: Thresholds },
  memoryApplies: boolean,
  settings: ScaleRecommendationSettings,
): { latestMinuteMeasured: boolean; latestCompleteAt: number; latestMinuteOver: boolean } {
  const memoryThresholds = thresholdsOf(
    settings.memoryAvgPercent,
    settings.memoryMaxPercent,
    settings.memoryMaxAvgFloorPercent,
  );
  const memoryValues = memoryValuesOf(latest);
  const memoryGapped = memoryApplies && memoryValues === null;
  const cpuComplete = latest.rows.every((row) => row.cpuBusy !== null);
  const cpuOver = cpu.read.ran && isOver(cpuValuesOf()(latest), cpu.thresholds);
  const readableOver = memoryGapped && readableMemoryOver(latest, memoryThresholds);
  const memoryOver = memoryApplies && (isOver(memoryValues, memoryThresholds) || readableOver);
  const gappedOver = memoryGapped && ((cpuComplete && cpuOver) || readableOver);
  return {
    latestMinuteMeasured:
      latest.timestamp === now &&
      ((cpuComplete && !memoryGapped) || (memoryApplies && memoryValues !== null) || gappedOver),
    latestCompleteAt: latest.timestamp,
    latestMinuteOver: cpuOver || memoryOver,
  };
}

/**
 * Decides whether a cluster needs more shards. A pure function of the stored series,
 * the settings and the per-slot and placement facts, so the benchmark can run it
 * against a model. Scale in is read on top of it, by withScaleIn.
 */
export function evaluateScale(input: ScaleEvaluationInput): ScaleEvaluation {
  const { settings, now } = input;
  const windowMinutes = settings.windowMinutes;
  const ticks = completeTicks(input.samples, now - windowMinutes * MINUTE_MS, now);
  const coverage = Math.min(1, ticks.length / windowMinutes);
  const neededMinutes = Math.ceil(SCALE_MIN_COVERAGE * windowMinutes);
  const readyInMs = Math.max(0, neededMinutes - ticks.length) * MINUTE_MS;
  const latest = ticks[ticks.length - 1];
  const base: ScaleEvaluation = {
    ...notSupportedEvaluation(input.clusterId, now, 'no_primaries', input.slotStats.state),
    state: 'collecting',
    reason: null,
    readyInMs,
    coverage,
  };
  if (!latest) return base;

  const shards = latest.primaryCount;
  const cpu = cpuRead(latest, ticks, settings);
  const memory = memoryRead(latest, ticks, input.totals, settings, now);
  const notes: ScaleNote[] = [];
  if (!cpu.read.ran) notes.push('cpu_left_out');
  if (memory.leftOutReason === 'no_maxmemory') notes.push('memory_left_out');
  if (input.slotStats.state === 'off') notes.push('slot_stats_off');
  const read: ScaleEvaluation = {
    ...base,
    currentShards: shards,
    cpu: cpu.read,
    memory,
    primaries: primariesOf(latest, ticks),
    context: contextOf(latest),
    topology: topologyOf(latest.rows),
    // A minute is measured when a rule can be read in it: a CPU reading on every
    // primary, or the memory rule with a used memory for every primary. A minute the
    // memory rule applies to, with a used memory missing, does not add quiet time. It
    // is measured only when it is over, so the clock restarts: a readable primary over
    // the memory line, or a complete CPU reading that is over the line.
    ...minuteClock(latest, now, cpu, memory.applies, settings),
    notes,
  };
  if (coverage < SCALE_MIN_COVERAGE) return read;

  let cpuOutcome: 'none' | 'recommend' | 'rebalance_first' | 'key_level' = 'none';
  let keyLevel: ScaleKeyLevel | null = null;
  let hotKeys: ScaleKeyLevel | null = null;
  let rebalanceShardId: string | null = null;
  if (cpu.read.fired) {
    ({ keyLevel, hotKeys } = keyLevelOf(ticks, settings, cpu.thresholds, input.slotStats));
    if (keyLevel) {
      cpuOutcome = 'key_level';
    } else if (cpu.read.viaMaxOnly) {
      const busiest = [...read.primaries]
        .filter((primary) => primary.cpuBusy !== null)
        .sort((a, b) => (b.cpuBusy as number) - (a.cpuBusy as number))[0];
      if (busiest && input.slotMoves.supported && input.slotMoves.planFor(busiest.nodeId)) {
        cpuOutcome = 'rebalance_first';
        rebalanceShardId = busiest.nodeId;
      } else {
        cpuOutcome = 'recommend';
      }
    } else {
      cpuOutcome = 'recommend';
    }
  }
  const forecastFired = memory.forecast?.fired === true;
  const rules: ScaleRule[] = [];
  if (cpuOutcome === 'recommend') rules.push('cpu');
  if (memory.fired) rules.push('memory');
  if (forecastFired) rules.push('memory_forecast');

  if (rules.length === 0) {
    const state =
      cpuOutcome === 'rebalance_first'
        ? 'rebalance_first'
        : cpuOutcome === 'key_level'
          ? 'key_level'
          : 'ok';
    return { ...read, state, readyInMs: null, keyLevel, hotKeys, rebalanceShardId };
  }

  const target = settings.targetPercent / 100;
  const needs: number[] = [];
  if (cpuOutcome === 'recommend' && cpu.read.avg !== null) {
    needs.push(shardsFor(shards, cpu.read.avg, target));
  }
  if (memory.fired && memory.avg !== null) needs.push(shardsFor(shards, memory.avg, target));
  if (forecastFired && memory.forecast) {
    needs.push(shardsFor(shards, memory.forecast.projectedShare, target));
  }
  const uncappedTarget = Math.max(shards + 1, ...needs);
  const targetShards = Math.min(uncappedTarget, 2 * shards);
  if (cpuOutcome === 'recommend') {
    if (cpu.read.viaMaxOnly) notes.push('uneven_load');
    if (input.slotStats.state !== 'on') notes.push('hot_key_unchecked');
    if (hotKeys) notes.push('hot_key_present');
  }
  if (uncappedTarget > targetShards) notes.push('cap_applied');
  return {
    ...read,
    state: 'recommended',
    readyInMs: null,
    targetShards,
    uncappedTarget,
    rules,
    keyLevel,
    hotKeys,
    rebalanceShardId,
    notes,
    projection: projectionOf(read, latest, shards, targetShards, input.slotStats.state),
  };
}

function projectionOf(
  read: ScaleEvaluation,
  latest: Tick,
  shards: number,
  targetShards: number,
  slotStats: ScaleSlotStatsState,
): ScaleProjection {
  const after = (value: number | null) => (value === null ? null : (value * shards) / targetShards);
  const slotCpu = latest.rows.map((row) => row.slotCpuUsecPerSec);
  const commandCpu =
    slotStats === 'on' && slotCpu.every((value) => value !== null)
      ? (slotCpu as number[]).reduce((sum, value) => sum + value, 0) / targetShards
      : null;
  return {
    cpuAvgAfter: read.cpu.ran ? after(read.cpu.avg) : null,
    memoryAvgAfter: read.memory.applies ? after(read.memory.avg) : null,
    commandCpuPerShardAfter: commandCpu,
  };
}

/** The window's per-minute cluster average and busiest primary, for the chart. */
export function scaleSeriesOf(
  samples: readonly ClusterNodeLoadSample[],
  now: number,
  windowMinutes: number,
): ScaleSeriesPoint[] {
  return completeTicks(samples, now - windowMinutes * MINUTE_MS, now).map((tick) => {
    const cpu = cpuValuesOf()(tick);
    const memory = memoryValuesOf(tick);
    return {
      timestamp: tick.timestamp,
      cpuAvg: cpu && cpu.length > 0 ? mean(cpu) : null,
      cpuMax: cpu && cpu.length > 0 ? Math.max(...cpu) : null,
      memoryAvg: memory && memory.length > 0 ? mean(memory) : null,
      memoryMax: memory && memory.length > 0 ? Math.max(...memory) : null,
    };
  });
}
