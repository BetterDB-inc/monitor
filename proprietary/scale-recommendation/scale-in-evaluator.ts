import {
  SCALE_IN_AVG_PERCENT,
  SCALE_IN_HISTORY_DAYS,
  SCALE_IN_HISTORY_MS,
  SCALE_IN_MAX_PERCENT,
  SCALE_IN_MEMORY_HEADROOM,
  SCALE_IN_RECENT_MIN_MINUTES,
  type ClusterNodeLoadSample,
  type ScaleEvaluation,
  type ScaleInBlocker,
  type ScaleInMeasure,
  type ScaleInMemoryFit,
  type ScaleInRead,
  type ScaleLoadHour,
  type ScaleRecommendationSettings,
} from '@betterdb/shared';
import {
  SCALE_MIN_COVERAGE,
  completeTicks,
  cpuValuesOf,
  mean,
  memoryValuesOf,
} from './scale-evaluator';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_MINUTES = SCALE_IN_HISTORY_MS / MINUTE_MS;
// 80% of the 14 days, and 80% of each of them.
const NEEDED_MINUTES = Math.ceil(SCALE_MIN_COVERAGE * HISTORY_MINUTES);
const NEEDED_DAY_MINUTES = Math.ceil(SCALE_MIN_COVERAGE * 24 * 60);

export interface ScaleInInput {
  // Complete hours of the series, ascending. Hours before the 14 days are ignored.
  hours: readonly ScaleLoadHour[];
  // The end of the last complete hour; the 14 days end here.
  end: number;
  // The smallest shard count scale in may leave.
  floor: number;
  // In-memory storage keeps 7 days of samples, fewer than the 14 scale in needs.
  memoryStorage: boolean;
  // The days of samples the retention window keeps, when it is fewer than 14.
  retentionDays: number | null;
  // When a scale-out and a scale-in recommendation were last acted on, if they were.
  lastIncreaseAt: number | null;
  lastDecreaseAt: number | null;
  // A scale-out recommendation is open, snoozed or being measured.
  scaleOutActive: boolean;
  // The last 60 minutes as one summary, read only while a scale-in recommendation is
  // open, so a lasting rise is seen before its hour is complete. It counts for a measure
  // when 48 of its minutes are covered. Opening a recommendation uses complete hours only.
  recent?: ScaleLoadHour | null;
  // The hour in progress. It does not count as load. A shard count that rose or fell in
  // it still starts the cooldown, including when the count has already returned.
  openHour?: ScaleLoadHour | null;
  // A recommendation cleared because removing a shard was no longer safe; none opens
  // again before this time.
  reopensAt: number | null;
}

/**
 * Sums complete minutes into hours: the mean of the cluster average and of the busiest
 * primary, for CPU and for memory, with the same complete-minute and CPU-source rules
 * as the scale-out window.
 */
