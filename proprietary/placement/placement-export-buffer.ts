import type { PlacementBlocker, PlacementStep, PlacementStepJob } from '@betterdb/shared';
import { median } from '../latency-regression/regression-detector';
import { parseSlaveOutputBufferLimit } from '../anomaly-detection/cob-pressure-detector';

const MIB = 1024 ** 2;

/** Snapshot rate assumed until a snapshot on this cluster has been timed (bytes of slot data per second). */
export const PLACEMENT_EXPORT_RATE_ASSUMED = 32 * MIB;
/** A forecast breaches at this share of a limit: slot write rates are averages and writes burst. */
export const PLACEMENT_EXPORT_HEADROOM = 0.8;
/** Timed snapshots the rate is the median of, newest first. */
export const PLACEMENT_EXPORT_RATE_STEPS = 5;
/** Snapshots shorter than this are not timed: the 5 s follow cannot time them closely. */
export const PLACEMENT_EXPORT_MIN_SNAPSHOT_MS = 10_000;
/** How long a step that failed on its export buffer holds moves off the same source. */
export const PLACEMENT_EXPORT_OVERRUN_HOLD_MS = 24 * 60 * 60_000;
/** Peak share of the hard limit at which a lost link with no counter evidence counts as an overrun. */
export const PLACEMENT_EXPORT_LIKELY_SHARE = 0.5;
/** A counter rise names an overrun only when the export buffer was also seen this close to a limit: the counter counts every client class. */
export const PLACEMENT_EXPORT_COUNTER_SHARE = 0.25;
/** Job phases before the snapshot starts (Valkey `slotMigrationJobStateToString`). */
export const BEFORE_SNAPSHOT = new Set([
  'connecting',
  'sending-auth-command',
  'reading-auth-response',
  'sending-establish-command',
  'reading-establish-response',
  'waiting-to-snapshot',
]);

const sizeText = (bytes: number) =>
  bytes >= MIB ? `${Math.round(bytes / MIB)} MiB` : `${Math.round(bytes)} bytes`;

