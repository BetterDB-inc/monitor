import type { CapturedLogType } from '@betterdb/shared';
import { LOG_CAPTURE_MAX_LEN_PARAMETER } from '@betterdb/shared';
import { fetchServerMaxLen, MAX_LEN_CACHE_TTL_MS, type MaxLenClient } from './max-len-reader';

export interface PreviousLogState {
  /** `*-max-len` as an earlier poll read it, or null when unknown. */
  maxLen: number | null;
  /** Entries the previous poll saw in the log (at most what it asked for), or null. */
  held: number | null;
}

interface LogState extends PreviousLogState {
  maxLenReadAt: number;
}

/**
 * What the last polls saw of each log, per connection and log source. It tells
 * a log reset from an eviction when `*-max-len` changed in between or cannot be
 * read. The max-len is read again every MAX_LEN_CACHE_TTL_MS, after the poll's
 * gap check, so `previous()` always answers with a value from an earlier poll.
 */
export class LogStateTracker {
  private readonly states = new Map<string, Map<string, LogState>>();

  previous(connectionId: string, sourceKey: string, logType: CapturedLogType): PreviousLogState {
    const state = this.states.get(connectionId)?.get(`${sourceKey}\u0000${logType}`);
    return { maxLen: state?.maxLen ?? null, held: state?.held ?? null };
  }

  /** Never throws: an unreadable max-len is kept as null until the next refresh. */
  async completePoll(
    connectionId: string,
    sourceKey: string,
    logType: CapturedLogType,
    held: number,
    client: MaxLenClient,
  ): Promise<void> {
    let logs = this.states.get(connectionId);
    if (logs === undefined) {
      logs = new Map();
      this.states.set(connectionId, logs);
    }
    const key = `${sourceKey}\u0000${logType}`;
    const now = Date.now();
    const state = logs.get(key);
    if (state !== undefined && now - state.maxLenReadAt < MAX_LEN_CACHE_TTL_MS) {
      state.held = held;
      return;
    }
    const maxLen = await fetchServerMaxLen(client, LOG_CAPTURE_MAX_LEN_PARAMETER[logType]);
    logs.set(key, { held, maxLen, maxLenReadAt: now });
  }

  forget(connectionId: string): void {
    this.states.delete(connectionId);
  }
}
