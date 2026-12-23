import { Injectable, Inject, OnModuleInit, Logger } from '@nestjs/common';
import { CommandLogEntry } from '../common/interfaces/database-port.interface';
import {
  StoragePort,
  StoredCommandLogEntry,
  CommandLogQueryOptions,
  CommandLogType,
  toSlowLogEntry,
} from '../common/interfaces/storage-port.interface';
import { SlowLogPatternAnalysis } from '../common/types/metrics.types';
import { analyzeSlowLogPatterns } from '../metrics/slowlog-analyzer';
import { analyzeScanSkew, ScanSkewReport } from './scan-skew-analyzer';
import {
  MultiConnectionPoller,
  ConnectionContext,
  describeLogSource,
  LogSourceTracker,
} from '../common/services/multi-connection-poller';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { RuntimeCapabilityTracker } from '../connections/runtime-capability-tracker.service';
import { LogGapTracker, commandLogCapture } from '../common/services/log-gap-tracker';
import { ProxyLogEntries, proxyEntryRunId } from '../common/services/proxy-log-entries';
import {
  LOG_CATCH_UP_MAX_FETCH,
  LOG_POLL_BATCH,
  mergeById,
  planCatchUpFetch,
} from '../log-capture/capture-gap';
import { fetchServerMaxLen } from '../log-capture/max-len-reader';
import { LogStateTracker } from '../log-capture/log-state-tracker';
import { LOG_CAPTURE_MAX_LEN_PARAMETER } from '@betterdb/shared';
import { recordCaptureGap } from '../log-capture/capture-gap-recorder';
import { SourcePollClock } from '../log-capture/source-poll-clock';

@Injectable()
export class CommandLogAnalyticsService extends MultiConnectionPoller implements OnModuleInit {
  protected readonly logger = new Logger(CommandLogAnalyticsService.name);

  private readonly DEFAULT_POLL_INTERVAL_MS = 30000;
  private readonly LOG_TYPES: CommandLogType[] = ['slow', 'large-request', 'large-reply'];

  // Nested Maps: connectionId -> (type -> lastSeenId)
  private lastSeenIds = new Map<string, Map<CommandLogType, number | null>>();
  // Server process each connection's lastSeenIds belong to (command log IDs are per process).
  private readonly logSources: LogSourceTracker;
  private readonly gaps = new LogGapTracker();
  private readonly proxyEntries = new ProxyLogEntries();

  // Nested Maps: connectionId -> (type -> entries)
  private cachedEntries = new Map<string, Map<CommandLogType, CommandLogEntry[]>>();
  private cachedAnalysis = new Map<string, Map<CommandLogType, SlowLogPatternAnalysis | null>>();
  private lastCacheUpdate = new Map<string, number>();

  // End of the last completed poll per log source and type. A missing entry
  // means this process has not polled that source yet (classifies capture gaps).
  private readonly pollClock = new SourcePollClock();

  // What earlier polls saw of each source's logs (tells a reset from an eviction)
  private readonly logStates = new LogStateTracker();

  constructor(
    connectionRegistry: ConnectionRegistry,
    @Inject('STORAGE_CLIENT') private storage: StoragePort,
    private readonly runtimeCapabilityTracker: RuntimeCapabilityTracker,
  ) {
    super(connectionRegistry);
    this.logSources = new LogSourceTracker((id) => this.storage.hasRunIdLogEntries(id));
  }

  protected getIntervalMs(): number {
    return this.DEFAULT_POLL_INTERVAL_MS;
  }

  async onModuleInit(): Promise<void> {
    this.logger.log(`Starting command log analytics polling (interval: ${this.getIntervalMs()}ms)`);
    this.start();
  }