const durationText = (seconds: number) =>
  seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds)} seconds`;

const agoText = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes >= 120 ? `${Math.round(minutes / 60)} hours ago` : `${minutes} minutes ago`;
};

export interface ExportBufferLimit {
  hardBytes: number;
  softBytes: number;
  softSeconds: number;
}

/** The limit the server applies: a non-zero hard limit below repl-backlog-size is raised to it, as the server does; the soft limit is used as set. */
export function effectiveExportLimit(
  raw: ExportBufferLimit,
  replBacklogBytes: number | null,
): ExportBufferLimit {
  const floor = replBacklogBytes ?? 0;
  return {
    hardBytes: raw.hardBytes > 0 && raw.hardBytes < floor ? floor : raw.hardBytes,
    softBytes: raw.softBytes,
    softSeconds: raw.softSeconds,
  };
}

export function exportLimitFrom(
  configValue: string | null,
  replBacklogBytes: number | null,
): ExportBufferLimit | null {
  const raw = parseSlaveOutputBufferLimit(configValue);
  return raw ? effectiveExportLimit(raw, replBacklogBytes) : null;
}

export interface ExportRate {
  bytesPerSecond: number;
  measured: boolean;
  steps: number;
}

type TimedStep = Pick<PlacementStep, 'bytesEstimated' | 'startedAt' | 'endedAt' | 'job'>;

/**
 * Median rate of the newest timed snapshots. Each is timed from the first follow that saw
 * `snapshotting` to the first that saw it end; ±5 s, which the 10 s minimum keeps small.
 */
export function exportRateOf(steps: readonly TimedStep[]): ExportRate {
  const rates = steps
    .flatMap((step) => {
      if (step.job?.snapshotUntimed) return [];
      const ms = step.job?.snapshotMs;
      return typeof ms === 'number' &&
        ms >= PLACEMENT_EXPORT_MIN_SNAPSHOT_MS &&
        step.bytesEstimated > 0
        ? [{ at: step.endedAt ?? step.startedAt ?? 0, rate: (step.bytesEstimated * 1000) / ms }]
        : [];
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, PLACEMENT_EXPORT_RATE_STEPS)
    .map((each) => each.rate);
  return rates.length === 0
    ? { bytesPerSecond: PLACEMENT_EXPORT_RATE_ASSUMED, measured: false, steps: 0 }
    : { bytesPerSecond: median(rates), measured: true, steps: rates.length };
}

export type ExportBreach = 'none' | 'soft' | 'hard';

export interface ExportForecast {
  stepBytes: number;
  writeBytesPerSecond: number;
  snapshotSeconds: number;
  peakBytes: number;
  secondsOverSoft: number;
  breach: ExportBreach;
  /** The writes arrive at least as fast as the snapshot copies, so the buffer never drains. */
  neverDrains: boolean;
  /** Smallest hard and soft limit, rounded up to a MiB, that this forecast stays under with headroom. */
  neededBytes: number;
}

export function forecastExportBuffer(input: {
  stepBytes: number;
  writeBytesPerSecond: number;
  limit: ExportBufferLimit;
  rate: ExportRate;
}): ExportForecast {
  const { stepBytes, writeBytesPerSecond: write, limit, rate } = input;
  const snapshotSeconds = stepBytes / rate.bytesPerSecond;
  const peakBytes = write * snapshotSeconds;
  const drain = rate.bytesPerSecond - write;
  const neverDrains = write > 0 && drain <= 0;
  let secondsOverSoft = 0;
  if (limit.softBytes > 0 && write > 0 && peakBytes >= limit.softBytes) {
    const crossesAt = limit.softBytes / write;
    secondsOverSoft = neverDrains
      ? Infinity
      : snapshotSeconds - crossesAt + (peakBytes - limit.softBytes) / drain;
  }
  const hard =
    limit.hardBytes > 0 &&
    (neverDrains || peakBytes >= PLACEMENT_EXPORT_HEADROOM * limit.hardBytes);
  const soft =
    limit.softBytes > 0 && secondsOverSoft > PLACEMENT_EXPORT_HEADROOM * limit.softSeconds;
  return {
    stepBytes,
    writeBytesPerSecond: write,
    snapshotSeconds,
    peakBytes,
    secondsOverSoft,
    breach: hard ? 'hard' : soft ? 'soft' : 'none',
    neverDrains,
    neededBytes: (Math.floor(peakBytes / PLACEMENT_EXPORT_HEADROOM / MIB) + 1) * MIB,
  };
}

export interface PlacementExportMove {
  targetShardId: string;
  slots: number;
  /** null when the plan has several moves and none of them has its own estimate. */
  bytes: number | null;
  /** Sum of networkBytesInPerSecond of the moved slots; null unless all of them are freshly measured. */
  writeBytesPerSecond: number | null;
}

export interface PlacementExportOverrun {
  at: number;
  hardBytes: number | null;
  softBytes?: number | null;
  softSeconds?: number | null;
  peakBytes: number | null;
}

/**
 * Whether the limits were raised since the failure. The stored peak is a 5 s sample the real buffer
 * may have passed, so it can keep a hold but never lift one on unchanged limits.
 */
export function overrunLifted(
  overrun: PlacementExportOverrun,
  limit: ExportBufferLimit | null,
): boolean {
  if (limit === null) return false;
  if (limit.hardBytes === 0 && limit.softBytes === 0) return true;
  // Limits that could not be read at the failure cannot be seen to have been raised.
  if (overrun.hardBytes === null && (overrun.softBytes ?? null) === null) return false;
  // Every limit that was active at the failure must now be disabled or higher.
  const raised = (now: number, then: number | null | undefined) =>
    then === null || then === undefined || then === 0 || now === 0 || now > then;
  const softSecondsOnly =
    overrun.softSeconds != null &&
    limit.softSeconds > overrun.softSeconds &&
    limit.softBytes >= (overrun.softBytes ?? 0);
  const changed =
    raised(limit.hardBytes, overrun.hardBytes) &&
    (raised(limit.softBytes, overrun.softBytes) || softSecondsOnly) &&
    (limit.hardBytes !== overrun.hardBytes ||
      limit.softBytes !== overrun.softBytes ||
      limit.softSeconds !== overrun.softSeconds);
  if (!changed) return false;
  if (overrun.peakBytes === null) return true;
  const clears = (bytes: number) =>
    bytes === 0 || bytes > overrun.peakBytes! / PLACEMENT_EXPORT_HEADROOM;
  return clears(limit.hardBytes) && clears(limit.softBytes);
}

export interface PlacementExportFacts {
  sourceAddr: string;
  /** Shard id of the source, set as the node on every row. */
  sourceShardId?: string;
  /** null when CONFIG GET or INFO replication could not be read. */
  limit: ExportBufferLimit | null;
  rate: ExportRate;
  moves: PlacementExportMove[];
  overrun: PlacementExportOverrun | null;
}

export function exportBufferBlockers(
  facts: PlacementExportFacts,
  now: number,
): { blockers: PlacementBlocker[]; warnings: PlacementBlocker[] } {
  const blockers: PlacementBlocker[] = [];
  const warnings: PlacementBlocker[] = [];
  const { sourceAddr, limit, rate, overrun } = facts;
  const row = (kind: PlacementBlocker['kind'], detail: string): PlacementBlocker => ({
    kind,
    scope: 'source',
    ...(facts.sourceShardId ? { nodeId: facts.sourceShardId } : {}),
    detail,
  });

  if (
    overrun &&
    now - overrun.at < PLACEMENT_EXPORT_OVERRUN_HOLD_MS &&
    !overrunLifted(overrun, limit)
  ) {
    const limitText = overrun.hardBytes === null ? '' : ` (${sizeText(overrun.hardBytes)})`;
    blockers.push(
      row(
        'export_buffer',
        `A step off ${sourceAddr} failed ${agoText(now - overrun.at)} when its slot export buffer passed client-output-buffer-limit replica${limitText}. Moves off ${sourceAddr} wait until the replica class limits are raised above the ones it failed on and above the buffer it was seen to reach, or both are 0, or until ${new Date(overrun.at + PLACEMENT_EXPORT_OVERRUN_HOLD_MS).toISOString()}.`,
      ),
    );
  }

  if (limit === null) {
    warnings.push(
      row(
        'export_buffer_estimate',
        `Could not read client-output-buffer-limit on ${sourceAddr}, so the slot export buffer was not checked.`,
      ),
    );
    return { blockers, warnings };
  }

  for (const move of facts.moves) {
    if (move.bytes === null) {
      const detail = `The size of the move to ${move.targetShardId} is not known yet, so the slot export buffer was not checked for it.`;
      // Two moves to one target read the same, so say it once.
      if (!warnings.some((each) => each.detail === detail)) {
        warnings.push(row('export_buffer_estimate', detail));
      }
      continue;
    }
    if (move.writeBytesPerSecond === null) {
      warnings.push(
        row(
          'export_buffer_estimate',
          `No fresh write traffic is measured for every slot moving to ${move.targetShardId}, so the slot export buffer was not checked.`,
        ),
      );
      continue;
    }
    const forecast = forecastExportBuffer({
      stepBytes: move.bytes,
      writeBytesPerSecond: move.writeBytesPerSecond,
      limit,
      rate,
    });
    if (forecast.breach === 'none') continue;
    const rateNote = rate.measured
      ? ' (measured on this cluster)'
      : ` (at an assumed ${sizeText(PLACEMENT_EXPORT_RATE_ASSUMED)}/s: no snapshot on this cluster has been timed yet)`;
    const [limitName, limitBytes] =
      forecast.breach === 'hard'
        ? ['hard limit', limit.hardBytes]
        : [`soft limit for ${limit.softSeconds} s`, limit.softBytes];
    const never = forecast.neverDrains;
    const reach = never
      ? 'the snapshot rate cannot keep up with the writes, so the buffer would keep growing'
      : `it would reach about ${sizeText(forecast.peakBytes)}`;
    const advice = never
      ? `Those slots take writes faster than this cluster's snapshot rate (${sizeText(rate.bytesPerSecond)}/s), so no limit or smaller step would let the move finish: it can run once the writes to these slots drop below that rate.`
      : `Raise the replica class limit (hard and soft) to at least ${sizeText(forecast.neededBytes)}, or move fewer slots.`;
    const detail = `Moving ${move.slots} slots off ${sourceAddr} copies about ${sizeText(move.bytes)} in a snapshot of about ${durationText(forecast.snapshotSeconds)}${rateNote}, while those slots take ${sizeText(forecast.writeBytesPerSecond)}/s of writes. Valkey holds those writes in the slot export buffer until the snapshot ends, so ${reach}, past the ${limitName} of client-output-buffer-limit replica (${sizeText(limitBytes)}), and Valkey would close the link and fail the move. ${advice}`;
    (rate.measured ? blockers : warnings).push(
      row(rate.measured ? 'export_buffer' : 'export_buffer_estimate', detail),
    );
  }
  return { blockers, warnings };
}

