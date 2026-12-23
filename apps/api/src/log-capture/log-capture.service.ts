import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  CAPTURED_LOG_TYPES,
  LOG_CAPTURE_MAX_LEN_PARAMETER,
  type CapturedLogType,
  type LogCaptureGap,
  type LogCaptureGapQuery,
  type LogCaptureSummary,
} from '@betterdb/shared';
import type { LogCaptureGapAggregate } from '../common/interfaces/log-capture-gap-repository.interface';
import type { StoragePort } from '../common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { LOG_CATCH_UP_MAX_FETCH, summarizeLogGaps } from './capture-gap';
import { MaxLenCacheEntry, readServerMaxLen } from './max-len-reader';

const COMMANDLOG_TYPES: ReadonlySet<CapturedLogType> = new Set([
  'commandlog-slow',
  'commandlog-large-request',
  'commandlog-large-reply',
]);

@Injectable()
export class LogCaptureService {
  private readonly logger = new Logger(LogCaptureService.name);
  private readonly maxLenCache = new Map<string, MaxLenCacheEntry>();

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    private readonly connectionRegistry: ConnectionRegistry,
  ) {}

  /** Totals for the last `windowMs`, or for a fixed range (epoch ms, inclusive). */
  async getSummary(
    connectionId: string | undefined,
    window: { windowMs: number } | { since: number; until: number },
  ): Promise<LogCaptureSummary> {
    const id = this.resolveConnectionId(connectionId);
    const now = Date.now();
    const since = 'since' in window ? window.since : now - window.windowMs;
    const until = 'since' in window ? window.until : null;
    const aggregates = await this.storage
      .getLogCaptureGapRepository()
      .summarize(id, since, until ?? undefined);
    const typesWithGaps = new Set(aggregates.map((aggregate) => aggregate.logType));

    const logs = [];
    for (const logType of this.capturedLogTypes(id, typesWithGaps)) {
      // Only ask the server when there is something to recommend against.
      const currentMaxLen = typesWithGaps.has(logType) ? await this.readMaxLen(id, logType, now, aggregates) : null;
      logs.push(summarizeLogGaps(logType, aggregates, currentMaxLen));
    }

    return {
      connectionId: id,
      windowMs: (until ?? now) - since,
      since,
      until,
      computedAt: now,
      totalMissingEntries: logs.reduce((sum, log) => sum + log.missingEntries, 0),
      maxFetchPerPoll: LOG_CATCH_UP_MAX_FETCH,
      logs,
    };
  }

  async listGaps(
    connectionId: string | undefined,
    query: Omit<LogCaptureGapQuery, 'connectionId'>,
  ): Promise<LogCaptureGap[]> {
    const id = this.resolveConnectionId(connectionId);
    return this.storage.getLogCaptureGapRepository().list({ ...query, connectionId: id });
  }

  private resolveConnectionId(connectionId: string | undefined): string {
    const id = connectionId || this.connectionRegistry.getDefaultId();
    if (!id) {
      throw new NotFoundException('No connection available');
    }
    return id;
  }

  /**
   * Logs this connection captures: the COMMANDLOG types when the server has
   * COMMANDLOG, SLOWLOG otherwise. With COMMANDLOG, SLOWLOG is the slow type
   * under another name, so listing both would count it twice. Any type that already has stored gaps is kept
   * even if the capability has since gone away, so history is never hidden.
   */
  private capturedLogTypes(connectionId: string, typesWithGaps: ReadonlySet<CapturedLogType>): CapturedLogType[] {
    let hasCommandLog = false;
    try {
      hasCommandLog = this.connectionRegistry.get(connectionId).getCapabilities().hasCommandLog;
    } catch {
      hasCommandLog = false;
    }
    return CAPTURED_LOG_TYPES.filter((logType) => {
      if (typesWithGaps.has(logType)) return true;
      return COMMANDLOG_TYPES.has(logType) === hasCommandLog;
    });
  }

  /**
   * Current `*-max-len` for a log, or null when CONFIG is unavailable or unreadable.
   * A cached value read before the newest gap is re-read: the operator may have
   * changed the setting in response to it.
   */
  private async readMaxLen(
    connectionId: string,
    logType: CapturedLogType,
    now: number,
    aggregates: readonly LogCaptureGapAggregate[],
  ): Promise<number | null> {
    const parameter = LOG_CAPTURE_MAX_LEN_PARAMETER[logType];
    let lastGapAt: number | undefined;
    for (const aggregate of aggregates) {
      if (aggregate.logType === logType && (lastGapAt === undefined || aggregate.lastGapAt > lastGapAt)) {
        lastGapAt = aggregate.lastGapAt;
      }
    }
    try {
      return await readServerMaxLen(
        this.connectionRegistry.get(connectionId),
        parameter,
        this.maxLenCache,
        `${connectionId}:${parameter}`,
        now,
        lastGapAt,
      );
    } catch (error) {
      this.logger.debug(
        `Could not read ${parameter} for ${connectionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
