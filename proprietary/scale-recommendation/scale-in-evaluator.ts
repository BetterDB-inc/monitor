import {
  SCALE_IN_AVG_PERCENT,
  SCALE_IN_HISTORY_DAYS,
  SCALE_IN_HISTORY_MS,
  SCALE_IN_MAX_PERCENT,
  SCALE_IN_MEMORY_HEADROOM,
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

export interface ScaleInInput {
  // Complete hours of the series, ascending. Hours before the 14 days are ignored.
  hours: readonly ScaleLoadHour[];
  // The end of the last complete hour; the 14 days end here.
  end: number;
  // The smallest shard count scale in may leave.
  floor: number;
  // In-memory storage keeps 7 days of samples, fewer than the 14 scale in needs.
  memoryStorage: boolean;
  // When a scale-out recommendation was last acted on, if it was.
  lastIncreaseAt: number | null;
  // A scale-out recommendation is open, snoozed or being measured.
  scaleOutActive: boolean;
}

/**
 * Sums complete minutes into hours: the mean of the cluster average and of the busiest
 * primary, for CPU and for memory, with the same complete-minute and CPU-source rules
 * as the scale-out window.
 */
export function scaleLoadHoursOf(samples: readonly ClusterNodeLoadSample[]): ScaleLoadHour[] {
  const hours = new Map<
    number,
    ScaleLoadHour & { cpuAvgs: number[]; cpuMaxes: number[]; memAvgs: number[]; memMaxes: number[] }
  >();
  for (const tick of completeTicks(samples, -Infinity, Infinity)) {
    const from = Math.floor(tick.timestamp / HOUR_MS) * HOUR_MS;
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
      cpuAvgs: [],
      cpuMaxes: [],
      memAvgs: [],
      memMaxes: [],
    };
    hour.minutes++;
    if (tick.primaryCount > hour.shardsLast) hour.shardsRose = true;
    hour.shardsLast = tick.primaryCount;
    const cpu = cpuValuesOf()(tick);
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

// The busiest hour of every day is at most the line when the busiest hour of the 14 days
// is, so the rule reads the highest hourly values.
const underLines = (measure: ScaleInMeasure): boolean =>
  measure.busiestHour !== null &&
  measure.peakMax !== null &&
  measure.busiestHour.avg <= SCALE_IN_AVG_PERCENT / 100 &&
  measure.peakMax <= SCALE_IN_MAX_PERCENT / 100;

// The time of the last growth of the shard count, within the hours or since the last one.
function lastIncreaseOf(hours: readonly ScaleLoadHour[], shardsNow: number, end: number) {
  let last: number | null = null;
  for (let i = 0; i < hours.length; i++) {
    const previous = hours[i - 1];
    if (hours[i].shardsRose || (previous && hours[i].shardsFirst > previous.shardsLast)) {
      last = hours[i].from;
    }
  }
  const latest = hours[hours.length - 1];
  if (latest && shardsNow > latest.shardsLast) last = end;
  return last;
}

function memoryFitOf(evaluation: ScaleEvaluation): ScaleInMemoryFit | null {
  const primaries = evaluation.primaries;
  if (primaries.length < 2 || primaries.some((primary) => primary.maxmemory <= 0)) return null;
  const removed = primaries.reduce((most, primary) =>
    primary.usedMemory > most.usedMemory ? primary : most,
  );
  const freeOnRest = primaries
    .filter((primary) => primary.nodeId !== removed.nodeId)
    .reduce((sum, primary) => sum + Math.max(0, primary.maxmemory - primary.usedMemory), 0);
  const needed = SCALE_IN_MEMORY_HEADROOM * removed.usedMemory;
  return {
    nodeId: removed.nodeId,
    address: removed.address,
    usedMemory: removed.usedMemory,
    freeOnRest,
    needed,
    fits: freeOnRest >= needed,
  };
}

/**
 * Whether the cluster can run with one shard fewer. Every rule of the spec is read and
 * each one that does not hold is listed; a recommendation needs none.
 */
export function evaluateScaleIn(
  input: ScaleInInput,
  evaluation: ScaleEvaluation,
  settings: ScaleRecommendationSettings,
): ScaleInRead {
  const from = input.end - SCALE_IN_HISTORY_MS;
  const hours = input.hours.filter((hour) => hour.from >= from && hour.from < input.end);
  const shards = evaluation.currentShards;
  const minutes = hours.reduce((sum, hour) => sum + hour.minutes, 0);
  const coverage = Math.min(1, minutes / HISTORY_MINUTES);
  const neededMinutes = Math.ceil(SCALE_MIN_COVERAGE * HISTORY_MINUTES);
  let daysWithoutData = 0;
  for (let day = 0; day < SCALE_IN_HISTORY_DAYS; day++) {
    const dayFrom = from + day * DAY_MS;
    if (!hours.some((hour) => hour.from >= dayFrom && hour.from < dayFrom + DAY_MS)) {
      daysWithoutData++;
    }
  }
  const cpu = measureOf(hours, (hour) => ({
    minutes: hour.cpuMinutes,
    avg: hour.cpuAvg,
    max: hour.cpuMax,
  }));
  const memory = measureOf(hours, (hour) => ({
    minutes: hour.memoryMinutes,
    avg: hour.memoryAvg,
    max: hour.memoryMax,
  }));
  const lastIncreaseAt = [lastIncreaseOf(hours, shards, input.end), input.lastIncreaseAt]
    .filter((at): at is number => at !== null && at >= from)
    .reduce<number | null>((latest, at) => (latest === null || at > latest ? at : latest), null);
  const target = settings.targetPercent / 100;
  const after = (value: number | undefined) =>
    value === undefined || shards <= 1 ? null : (value * shards) / (shards - 1);
  const projection =
    shards > 1
      ? { cpuAvgAfter: after(cpu.busiestHour?.avg), memoryAvgAfter: after(memory.busiestHour?.avg) }
      : null;
  const memoryFit = memoryFitOf(evaluation);
  const historyReady = !input.memoryStorage && coverage >= SCALE_MIN_COVERAGE;

  const blockers: ScaleInBlocker[] = [];
  if (input.memoryStorage) blockers.push('memory_storage');
  else if (!historyReady || daysWithoutData > 0 || evaluation.primaries.length === 0) {
    blockers.push('history');
  }
  const primaries = evaluation.primaries;
  if (
    primaries.length > 0 &&
    (!evaluation.cpu.ran || (historyReady && cpu.coveredMinutes < neededMinutes))
  ) {
    blockers.push('cpu_unreadable');
  }
  if (primaries.some((primary) => primary.maxmemoryPolicy !== 'noeviction')) {
    blockers.push('eviction_policy');
  }
  if (primaries.some((primary) => primary.maxmemory <= 0)) blockers.push('no_maxmemory');
  if (shards > 0 && shards - 1 < input.floor) blockers.push('floor');
  if (lastIncreaseAt !== null) blockers.push('recent_scale_out');
  if (evaluation.state === 'recommended' || input.scaleOutActive) blockers.push('scale_out');
  if (historyReady && !(underLines(cpu) && underLines(memory))) blockers.push('load');
  if (
    projection &&
    ((projection.cpuAvgAfter !== null && projection.cpuAvgAfter >= target) ||
      (projection.memoryAvgAfter !== null && projection.memoryAvgAfter >= target))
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
      input.memoryStorage || coverage >= SCALE_MIN_COVERAGE
        ? null
        : (neededMinutes - minutes) * MINUTE_MS,
    daysWithoutData,
    cpu,
    memory,
    projection,
    memoryFit,
    lastIncreaseAt,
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
