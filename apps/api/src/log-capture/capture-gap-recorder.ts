import { randomUUID } from 'crypto';
import type { Logger } from '@nestjs/common';
import type { CapturedLogType, LogCaptureGap } from '@betterdb/shared';
import type { StoragePort } from '../common/interfaces/storage-port.interface';
import { withTimeout } from '../common/utils/with-timeout';
import {
  detectCaptureGap,
  LOG_CAPTURE_AUX_TIMEOUT_MS,
  logWasCleared,
  type DetectedCaptureGap,
} from './capture-gap';
import type { PreviousLogState } from './log-state-tracker';

export interface RecordCaptureGapInput {
  connectionId: string;
  connectionName: string;
  logType: CapturedLogType;
  /** Last id persisted before this poll (null = no baseline yet). */
  lastSeenId: number | null;
  /** Union of every read in this poll (newest first, as the server returns them). */
  entries: readonly { id: number }[];
  /** How many entries the read that bounds the window asked the server for. */
  requested: number;
  /** How many entries that read returned. */
  received: number;
  previousPollAt: number | null;
  intervalMs: number;
  now: number;
  /**
   * Current `*-max-len` of the server, or null when unknown. Must not be
   * cached: it decides whether a gap is dropped. Only called when there is a
   * hole to explain.
   */
  readServerMaxLen: () => Promise<number | null>;
  /** What an earlier poll of the same source saw. */
  previous: PreviousLogState;
}

/**
 * Detect and persist capture gaps for one poll. Never throws: losing the gap
 * record must not fail the poll, because the poll has already persisted the
 * entries it did read and must still advance its last seen id.
 */
export async function recordCaptureGap(
  storage: StoragePort,
  logger: Logger,
  input: RecordCaptureGapInput,
): Promise<LogCaptureGap[]> {
  const detect = (serverMaxLen: number | null): DetectedCaptureGap[] =>
    detectCaptureGap({
      lastSeenId: input.lastSeenId,
      entries: input.entries,
      requested: input.requested,
      received: input.received,
      now: input.now,
      previousPollAt: input.previousPollAt,
      intervalMs: input.intervalMs,
      serverMaxLen,
    });

  const maxLen = async (): Promise<number | null> => {
    try {
      return await input.readServerMaxLen();
    } catch {
      return null;
    }
  };

  let detected = detect(null);
  if (detected.length === 0) return [];

  if (detected[0].cause === 'fetch_limit') {
    const serverMaxLen = await maxLen();
    if (serverMaxLen !== null) detected = detect(serverMaxLen);
  } else if (input.received < input.requested) {
    // max-len may have changed since the hole appeared. The smaller value is
    // the one the log could have been full at, so a raise right after an
    // eviction does not make the evicted entries look like a reset.
    const current = await maxLen();
    const smallest =
      current !== null && input.previous.maxLen !== null
        ? Math.min(current, input.previous.maxLen)
        : current;
    if (
      logWasCleared({
        requested: input.requested,
        received: input.received,
        maxLen: smallest,
        previousHeld: input.previous.held,
      })
    ) {
      // Cleared by an operator, not lost to capture: nothing to raise or fix.
      logger.log(
        `${input.logType} for ${input.connectionName}: ids ${detected[0].firstMissingId}-${detected[0].lastMissingId} were cleared by a log reset, not recorded as a capture gap`,
      );
      return [];
    }
  }

  const gaps: LogCaptureGap[] = [];
  for (const piece of detected) {
    const gap: LogCaptureGap = {
      id: randomUUID(),
      connectionId: input.connectionId,
      logType: input.logType,
      firstMissingId: piece.firstMissingId,
      lastMissingId: piece.lastMissingId,
      missingCount: piece.missingCount,
      cause: piece.cause,
      capturedCount: piece.capturedCount,
      previousPollAt: input.previousPollAt,
      detectedAt: input.now,
    };
    gaps.push(gap);

    logger.warn(
      `${input.logType} for ${input.connectionName}: ${gap.missingCount} entries (ids ${gap.firstMissingId}-${gap.lastMissingId}) were never read (${gap.cause})`,
    );

    try {
      // The pending query is not cancelled; we only stop waiting for it so
      // lastSeenId and the next tick still progress.
      await withTimeout(storage.getLogCaptureGapRepository().insert(gap), LOG_CAPTURE_AUX_TIMEOUT_MS);
    } catch (error) {
      logger.warn(
        `Failed to record ${input.logType} capture gap for ${input.connectionName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return gaps;
}