/** Carries the export fields forward across a follow that rebuilt `job`. */
export function exportFieldsOf(
  job: PlacementStepJob | null | undefined,
): Partial<PlacementStepJob> {
  if (!job) return {};
  const {
    exportPeakBytes,
    exportDisconnectsBefore,
    snapshotStartedAt,
    snapshotEndedAt,
    snapshotMs,
    snapshotUntimed,
    exportOverrun,
    exportChecked,
  } = job;
  return Object.fromEntries(
    Object.entries({
      exportPeakBytes,
      exportDisconnectsBefore,
      snapshotStartedAt,
      snapshotEndedAt,
      snapshotMs,
      snapshotUntimed,
      exportOverrun,
      exportChecked,
    }).filter(([, value]) => value !== undefined),
  ) as Partial<PlacementStepJob>;
}

/** Stamps when a follow first sees the snapshot, and its length the first time it sees the job leave it. */
export function timedSnapshot(
  before: Pick<PlacementStep, 'job'>,
  after: Pick<PlacementStep, 'state' | 'job'>,
  now: number,
): Partial<Pick<PlacementStepJob, 'snapshotStartedAt' | 'snapshotEndedAt' | 'snapshotMs'>> {
  if (before.job?.snapshotUntimed || before.job?.snapshotEndedAt !== undefined) return {};
  const phase = after.job?.phase;
  const started = before.job?.snapshotStartedAt;
  if (started === undefined) {
    // First sight of the snapshot starts the clock. A job first seen past it is never timed.
    return phase === 'snapshotting' ? { snapshotStartedAt: now } : {};
  }
  const left =
    after.state === 'done' ||
    (phase !== undefined && phase !== 'snapshotting' && !BEFORE_SNAPSHOT.has(phase));
  return left ? { snapshotEndedAt: now, snapshotMs: now - started } : {};
}