export function scaleLoadHoursOf(
  samples: readonly ClusterNodeLoadSample[],
  // The start of the summary a minute belongs to: its clock hour by default.
  bucketOf: (timestamp: number) => number = (timestamp) =>
    Math.floor(timestamp / HOUR_MS) * HOUR_MS,
): ScaleLoadHour[] {
  const hours = new Map<
    number,
    ScaleLoadHour & { cpuAvgs: number[]; cpuMaxes: number[]; memAvgs: number[]; memMaxes: number[] }
  >();
  for (const tick of completeTicks(samples, -Infinity, Infinity)) {
    const from = bucketOf(tick.timestamp);
    const hour = hours.get(from) ?? {
      from,
      minutes: 0,
      cpuMinutes: 0,
      memoryMinutes: 0,
      cpuAvg: null,
      cpuMax: null,
      memoryAvg: null,
      memoryMax: null,
      shardsFirst: tick.primaryCount,
      shardsLast: tick.primaryCount,
      shardsRose: false,
      shardsFell: false,
      cpuAvgs: [],
      cpuMaxes: [],
      memAvgs: [],
      memMaxes: [],
    };
    hour.minutes++;
    if (tick.primaryCount > hour.shardsLast) hour.shardsRose = true;
    if (tick.primaryCount < hour.shardsLast) hour.shardsFell = true;
    hour.shardsLast = tick.primaryCount;
    const cpu = tick.rows.every((row) => row.cpuBusy !== null) ? cpuValuesOf()(tick) : null;
    if (cpu && cpu.length > 0) {
      hour.cpuAvgs.push(mean(cpu));
      hour.cpuMaxes.push(Math.max(...cpu));
    }
    const memory = memoryValuesOf(tick);
    if (memory && memory.length > 0) {
      hour.memAvgs.push(mean(memory));
      hour.memMaxes.push(Math.max(...memory));
    }
    hours.set(from, hour);
  }
  return [...hours.values()]
    .sort((a, b) => a.from - b.from)
    .map(({ cpuAvgs, cpuMaxes, memAvgs, memMaxes, ...hour }) => ({
      ...hour,
      cpuMinutes: cpuAvgs.length,
      memoryMinutes: memAvgs.length,
      cpuAvg: cpuAvgs.length > 0 ? mean(cpuAvgs) : null,
      cpuMax: cpuMaxes.length > 0 ? mean(cpuMaxes) : null,
      memoryAvg: memAvgs.length > 0 ? mean(memAvgs) : null,
      memoryMax: memMaxes.length > 0 ? mean(memMaxes) : null,
    }));
}

function measureOf(
  hours: readonly ScaleLoadHour[],
  pick: (hour: ScaleLoadHour) => { minutes: number; avg: number | null; max: number | null },
): ScaleInMeasure {
  let covered = 0;
  let avgSum = 0;
  let maxSum = 0;
  let busiestHour: ScaleInMeasure['busiestHour'] = null;
  let peakMax: number | null = null;
  for (const hour of hours) {
    const { minutes, avg, max } = pick(hour);
    if (minutes === 0 || avg === null || max === null) continue;
    covered += minutes;
    avgSum += avg * minutes;
    maxSum += max * minutes;
    // A few measured minutes do not make an hour: it can be the busiest hour only with
    // 48 of them for this measure.
    if (minutes < SCALE_IN_RECENT_MIN_MINUTES) continue;
    if (!busiestHour || avg > busiestHour.avg) busiestHour = { from: hour.from, avg, max };
    if (peakMax === null || max > peakMax) peakMax = max;
  }
  return {
    avg: covered > 0 ? avgSum / covered : null,
    max: covered > 0 ? maxSum / covered : null,
    coveredMinutes: covered,
    busiestHour,
    peakMax,
  };
}

// The time the shard count last rose, or fell, within the hours or since the last one.
function lastChangeOf(
  hours: readonly ScaleLoadHour[],
  shardsNow: number,
  end: number,
  direction: 'rose' | 'fell',
): number | null {
  const moved = (before: number, after: number) =>
    direction === 'rose' ? after > before : after < before;
  let last: number | null = null;
  for (let i = 0; i < hours.length; i++) {
    const previous = hours[i - 1];
    const within = direction === 'rose' ? hours[i].shardsRose : hours[i].shardsFell;
    if (within || (previous && moved(previous.shardsLast, hours[i].shardsFirst))) {
      last = hours[i].from;
    }
  }
  const latest = hours[hours.length - 1];
  if (latest && shardsNow > 0 && moved(latest.shardsLast, shardsNow)) last = end;
  return last;
}

// The latest of the times that fall within the 14 days.
const latestSince = (from: number, ...times: (number | null)[]): number | null =>
  times
    .filter((at): at is number => at !== null && at >= from)
    .reduce<number | null>((latest, at) => (latest === null || at > latest ? at : latest), null);

