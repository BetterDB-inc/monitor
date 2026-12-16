import type { PlacementBlocker, PlacementStep, PlacementStepJob } from '@betterdb/shared';
import { median } from '../latency-regression/regression-detector';
import { parseSlaveOutputBufferLimit } from '../anomaly-detection/cob-pressure-detector';
import { SHARD_LOAD_SMOOTHING_MS } from '@app/cluster/shard-load';

const MIB = 1024 ** 2;

/** Snapshot rate assumed until a snapshot on this cluster has been timed (bytes of slot data per second). */
export const PLACEMENT_EXPORT_RATE_ASSUMED = 32 * MIB;
/** A forecast breaches at this share of a limit: slot write rates are averages and writes burst. */
export const PLACEMENT_EXPORT_HEADROOM = 0.8;
/** Timed snapshots the rate is the median of, newest first. */
export const PLACEMENT_EXPORT_RATE_STEPS = 5;
/** Snapshots shorter than this are not used for the rate: the 5 s follow cannot time them closely. */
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
 * Median rate of the newest timed snapshots. Each runs from the last read before the snapshot to the
 * first read after it, so the 5 s tick can only make the rate low, which makes the gate cautious.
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

export interface WriteStream {
  /** First read of this unbroken series. */
  since: number;
  at: number;
  offset: number;
  /** Smoothed sum, short of the rate by the weight the series does not cover yet. */
  smoothed: number;
}

/**
 * Adds a read of master_repl_offset, smoothed with the time constant of the slot rates it is
 * compared with. A gap longer than that constant, or an offset that went back, starts over.
 */
export function observeWriteStream(
  prior: WriteStream | null,
  offset: number,
  at: number,
): WriteStream {
  if (!prior || at - prior.at > SHARD_LOAD_SMOOTHING_MS || offset < prior.offset) {
    return { since: at, at, offset, smoothed: 0 };
  }
  if (at <= prior.at) return prior;
  const rate = ((offset - prior.offset) * 1000) / (at - prior.at);
  const weight = 1 - Math.exp(-(at - prior.at) / SHARD_LOAD_SMOOTHING_MS);
  return { ...prior, at, offset, smoothed: prior.smoothed + weight * (rate - prior.smoothed) };
}

