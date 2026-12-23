import type { CaptureGapCause, CapturedLogType, LogCaptureLogSummary } from '@betterdb/shared';
import { LOG_CAPTURE_MAX_LEN_PARAMETER } from '@betterdb/shared';
import type { LogCaptureGapAggregate } from '../common/interfaces/log-capture-gap-repository.interface';

/** Entries the slowlog and commandlog pollers read on every poll (unchanged steady state). */
export const LOG_POLL_BATCH = 128;

/**
 * Upper bound for the one-off catch-up read issued when the regular batch does
 * not reach back to the last seen id. Bounds the reply size (an entry carries
 * up to 32 arguments of up to 128 bytes each) so a burst cannot turn one poll
 * into a multi-megabyte read.
 */
export const LOG_CATCH_UP_MAX_FETCH = 1024;

/**
 * Extra entries the catch-up read asks for. It returns the newest N at the
 * moment it runs, so entries logged since the regular batch would otherwise
 * push the oldest wanted ones out of the reply.
 */
export const LOG_CATCH_UP_HEADROOM = 128;

/** Upper bound on any server round-trip made only to label or explain a gap. */
export const LOG_CAPTURE_AUX_TIMEOUT_MS = 2_000;

/** A poll this many intervals late means BetterDB itself was not watching. */
export const MONITOR_OFFLINE_INTERVAL_FACTOR = 3;

/** Bounds for a recommended `*-max-len`. */
export const MIN_RECOMMENDED_MAX_LEN = 256;
export const MAX_RECOMMENDED_MAX_LEN = 8192;

interface IdEntry {
  id: number;
}

/** Union of two newest-first reads by id, newest first, no duplicates. */
export function mergeById<T extends { id: number }>(a: readonly T[], b: readonly T[]): T[] {
  const byId = new Map<number, T>();
  for (const e of a) byId.set(e.id, e);
  for (const e of b) if (!byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()].sort((x, y) => y.id - x.id);
}

/**
 * Whether the skipped ids were cleared (SLOWLOG RESET / COMMANDLOG RESET)
 * rather than evicted. A reset empties the log but keeps the id counter, so the
 * ids jump just as they do after an eviction. The difference is that only a
 * full log evicts. A read that came back short returned everything the server
 * holds, so the log is not full when that is below `*-max-len`. Without a
 * known max-len, a log that shrank since the previous poll was cleared too: a
 * capped log never gets shorter by itself.
 */
export function logWasCleared(input: {
  requested: number;
  received: number;
  maxLen: number | null;
  /** Entries the previous poll of this source saw in the log, or null. */
  previousHeld: number | null;
}): boolean {
  const { requested, received, maxLen, previousHeld } = input;
  if (received >= requested) return false;
  if (maxLen !== null) return received < maxLen;
  return previousHeld !== null && received < previousHeld;
}

function maxId(entries: readonly IdEntry[]): number {
  let max = -Infinity;
  for (const entry of entries) {
    if (entry.id > max) max = entry.id;
  }
  return max;
}

/**
 * Decide whether the regular batch needs a larger catch-up read.
 *
 * Returns the number of entries to request, or null when the batch already
 * covers everything new: there is no baseline yet, the server returned fewer
 * entries than asked (so it holds nothing older), nothing is new, the id
 * sequence went backwards (server restart, handled by the caller), or the
 * oldest returned entry is contiguous with the last seen id.
 */
export function planCatchUpFetch(input: {
  lastSeenId: number | null;
  batch: readonly IdEntry[];
  batchLimit: number;
  maxFetch: number;
}): number | null {
  const { lastSeenId, batch, batchLimit, maxFetch } = input;
  if (lastSeenId === null || batch.length < batchLimit) return null;
  const newest = maxId(batch);
  if (!(newest > lastSeenId)) return null;
  let oldest = Infinity;
  for (const entry of batch) {
    if (entry.id < oldest) oldest = entry.id;
  }
  if (oldest <= lastSeenId + 1) return null;
  const wanted = Math.min(newest - lastSeenId + LOG_CATCH_UP_HEADROOM, maxFetch);
  return wanted > batch.length ? wanted : null;
}

export interface DetectedCaptureGap {
  firstMissingId: number;
  lastMissingId: number;
  missingCount: number;
  cause: CaptureGapCause;
  /**
   * For `server_evicted`: entries of the burst the server still held (read or
   * not), so `missingCount + capturedCount` is the full burst size. For the
   * other causes: new entries actually read in this poll.
   */
  capturedCount: number;
}

/**
 * Classify why entries went missing. Order matters: a late poll explains any
 * loss on its own, so it wins. A read that came back short returned everything
 * the server holds, so the rest is gone from the server. A full read proves
 * nothing about what lies behind it (the per-poll cap, a failed catch-up read,
 * or more arrivals during the poll than the headroom covers), so that loss is
 * ours until `*-max-len` shows otherwise.
 */
export function classifyGapCause(input: {
  previousPollAt: number | null;
  now: number;
  intervalMs: number;
  requested: number;
  received: number;
}): CaptureGapCause {
  const { previousPollAt, now, intervalMs, requested, received } = input;
  if (previousPollAt === null || now - previousPollAt > intervalMs * MONITOR_OFFLINE_INTERVAL_FACTOR) {
    return 'monitor_offline';
  }
  return received < requested ? 'server_evicted' : 'fetch_limit';
}

/**
 * Find the hole between the last id BetterDB persisted and the oldest new id
 * it just read. Returns [] when there is no baseline, nothing new, the id
 * sequence restarted (newest <= lastSeenId), or the read is contiguous.
 *
 * `entries` is the union of every read in the poll; `received` is how many
 * entries the read that bounds the window returned. When the hole is a
 * `fetch_limit` and the server's `*-max-len` is known, it is split into the
 * part the server had already evicted and the part it still held but BetterDB
 * did not read.
 */