// Tries every primary as the one to remove. Fits only when the data of each fits on the
// others; reports the primary whose data has the least room.
function memoryFitOf(evaluation: ScaleEvaluation): ScaleInMemoryFit | null {
  const primaries = evaluation.primaries;
  if (
    primaries.length < 2 ||
    primaries.some((primary) => primary.maxmemory <= 0 || primary.usedMemory === null)
  ) {
    return null;
  }
  const freeOf = (primary: (typeof primaries)[number]) =>
    Math.max(0, primary.maxmemory - (primary.usedMemory as number));
  const totalFree = primaries.reduce((sum, primary) => sum + freeOf(primary), 0);
  const checks = primaries.map((primary) => {
    const freeOnRest = totalFree - freeOf(primary);
    const needed = SCALE_IN_MEMORY_HEADROOM * (primary.usedMemory as number);
    return {
      nodeId: primary.nodeId,
      address: primary.address,
      usedMemory: primary.usedMemory as number,
      freeOnRest,
      needed,
      fits: freeOnRest >= needed,
    };
  });
  const worst = checks.reduce((tightest, each) =>
    each.freeOnRest - each.needed < tightest.freeOnRest - tightest.needed ? each : tightest,
  );
  return { ...worst, fits: checks.every((each) => each.fits) };
}

// The 14 days are the 14 most recent complete UTC days. The day in progress is not one
// of them; its complete hours still count for the load rules.
export const scaleInWindowFrom = (end: number): number =>
  Math.floor(end / DAY_MS) * DAY_MS - SCALE_IN_HISTORY_MS;

// Minutes covered in each of the 14 UTC days that end at `daysEnd`. Hours from `end` on
// have not happened yet and count as fully covered.
function dayMinutesOf(
  minutesAt: ReadonlyMap<number, number>,
  end: number,
  daysEnd: number,
): number[] {
  return Array.from({ length: SCALE_IN_HISTORY_DAYS }, (_, day) => {
    const dayFrom = daysEnd - SCALE_IN_HISTORY_MS + day * DAY_MS;
    let minutes = 0;
    for (let hour = 0; hour < 24; hour++) {
      const at = dayFrom + hour * HOUR_MS;
      minutes += at >= end ? 60 : (minutesAt.get(at) ?? 0);
    }
    return minutes;
  });
}

const historyCovered = (days: readonly number[]): boolean =>
  days.every((minutes) => minutes >= NEEDED_DAY_MINUTES);

// The time until each of the 14 most recent complete UTC days is 80% covered, when every
// minute from now on is covered.
function readyInOf(minutesAt: ReadonlyMap<number, number>, end: number, now: number): number {
  const today = Math.floor(end / DAY_MS) * DAY_MS;
  for (let ahead = 1; ahead <= SCALE_IN_HISTORY_DAYS + 1; ahead++) {
    const daysEnd = today + ahead * DAY_MS;
    if (historyCovered(dayMinutesOf(minutesAt, end, daysEnd))) return Math.max(0, daysEnd - now);
  }
  return Math.max(0, today + (SCALE_IN_HISTORY_DAYS + 1) * DAY_MS - now);
}

// The busiest hour of every day is at most the line when the busiest hour of all the
// hours read is, so the rule reads the highest hourly values: over the line when an
// hour's cluster average is above 40%, or its busiest primary above 60%.
const overLines = (measure: ScaleInMeasure): boolean =>
  measure.busiestHour !== null &&
  measure.peakMax !== null &&
  (measure.busiestHour.avg > SCALE_IN_AVG_PERCENT / 100 ||
    measure.peakMax > SCALE_IN_MAX_PERCENT / 100);

/**
 * Whether the cluster can run with one shard fewer. Every rule of the spec is read and
 * each one that does not hold is listed; a recommendation needs none.
 */