/** Bytes per second of the stream; null until the series covers the slot rates' time constant. */
export function writeStreamRate(stream: WriteStream | null): number | null {
  if (!stream || stream.at - stream.since < SHARD_LOAD_SMOOTHING_MS) return null;
  return stream.smoothed / (1 - Math.exp(-(stream.at - stream.since) / SHARD_LOAD_SMOOTHING_MS));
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
  // Writes faster than the snapshot rate pass any soft limit in the end, whatever this peak.
  const outgrows = write > rate.bytesPerSecond;
  if (limit.softBytes > 0 && write > 0 && (outgrows || peakBytes >= limit.softBytes)) {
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
 * Whether the limits changed since the failure so that each one clears the buffer the step was seen
 * to reach. Unchanged limits never lift a hold: the sampled peak may be under the real one.
 */
export function overrunLifted(
  overrun: PlacementExportOverrun,
  limit: ExportBufferLimit | null,
): boolean {
  if (limit === null) return false;
  if (limit.hardBytes === 0 && limit.softBytes === 0) return true;
  // Failed limits unknown: nothing to compare a change against.
  if (overrun.hardBytes == null && overrun.softBytes == null) return false;
  const softSecondsBefore = overrun.softSeconds ?? limit.softSeconds;
  const changed =
    limit.hardBytes !== (overrun.hardBytes ?? limit.hardBytes) ||
    limit.softBytes !== (overrun.softBytes ?? limit.softBytes) ||
    limit.softSeconds !== softSecondsBefore;
  if (!changed) return false;
  const raised = (now: number, then: number | null | undefined) =>
    then == null || now === 0 || (then !== 0 && now > then);
  const lowered = (now: number, then: number | null | undefined) =>
    !raised(now, then) && now !== then;
  if (lowered(limit.hardBytes, overrun.hardBytes) || lowered(limit.softBytes, overrun.softBytes)) {
    return false;
  }
  if (limit.softBytes > 0 && limit.softSeconds < softSecondsBefore) return false;
  const peak = overrun.peakBytes;
  if (peak === null) {
    // No evidence to clear: every limit must be raised or disabled.
    return raised(limit.hardBytes, overrun.hardBytes) && raised(limit.softBytes, overrun.softBytes);
  }
  const clears = (bytes: number) => bytes === 0 || bytes > peak / PLACEMENT_EXPORT_HEADROOM;
  return clears(limit.hardBytes) && clears(limit.softBytes);
}

export interface PlacementExportFacts {
  sourceAddr: string;
  /** Shard id of the source, set as the node on every row. */
  sourceShardId?: string;
  /** null when CONFIG GET or INFO replication could not be read. */
  limit: ExportBufferLimit | null;
  rate: ExportRate;
  /** Shard-wide write stream of the source, smoothed as the slot rates are; null until measured. */
  sourceWriteBytesPerSecond: number | null;
  /**
   * The source's replication backlog is inactive, so its master_repl_offset does not move and the
   * write stream can never be measured: waiting will not clear the forecast.
   */
  sourceWriteStreamUnavailable?: boolean;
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
        `A step off ${sourceAddr} failed ${agoText(now - overrun.at)} when its slot export buffer passed client-output-buffer-limit replica${limitText}. Moves off ${sourceAddr} wait until the replica class limits are changed so that each one clears the buffer the step was seen to reach, with 20% headroom, or both are 0, or until ${new Date(overrun.at + PLACEMENT_EXPORT_OVERRUN_HOLD_MS).toISOString()}.`,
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
    // Both bound the moving slots' writes from above: their inbound bytes include reads, and the
    // replication stream covers every slot of the shard.
    const stream = facts.sourceWriteBytesPerSecond;
    const forecast = forecastExportBuffer({
      stepBytes: move.bytes,
      writeBytesPerSecond:
        stream === null ? move.writeBytesPerSecond : Math.min(move.writeBytesPerSecond, stream),
      limit,
      rate,
    });
    if (forecast.breach === 'none') continue;
    // Ingress alone may be all reads, so it never holds a step.
    const measured = rate.measured && stream !== null;
    const unavailable = stream === null && facts.sourceWriteStreamUnavailable === true;
    const streamNote = !(rate.measured && stream === null)
      ? ''
      : unavailable
        ? ` The write stream of ${sourceAddr} cannot be measured: its replication backlog is inactive (repl_backlog_active:0), so master_repl_offset does not move. The slots' inbound bytes, which include reads, stand in for their writes.`
        : ` The write stream of ${sourceAddr} is not measured yet, so the slots' inbound bytes, which include reads, stand in for their writes.`;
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
    const detail = `Moving ${move.slots} slots off ${sourceAddr} copies about ${sizeText(move.bytes)} in a snapshot of about ${durationText(forecast.snapshotSeconds)}${rateNote}, while those slots take ${sizeText(forecast.writeBytesPerSecond)}/s of writes. Valkey holds those writes in the slot export buffer until the snapshot ends, so ${reach}, past the ${limitName} of client-output-buffer-limit replica (${sizeText(limitBytes)}), and Valkey would close the link and fail the move. ${advice}${streamNote}`;
    if (measured) blockers.push(row('export_buffer', detail));
    // The snapshot rate is measured and only the write stream is missing: Auto waits for it (the
    // gate holds this kind for Auto only), so a step that would fail is not launched before the
    // stream has 30 s of reads. Approve and run keep it as a warning.
    else if (rate.measured && unavailable) {
      // Waiting cannot measure a stream the source does not keep, so Auto stays held; an admin
      // who knows the slots' traffic is mostly reads can approve the move.
      warnings.push(
        row(
          'export_buffer_unmeasured',
          `${detail} Waiting will not change this while the backlog is inactive, so Auto does not run this move: approve it in Approve mode if those slots' inbound bytes are mostly reads.`,
        ),
      );
    } else if (rate.measured) {
      warnings.push(
        row(
          'export_buffer_warming',
          `${detail} Auto waits until the write stream has been read for 30 s.`,
        ),
      );
    } else warnings.push(row('export_buffer_estimate', detail));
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
    snapshotStartAfter,
    snapshotStartedAt,
    snapshotEndedAt,
    snapshotMs,
    snapshotUntimed,
    exportDisconnectsAfter,
    exportFailureSeenAt,
    exportOverrun,
    exportChecked,
  } = job;
  return Object.fromEntries(
    Object.entries({
      exportPeakBytes,
      exportDisconnectsBefore,
      snapshotStartAfter,
      snapshotStartedAt,
      snapshotEndedAt,
      snapshotMs,
      snapshotUntimed,
      exportDisconnectsAfter,
      exportFailureSeenAt,
      exportOverrun,
      exportChecked,
    }).filter(([, value]) => value !== undefined),
  ) as Partial<PlacementStepJob>;
}

/** Export fields set on `latest` survive a write built from an older copy, and the peak never drops. */
export function mergeExportFields(
  latest: PlacementStepJob | null | undefined,
  next: PlacementStepJob,
): PlacementStepJob {
  const merged = { ...next, ...exportFieldsOf(latest), ...exportFieldsOf(next) };
  const peaks = [latest?.exportPeakBytes, next.exportPeakBytes].filter(
    (bytes) => bytes !== undefined,
  );
  return peaks.length > 0 ? { ...merged, exportPeakBytes: Math.max(...peaks) } : merged;
}

/**
 * Times a snapshot on the source's export phases, from the start of the last read before it started
 * to when the first read after it ended was handled, so the result is never shorter than the
 * snapshot. A start or an end that was not seen leaves the step untimed. `readFrom` is when the
 * read of `exportPhase` was started: the phase can be that old by `now`.
 */
export function timedSnapshot(
  before: Pick<PlacementStep, 'job'>,
  exportPhase: string | undefined,
  stepState: PlacementStep['state'],
  now: number,
  readFrom: number,
): Partial<PlacementStepJob> {
  if (before.job?.snapshotUntimed || before.job?.snapshotEndedAt !== undefined) return {};
  const started = before.job?.snapshotStartedAt;
  const past =
    exportPhase !== undefined &&
    exportPhase !== 'snapshotting' &&
    !BEFORE_SNAPSHOT.has(exportPhase);
  if (started === undefined) {
    if (exportPhase !== undefined && BEFORE_SNAPSHOT.has(exportPhase)) {
      return { snapshotStartAfter: Math.max(before.job?.snapshotStartAfter ?? 0, readFrom) };
    }
    if (exportPhase === 'snapshotting') {
      const after = before.job?.snapshotStartAfter;
      return after === undefined ? { snapshotUntimed: true } : { snapshotStartedAt: after };
    }
    return past || stepState !== 'running' ? { snapshotUntimed: true } : {};
  }
  if (past) return { snapshotEndedAt: now, snapshotMs: now - started };
  // Gone from `snapshotting` with no later phase seen, as in the wait for slot ownership.
  return stepState !== 'running' ? { snapshotUntimed: true } : {};
}

/**
 * Whether a lost link was an export buffer overrun. The counter evidence covers only the window from
 * before the send to the first read after the failure. `counter` is a rise in it with the buffer at
 * a quarter of the hard limit or over the soft limit, or never read, against a limit that was read.
 * `unconfirmed` is a rise the sampled buffer does not back, or one with no limit to compare it to:
 * the counter counts every client class and the buffer is read every
 * 5 s. `peak` is for a window that cannot be compared. Only `counter` and `peak` hold the source.
 */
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
    // Without the limit the peak cannot be compared with anything, and a hold recorded without
    // limits could never be lifted by raising them, so such a rise stays unconfirmed.
    const tied = input.limit !== null && (peakBytes === null || nearHard || overSoft);
    // A 5 s sample can miss the peak, so a rise the buffer does not back is said, and holds nothing.
    return { evidence: tied ? 'counter' : 'unconfirmed', ...limits, peakBytes };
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
  if (overrun.evidence === 'unconfirmed' && overrun.hardBytes === null && !overrun.softBytes) {
    return `client_output_buffer_limit_disconnections rose on ${addr} during the step, but client-output-buffer-limit could not be read, so the close can't be tied to this move (the counter counts every client class).`;
  }
  if (overrun.evidence === 'unconfirmed') {
    return `client_output_buffer_limit_disconnections rose on ${addr} during the step, but its export buffer was seen to reach only ${sizeText(overrun.peakBytes ?? 0)}, so the close can't be tied to this move (the counter counts every client class, and the buffer is sampled every 5 s).`;
  }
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