export function classifyExportFailure(input: {
  disconnectsBefore: number | undefined;
  disconnectsAfter: number | null;
  peakBytes: number | undefined;
  limit: ExportBufferLimit | null;
}): PlacementStepJob['exportOverrun'] | null {
  const hardBytes = input.limit?.hardBytes ?? null;
  const peakBytes = input.peakBytes ?? null;
  const limits = {
    hardBytes,
    softBytes: input.limit?.softBytes ?? null,
    softSeconds: input.limit?.softSeconds ?? null,
  };
  const counterRead = input.disconnectsBefore !== undefined && input.disconnectsAfter !== null;
  if (counterRead) {
    // A counter that was read and did not move means the link was not closed for its buffer.
    if (input.disconnectsAfter! <= input.disconnectsBefore!) return null;
    // It counts every client class, so also require the export buffer near a limit. A peak or a
    // limit that was never read cannot refute it.
    const nearHard = !!hardBytes && (peakBytes ?? 0) >= PLACEMENT_EXPORT_COUNTER_SHARE * hardBytes;
    const overSoft = !!limits.softBytes && (peakBytes ?? 0) >= limits.softBytes;
    return peakBytes === null || input.limit === null || nearHard || overSoft
      ? { evidence: 'counter', ...limits, peakBytes }
      : null;
  }
  if (hardBytes && peakBytes !== null && peakBytes >= PLACEMENT_EXPORT_LIKELY_SHARE * hardBytes) {
    return { evidence: 'peak', ...limits, peakBytes };
  }
  return null;
}

export function overrunSentence(
  addr: string,
  overrun: NonNullable<PlacementStepJob['exportOverrun']>,
): string {
  const advice = ' Raise the replica class limit (hard and soft) before moving these slots again.';
  if (overrun.evidence === 'counter') {
    const hard = overrun.hardBytes ? ` (${sizeText(overrun.hardBytes)})` : '';
    const tie =
      overrun.peakBytes === null
        ? ' (it counts every client class; the export buffer could not be read to confirm)'
        : `, and the slot export buffer had reached ${sizeText(overrun.peakBytes)} (the counter counts every client class, so the buffer is what ties it to this move)`;
    return `The slot export buffer on ${addr} passed client-output-buffer-limit replica${hard}: client_output_buffer_limit_disconnections rose on ${addr} while the step ran${tie}.${advice}`;
  }
  return `The slot export buffer on ${addr} reached ${sizeText(overrun.peakBytes ?? 0)} of the ${sizeText(overrun.hardBytes ?? 0)} client-output-buffer-limit replica limit before the link closed, so it most likely passed it.${advice}`;
}