export function evaluateScaleIn(
  input: ScaleInInput,
  evaluation: ScaleEvaluation,
  settings: ScaleRecommendationSettings,
): ScaleInRead {
  const from = scaleInWindowFrom(input.end);
  const today = from + SCALE_IN_HISTORY_MS;
  const hours = input.hours.filter((hour) => hour.from >= from && hour.from < input.end);
  const completeDays = hours.filter((hour) => hour.from < today);
  // The load rules of an open recommendation also read the last 60 minutes. Like any
  // hour, they count for a measure once 48 of its minutes are covered.
  const loadHours = input.recent ? [...hours, input.recent] : hours;
  const shards = evaluation.currentShards;
  const primaries = evaluation.primaries;
  const minutes = completeDays.reduce((sum, hour) => sum + hour.minutes, 0);
  const coverage = Math.min(1, minutes / HISTORY_MINUTES);
  const minutesAt = new Map(hours.map((hour) => [hour.from, hour.minutes]));
  const days = dayMinutesOf(minutesAt, input.end, today);
  const pick =
    (kind: 'cpu' | 'memory') =>
    (hour: ScaleLoadHour): { minutes: number; avg: number | null; max: number | null } =>
      kind === 'cpu'
        ? { minutes: hour.cpuMinutes, avg: hour.cpuAvg, max: hour.cpuMax }
        : { minutes: hour.memoryMinutes, avg: hour.memoryAvg, max: hour.memoryMax };
  const cpu = measureOf(loadHours, pick('cpu'));
  const memory = measureOf(loadHours, pick('memory'));
  // Coverage counts the complete days only. Each day needs 80% of its minutes with a
  // reading of CPU, and of memory, too: a day without one cannot show that measure
  // stayed under the lines.
  const readableEachDay = (minutesOf: (hour: ScaleLoadHour) => number) =>
    dayMinutesOf(
      new Map(hours.map((hour) => [hour.from, minutesOf(hour)])),
      input.end,
      today,
    ).every((minutes) => minutes >= NEEDED_DAY_MINUTES);
  const cpuCovered =
    measureOf(completeDays, pick('cpu')).coveredMinutes >= NEEDED_MINUTES &&
    readableEachDay((hour) => hour.cpuMinutes);
  const memoryCovered =
    measureOf(completeDays, pick('memory')).coveredMinutes >= NEEDED_MINUTES &&
    readableEachDay((hour) => hour.memoryMinutes);
  const changesFrom = input.end - SCALE_IN_HISTORY_MS;
  // The hour in progress is not a load hour. Its shard-count changes still count, so a
  // rise and a fall before the hour closes is not invisible.
  const shardHours = input.openHour ? [...hours, input.openHour] : hours;
  const lastIncreaseAt = latestSince(
    changesFrom,
    lastChangeOf(shardHours, shards, input.end, 'rose'),
    input.lastIncreaseAt,
  );
  const lastDecreaseAt = latestSince(
    changesFrom,
    lastChangeOf(shardHours, shards, input.end, 'fell'),
    input.lastDecreaseAt,
  );
  const target = settings.targetPercent / 100;
  const after = (value: number | undefined) =>
    value === undefined || shards <= 1 ? null : (value * shards) / (shards - 1);
  const projection =
    shards > 1
      ? {
          cpuAvgAfter: after(cpu.busiestHour?.avg),
          memoryAvgAfter: after(memory.busiestHour?.avg),
          cpuMaxAfter: after(cpu.peakMax ?? undefined),
          memoryMaxAfter: after(memory.peakMax ?? undefined),
        }
      : null;
  // The load after the change must not meet the cluster's own scale-out line, or scale
  // out would undo the removal: the average line, or the busiest-primary line with the
  // average at its floor.
  const meetsScaleOut = (
    avg: number | null,
    max: number | null,
    avgLine: number,
    maxLine: number,
    floor: number,
  ) =>
    avg !== null &&
    (avg >= avgLine / 100 || (max !== null && max >= maxLine / 100 && avg >= floor / 100));
  const memoryFit = memoryFitOf(evaluation);
  // Like in-memory storage, a retention window under 14 days never keeps enough history.
  const tooShort = input.memoryStorage || input.retentionDays !== null;
  const historyReady = !tooShort && historyCovered(days);
  const evictionPolicy = primaries.some((primary) => primary.maxmemoryPolicy !== 'noeviction');
  const noMaxmemory = primaries.some((primary) => primary.maxmemory <= 0);
  const usageUnreadable = primaries.some((primary) => primary.usedMemory === null);

  const blockers: ScaleInBlocker[] = [];
  if (input.memoryStorage) blockers.push('memory_storage');
  else if (input.retentionDays !== null) blockers.push('short_retention');
  if (primaries.length === 0) blockers.push('no_reading');
  else if (!tooShort && !historyReady) blockers.push('history');
  const cpuUnreadable = primaries.some(
    (primary) => primary.latestCpuMeasured === false || primary.cpuSource === 'none' || primary.cpuBusy === null,
  );
  if (primaries.length > 0 && (cpuUnreadable || !evaluation.cpu.ran || (historyReady && !cpuCovered))) {
    blockers.push('cpu_unreadable');
  }
  if (evictionPolicy) blockers.push('eviction_policy');
  if (noMaxmemory) blockers.push('no_maxmemory');
  if (
    usageUnreadable ||
    (historyReady && !evictionPolicy && !noMaxmemory && !memoryCovered)
  ) {
    blockers.push('memory_unreadable');
  }
  if (shards > 0 && shards - 1 < input.floor) blockers.push('floor');
  if (lastIncreaseAt !== null) blockers.push('recent_scale_out');
  if (lastDecreaseAt !== null) blockers.push('recent_scale_in');
  if (input.reopensAt !== null) blockers.push('recently_cleared');
  if (evaluation.state === 'recommended' || input.scaleOutActive) blockers.push('scale_out');
  // Read whenever there is data, so an open recommendation clears on a rise even while
  // the history is not ready; the history blocker keeps a new one from opening.
  if (overLines(cpu) || overLines(memory)) blockers.push('load');
  if (
    projection &&
    ((projection.cpuAvgAfter !== null && projection.cpuAvgAfter >= target) ||
      (projection.memoryAvgAfter !== null && projection.memoryAvgAfter >= target) ||
      meetsScaleOut(
        projection.cpuAvgAfter,
        projection.cpuMaxAfter,
        settings.cpuAvgPercent,
        settings.cpuMaxPercent,
        settings.cpuMaxAvgFloorPercent,
      ) ||
      meetsScaleOut(
        projection.memoryAvgAfter,
        projection.memoryMaxAfter,
        settings.memoryAvgPercent,
        settings.memoryMaxPercent,
        settings.memoryMaxAvgFloorPercent,
      ))
  ) {
    blockers.push('projection');
  }
  if (memoryFit && !memoryFit.fits) blockers.push('memory_fit');

  return {
    recommended: blockers.length === 0,
    blockers,
    targetShards: shards > 1 ? shards - 1 : null,
    floor: input.floor,
    coverage,
    readyInMs:
      tooShort || historyReady ? null : readyInOf(minutesAt, input.end, evaluation.evaluatedAt),
    shortDays: days.filter((each) => each < NEEDED_DAY_MINUTES).length,
    retentionDays: input.memoryStorage ? null : input.retentionDays,
    cpu,
    memory,
    projection,
    memoryFit,
    lastIncreaseAt,
    lastDecreaseAt,
    reopensAt: input.reopensAt,
  };
}

/** The evaluation with its scale-in read, when the setting is on. */
export function withScaleIn(
  evaluation: ScaleEvaluation,
  input: ScaleInInput | null,
  settings: ScaleRecommendationSettings,
): ScaleEvaluation {
  if (!input || evaluation.state === 'not_supported') return { ...evaluation, scaleIn: null };
  return { ...evaluation, scaleIn: evaluateScaleIn(input, evaluation, settings) };
}