export function detectCaptureGap(input: {
  lastSeenId: number | null;
  entries: readonly IdEntry[];
  requested: number;
  received: number;
  now: number;
  previousPollAt: number | null;
  intervalMs: number;
  serverMaxLen?: number | null;
}): DetectedCaptureGap[] {
  const { lastSeenId, entries } = input;
  if (lastSeenId === null || entries.length === 0) return [];
  const newest = maxId(entries);
  if (!(newest > lastSeenId)) return [];

  let oldestNew = Infinity;
  let capturedCount = 0;
  for (const entry of entries) {
    if (entry.id > lastSeenId) {
      capturedCount++;
      if (entry.id < oldestNew) oldestNew = entry.id;
    }
  }

  const first = lastSeenId + 1;
  const last = oldestNew - 1;
  if (last < first) return [];

  const needed = newest - lastSeenId;
  const cause = classifyGapCause({
    previousPollAt: input.previousPollAt,
    now: input.now,
    intervalMs: input.intervalMs,
    requested: input.requested,
    received: input.received,
  });
  const piece = (
    firstMissingId: number,
    lastMissingId: number,
    pieceCause: CaptureGapCause,
    pieceCaptured: number,
  ): DetectedCaptureGap => ({
    firstMissingId,
    lastMissingId,
    missingCount: lastMissingId - firstMissingId + 1,
    cause: pieceCause,
    capturedCount: pieceCaptured,
  });

  const serverMaxLen = input.serverMaxLen ?? null;
  if (cause !== 'fetch_limit' || serverMaxLen === null) {
    return [piece(first, last, cause, capturedCount)];
  }

  // The server keeps the newest `serverMaxLen` entries: ids at or below this were already gone.
  const evictedLast = newest - serverMaxLen;
  if (evictedLast < first) return [piece(first, last, 'fetch_limit', capturedCount)];
  const evicted = (to: number): DetectedCaptureGap =>
    piece(first, to, 'server_evicted', needed - (to - first + 1));
  if (evictedLast >= last) return [evicted(last)];
  return [evicted(evictedLast), piece(evictedLast + 1, last, 'fetch_limit', capturedCount)];
}

function nextPowerOfTwo(value: number): number {
  let result = 1;
  while (result < value) result *= 2;
  return result;
}

/**
 * Suggest a `*-max-len` that would have retained the largest burst that the
 * server evicted, with 2x headroom, rounded up to a power of two and clamped
 * to [MIN_RECOMMENDED_MAX_LEN, MAX_RECOMMENDED_MAX_LEN]. Only `server_evicted`
 * gaps count: raising the server setting cannot fix a BetterDB outage or the
 * per-poll read cap. Returns null when there was no evicting burst or the
 * current setting already meets the suggestion. A burst larger than the
 * highest suggestion is flagged separately (`burstExceedsRecommendation`), so
 * a null here does not mean the setting is known to cover the burst.
 */
export function recommendMaxLen(peakEvictedArrivals: number, currentMaxLen: number | null): number | null {
  if (!(peakEvictedArrivals > 0)) return null;
  const suggested = Math.min(
    MAX_RECOMMENDED_MAX_LEN,
    Math.max(MIN_RECOMMENDED_MAX_LEN, nextPowerOfTwo(peakEvictedArrivals * 2)),
  );
  if (currentMaxLen !== null && currentMaxLen >= suggested) return null;
  return suggested;
}

const CAUSES: readonly CaptureGapCause[] = ['server_evicted', 'fetch_limit', 'monitor_offline'];

/** Fold one log's per-cause aggregates into the summary shown in the UI and API. */
export function summarizeLogGaps(
  logType: CapturedLogType,
  aggregates: readonly LogCaptureGapAggregate[],
  currentMaxLen: number | null,
): LogCaptureLogSummary {
  const missingByCause: Record<CaptureGapCause, number> = {
    server_evicted: 0,
    fetch_limit: 0,
    monitor_offline: 0,
  };
  let missingEntries = 0;
  let gapCount = 0;
  let lastGapAt: number | null = null;
  let peakEvictedArrivals = 0;
  let peakUnreadArrivals = 0;
  for (const aggregate of aggregates) {
    if (aggregate.logType !== logType) continue;
    missingByCause[aggregate.cause] += aggregate.missingCount;
    missingEntries += aggregate.missingCount;
    gapCount += aggregate.gapCount;
    if (lastGapAt === null || aggregate.lastGapAt > lastGapAt) lastGapAt = aggregate.lastGapAt;
    if (aggregate.cause === 'server_evicted') {
      peakEvictedArrivals = Math.max(peakEvictedArrivals, aggregate.peakArrivals);
    } else if (aggregate.cause === 'fetch_limit') {
      peakUnreadArrivals = Math.max(peakUnreadArrivals, aggregate.peakArrivals);
    }
  }

  let dominantCause: CaptureGapCause | null = null;
  for (const cause of CAUSES) {
    if (missingByCause[cause] > 0 && (dominantCause === null || missingByCause[cause] > missingByCause[dominantCause])) {
      dominantCause = cause;
    }
  }

  return {
    logType,
    missingEntries,
    gapCount,
    lastGapAt,
    dominantCause,
    missingByCause,
    configParameter: LOG_CAPTURE_MAX_LEN_PARAMETER[logType],
    currentMaxLen,
    recommendedMaxLen: recommendMaxLen(peakEvictedArrivals, currentMaxLen),
    peakEvictedArrivals,
    peakUnreadArrivals,
    burstExceedsRecommendation: peakEvictedArrivals > MAX_RECOMMENDED_MAX_LEN,
  };
}