  private initConnectionState(connectionId: string): void {
    if (!this.lastSeenIds.has(connectionId)) {
      this.lastSeenIds.set(connectionId, new Map([
        ['slow', null],
        ['large-request', null],
        ['large-reply', null],
      ]));
    }
    if (!this.cachedEntries.has(connectionId)) {
      this.cachedEntries.set(connectionId, new Map([
        ['slow', []],
        ['large-request', []],
        ['large-reply', []],
      ]));
    }
    if (!this.cachedAnalysis.has(connectionId)) {
      this.cachedAnalysis.set(connectionId, new Map([
        ['slow', null],
        ['large-request', null],
        ['large-reply', null],
      ]));
    }
  }

  protected async pollConnection(ctx: ConnectionContext): Promise<void> {
    // Check if the database supports command log
    const capabilities = ctx.client.getCapabilities();
    if (!capabilities.hasCommandLog) {
      this.logger.debug(`Command log not supported by ${ctx.connectionName}, skipping poll`);
      return;
    }

    if (!this.runtimeCapabilityTracker.isAvailable(ctx.connectionId, 'canCommandLog')) {
      return;
    }

    const read = await this.logSources.read(ctx);
    if (!read) {
      this.logger.debug(`Command log source for ${ctx.connectionName} is unknown; skipping this poll`);
      return;
    }
    const { source } = read;
    const moved = this.logSources.track(ctx.connectionId, read);
    if (moved.changed) {
      if (moved.previous !== undefined) {
        this.logger.log(
          `Command log source for ${ctx.connectionName} moved from ${moved.previous} to ${describeLogSource(source)}`,
        );
      }
      this.lastSeenIds.delete(ctx.connectionId);
      this.gaps.sourceChanged(ctx.connectionId);
    }

    // Initialize per-connection state if needed
    this.initConnectionState(ctx.connectionId);

    // Load lastSeenIds from storage on first poll for this connection
    const connectionLastSeenIds = this.lastSeenIds.get(ctx.connectionId)!;
    for (const type of this.LOG_TYPES) {
      if (connectionLastSeenIds.get(type) === null) {
        const lastId = await this.storage.getLatestCommandLogId(type, ctx.connectionId, source);
        connectionLastSeenIds.set(type, lastId);
      }
    }

    const fetched: Array<{
      type: CommandLogType;
      batch: CommandLogEntry[];
      entries: CommandLogEntry[];
      requested: number;
      received: number;
    }> = [];
    for (const type of this.LOG_TYPES) {
      let batch: CommandLogEntry[];
      try {
        batch = await ctx.client.getCommandLog(LOG_POLL_BATCH, type);
      } catch (error) {
        if (this.runtimeCapabilityTracker.recordFailure(ctx.connectionId, 'canCommandLog', error instanceof Error ? error : String(error))) {
          this.logger.warn(`Command log disabled for ${ctx.connectionName} due to blocked command`);
          return;
        }
        this.logger.error(`Error capturing ${type} command log for ${ctx.connectionName}: ${error instanceof Error ? error.message : 'Unknown error'}`);
        continue;
      }

      // The regular batch only holds the newest 128 entries. When more than
      // that arrived since the last poll, read back to the last seen id (up
      // to LOG_CATCH_UP_MAX_FETCH) instead of silently skipping the rest.
      // Read before the source check below, so it covers this read too.
      let entries = batch;
      let requested = LOG_POLL_BATCH;
      let received = batch.length;
      const catchUp = capabilities.isProxy === true
        ? null
        : planCatchUpFetch({
            lastSeenId: connectionLastSeenIds.get(type) ?? null,
            batch,
            batchLimit: LOG_POLL_BATCH,
            maxFetch: LOG_CATCH_UP_MAX_FETCH,
          });
      if (catchUp !== null) {
        try {
          const extra = await ctx.client.getCommandLog(catchUp, type);
          requested = catchUp;
          received = extra.length;
          entries = mergeById(batch, extra);
        } catch (error) {
          // The poll saves the regular batch and advances normally.
          this.logger.warn(
            `Catch-up read failed for ${ctx.connectionName} (${type}), keeping the regular batch: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      fetched.push({ type, batch, entries, requested, received });
    }

    // A reconnect during the reads above moves the socket to another process;
    // its entries must not be stored under this source.
    if (!(await this.logSources.unchanged(ctx, read))) {
      this.logger.debug(`Command log source for ${ctx.connectionName} changed during the read; skipping this poll`);
      return;
    }

    const now = Date.now();
    // valkey-proxy merges the shards' logs, whose ids repeat: new entries are
    // found by content, and ids say nothing about gaps.
    const isProxy = capabilities.isProxy === true;
    const connectionCachedEntries = this.cachedEntries.get(ctx.connectionId)!;
    const connectionCachedAnalysis = this.cachedAnalysis.get(ctx.connectionId)!;

    for (const { type, batch, entries, requested, received } of fetched) {
      try {
        const lastSeenId = connectionLastSeenIds.get(type) ?? null;

        // Update cache for Prometheus metrics (always the regular batch, so the
        // pattern metrics keep their 128-entry window even after a catch-up read)
        connectionCachedEntries.set(type, batch);
        connectionCachedAnalysis.set(type, analyzeSlowLogPatterns(batch));
        this.lastCacheUpdate.set(ctx.connectionId, now);

        const capture = commandLogCapture(type);
        if (!isProxy && this.gaps.idsRestarted(ctx.connectionId, capture, entries, lastSeenId)) {
          const maxIdInBatch = Math.max(...entries.map(e => e.id));
          this.logger.warn(
            `Commandlog ${type} ID wraparound detected for ${ctx.connectionName} (lastSeenId: ${lastSeenId}, maxIdInBatch: ${maxIdInBatch}). Resetting tracker.`
          );
          connectionLastSeenIds.set(type, null);
        }

        // Re-fetch lastSeenId after potential reset
        const currentLastSeenId = connectionLastSeenIds.get(type) ?? null;

        // Filter out entries we've already seen
        const newEntries = isProxy
          ? this.proxyEntries.fresh(ctx.connectionId, type, entries)
          : currentLastSeenId !== null
            ? entries.filter(e => e.id > currentLastSeenId)
            : entries;

        if (newEntries.length === 0) {
          if (!isProxy) this.gaps.completePoll(ctx.connectionId, capture, entries, currentLastSeenId);
          this.pollClock.set(ctx.connectionId, read.key, capture, Date.now());
          if (!isProxy) {
            await this.logStates.completePoll(ctx.connectionId, read.key, `commandlog-${type}`, received, ctx.client);
          }
          continue;
        }

        // Transform to storage format
        const storedEntries: StoredCommandLogEntry[] = newEntries.map(e => ({
          id: e.id,
          timestamp: e.timestamp,
          duration: e.duration,
          command: e.command,
          clientAddress: e.clientAddress || '',
          clientName: e.clientName || '',
          type: type,
          capturedAt: now,
          sourceHost: source.host,
          sourcePort: source.port,
          sourceRunId: isProxy ? proxyEntryRunId(e) : source.runId,
          connectionId: ctx.connectionId,
        }));

        const saved = await this.storage.saveCommandLogEntries(storedEntries, ctx.connectionId);
        if (isProxy) this.proxyEntries.stored(ctx.connectionId, type, newEntries);
        const missed = isProxy ? 0 : this.gaps.completePoll(ctx.connectionId, capture, entries, currentLastSeenId);
        if (missed > 0) {
          this.logger.warn(
            `Command log ${type} of ${ctx.connectionName}: ${missed} entries after id ${currentLastSeenId} were never read (evicted or reset on the server, or not read back by this poll)`
          );
        }

        // Ids through a proxy repeat across shards and say nothing about holes.
        if (!isProxy) {
          await recordCaptureGap(this.storage, this.logger, {
            connectionId: ctx.connectionId,
            connectionName: ctx.connectionName,
            logType: `commandlog-${type}`,
            lastSeenId: currentLastSeenId,
            entries,
            requested,
            received,
            readServerMaxLen: () =>
              fetchServerMaxLen(ctx.client, LOG_CAPTURE_MAX_LEN_PARAMETER[`commandlog-${type}`]),
            previous: this.logStates.previous(ctx.connectionId, read.key, `commandlog-${type}`),
            previousPollAt: this.pollClock.get(ctx.connectionId, read.key, capture),
            intervalMs: this.getIntervalMs(),
            now,
          });
          await this.logStates.completePoll(ctx.connectionId, read.key, `commandlog-${type}`, received, ctx.client);
        }

        // Update lastSeenId to the highest ID we've seen
        const maxId = Math.max(...newEntries.map(e => e.id));
        if (currentLastSeenId === null || maxId > currentLastSeenId) {
          connectionLastSeenIds.set(type, maxId);
        }
        this.pollClock.set(ctx.connectionId, read.key, capture, Date.now());

        this.logger.debug(`Saved ${saved} new ${type} command log entries for ${ctx.connectionName}`);
      } catch (error) {
        this.logger.error(`Error saving ${type} command log for ${ctx.connectionName}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  }

  protected onConnectionRemoved(connectionId: string): void {
    this.lastSeenIds.delete(connectionId);
    this.pollClock.forget(connectionId);
    this.logStates.forget(connectionId);
    this.logSources.forget(connectionId);
    this.gaps.forget(connectionId);
    this.proxyEntries.forget(connectionId);
    this.cachedEntries.delete(connectionId);
    this.cachedAnalysis.delete(connectionId);
    this.lastCacheUpdate.delete(connectionId);
    this.logger.debug(`Cleaned up state for removed connection ${connectionId}`);
  }

  // Public methods for querying stored command log

  async getStoredCommandLog(options?: CommandLogQueryOptions): Promise<StoredCommandLogEntry[]> {
    return this.storage.getCommandLogEntries(options);
  }

  async getStoredCommandLogPatternAnalysis(options?: CommandLogQueryOptions): Promise<SlowLogPatternAnalysis> {
    // Fetch stored entries with the given filters
    const entries = await this.storage.getCommandLogEntries({
      ...options,
      limit: options?.limit || 500, // Higher limit for pattern analysis
    });

    return analyzeSlowLogPatterns(entries.map(toSlowLogEntry));
  }

  /**
   * SCAN large-reply / hash-skew advisory (valkey#3955) over stored
   * large-reply entries. The type filter is forced: the analysis is only
   * meaningful against the large-reply log, whose magnitude column is bytes.
   */
  async getScanSkewAnalysis(options?: CommandLogQueryOptions): Promise<ScanSkewReport> {
    const entries = await this.storage.getCommandLogEntries({
      ...options,
      type: 'large-reply',
      command: 'SCAN',
      limit: options?.limit || 500,
    });
    return analyzeScanSkew(entries);
  }

  async pruneOldEntries(retentionDays: number = 7, connectionId?: string): Promise<number> {
    const cutoffTimestamp = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
    return this.storage.pruneOldCommandLogEntries(cutoffTimestamp, connectionId);
  }

  // Methods for Prometheus metrics (uses cached data from polling)

  getCachedEntries(type: CommandLogType, connectionId?: string): CommandLogEntry[] {
    const targetId = connectionId || this.connectionRegistry.getDefaultId();
    if (!targetId) return [];
    return this.cachedEntries.get(targetId)?.get(type) || [];
  }

  getCachedAnalysis(type: CommandLogType, connectionId?: string): SlowLogPatternAnalysis | null {
    const targetId = connectionId || this.connectionRegistry.getDefaultId();
    if (!targetId) return null;
    return this.cachedAnalysis.get(targetId)?.get(type) || null;
  }

  getLastCacheUpdate(connectionId?: string): number {
    const targetId = connectionId || this.connectionRegistry.getDefaultId();
    if (!targetId) return 0;
    return this.lastCacheUpdate.get(targetId) || 0;
  }

  getLostEntries(connectionId: string): ReadonlyMap<string, number> {
    return this.gaps.lostEntries(connectionId);
  }

  hasCommandLogSupport(connectionId?: string): boolean {
    try {
      const client = this.connectionRegistry.get(connectionId);
      return client.getCapabilities().hasCommandLog;
    } catch {
      return false;
    }
  }
}
