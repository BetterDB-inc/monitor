import { Injectable, Inject, OnModuleInit, Logger } from '@nestjs/common';
import { SlowLogEntry } from '../common/interfaces/database-port.interface';
import {
  StoragePort,
  StoredSlowLogEntry,
  SlowLogQueryOptions,
} from '../common/interfaces/storage-port.interface';
import { SettingsService } from '../settings/settings.service';
import { SlowLogPatternAnalysis } from '../common/types/metrics.types';
import { analyzeSlowLogPatterns } from '../metrics/slowlog-analyzer';
import {
  MultiConnectionPoller,
  ConnectionContext,
  describeLogSource,
  LogSourceTracker,
} from '../common/services/multi-connection-poller';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { isBetterDbClientName } from '../common/utils/own-clients';
import { csvList } from '../common/utils/csv-list';
import { RuntimeCapabilityTracker } from '../connections/runtime-capability-tracker.service';
import { LogGapTracker, SLOWLOG_CAPTURE } from '../common/services/log-gap-tracker';
import { ProxyLogEntries, isProxyClient, proxyEntryRunId } from '../common/services/proxy-log-entries';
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
export class SlowLogAnalyticsService extends MultiConnectionPoller implements OnModuleInit {
  protected readonly logger = new Logger(SlowLogAnalyticsService.name);

  // Per-connection state tracking
  private lastSeenIds = new Map<string, number | null>();
  // New slowlog entries that anomaly detection should count. Own clients and
  // the configured prefixes/commands are stored, but they do not move this.
  // Entries logged but never read are estimated from the gap tracker's count.
  // Absent means this connection has not completed a poll yet. It keeps
  // running when the log source moves, so the difference of two readings is
  // never taken across two sources.
  private externalEntryCounts = new Map<string, number>();
  // Connections whose log source moved. Their next completed poll adds
  // nothing: what it reads may have been logged before the move.
  private readonly baselineDue = new Set<string>();
  private readonly ignoreOwnClients: boolean;
  private readonly ignoreClientPrefixes: readonly string[];
  private readonly ignoreCommands: ReadonlySet<string>;
  // Server process each connection's lastSeenId belongs to. Slowlog IDs are per
  // process, so when a connection lands on another one the tracker restarts
  // from that process's own last stored ID.
  private readonly logSources: LogSourceTracker;
  private readonly gaps = new LogGapTracker();
  private readonly proxyEntries = new ProxyLogEntries();

  // Per-connection cache for Prometheus metrics
  private cachedEntries = new Map<string, SlowLogEntry[]>();
  private cachedAnalysis = new Map<string, SlowLogPatternAnalysis | null>();
  private lastCacheUpdate = new Map<string, number>();

  // End of the last completed poll per log source. A missing entry means this
  // process has not polled that source yet (used to classify capture gaps).
  private readonly pollClock = new SourcePollClock();

  // What earlier polls saw of each source's log (tells a reset from an eviction)
  private readonly logStates = new LogStateTracker();

  // Poll every 30 seconds by default
  private readonly DEFAULT_POLL_INTERVAL_MS = 30000;

  constructor(
    connectionRegistry: ConnectionRegistry,
    @Inject('STORAGE_CLIENT') private storage: StoragePort,
    private settingsService: SettingsService,
    private readonly runtimeCapabilityTracker: RuntimeCapabilityTracker,
  ) {
    super(connectionRegistry);
    this.logSources = new LogSourceTracker((id) => this.storage.hasRunIdLogEntries(id));
    // Read once. A per-workspace setting can come later if someone asks for it.
    this.ignoreOwnClients = (process.env.ANOMALY_SLOWLOG_IGNORE_OWN_CLIENTS ?? 'true') !== 'false';
    this.ignoreClientPrefixes = csvList(process.env.ANOMALY_SLOWLOG_IGNORE_CLIENT_PREFIXES);
    this.ignoreCommands = new Set(
      csvList(process.env.ANOMALY_SLOWLOG_IGNORE_COMMANDS).map((command) => command.toLowerCase()),
    );
  }

  protected getIntervalMs(): number {
    return this.DEFAULT_POLL_INTERVAL_MS;
  }

  async onModuleInit(): Promise<void> {
    this.logger.log(`Starting slow log analytics polling (interval: ${this.getIntervalMs()}ms)`);
    this.start();
  }

  protected async pollConnection(ctx: ConnectionContext): Promise<void> {
    if (!this.runtimeCapabilityTracker.isAvailable(ctx.connectionId, 'canSlowLog')) {
      return;
    }

    try {
      const read = await this.logSources.read(ctx);
      if (!read) {
        this.logger.debug(`Slow log source for ${ctx.connectionName} is unknown; skipping this poll`);
        return;
      }
      const { source } = read;
      const moved = this.logSources.track(ctx.connectionId, read);
      if (moved.changed) {
        if (moved.previous !== undefined) {
          this.logger.log(
            `Slow log source for ${ctx.connectionName} moved from ${moved.previous} to ${describeLogSource(source)}`,
          );
          this.baselineDue.add(ctx.connectionId);
        }
        this.lastSeenIds.delete(ctx.connectionId);
        this.gaps.sourceChanged(ctx.connectionId);
      }

      // Initialize lastSeenId from storage if not already set
      if (!this.lastSeenIds.has(ctx.connectionId)) {
        const lastId = await this.storage.getLatestSlowLogId(ctx.connectionId, source);
        this.lastSeenIds.set(ctx.connectionId, lastId);
        this.logger.debug(`Initialized lastSeenId for ${ctx.connectionName}: ${lastId}`);
      }

      // Fetch slow log from Valkey/Redis (up to 128 entries)
      const batch = await ctx.client.getSlowLog(LOG_POLL_BATCH);
      // valkey-proxy merges the shards' logs, whose ids repeat: new entries
      // are found by content, and ids say nothing about gaps.
      const isProxy = isProxyClient(ctx.client);

      // The regular batch only holds the newest 128 entries. When more than
      // that arrived since the last poll, read back to the last seen id (up to
      // LOG_CATCH_UP_MAX_FETCH) instead of silently skipping the older ones.
      // Read before the source check below, so it covers this read too.
      let entries: SlowLogEntry[] = batch;
      let requested = LOG_POLL_BATCH;
      let received = batch.length;
      const catchUp = isProxy
        ? null
        : planCatchUpFetch({
            lastSeenId: this.lastSeenIds.get(ctx.connectionId) ?? null,
            batch,
            batchLimit: LOG_POLL_BATCH,
            maxFetch: LOG_CATCH_UP_MAX_FETCH,
          });
      if (catchUp !== null) {
        try {
          const extra = await ctx.client.getSlowLog(catchUp);
          requested = catchUp;
          received = extra.length;
          entries = mergeById(batch, extra);
        } catch (error) {
          // The poll saves the regular batch and advances normally.
          this.logger.warn(
            `Catch-up read failed for ${ctx.connectionName}, keeping the regular batch: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      // A reconnect during the awaits above moves the socket to another
      // process; its entries must not be stored under this source.
      if (!(await this.logSources.unchanged(ctx, read))) {
        this.logger.debug(`Slow log source for ${ctx.connectionName} changed during the read; skipping this poll`);
        return;
      }
      const now = Date.now();
      const lastSeenId = this.lastSeenIds.get(ctx.connectionId) ?? null;

      // Update cache for Prometheus metrics (always the regular batch, so the
      // pattern metrics keep their 128-entry window even after a catch-up read)
      this.cachedEntries.set(ctx.connectionId, batch);
      this.cachedAnalysis.set(ctx.connectionId, analyzeSlowLogPatterns(batch));
      this.lastCacheUpdate.set(ctx.connectionId, now);

      if (!isProxy && this.gaps.idsRestarted(ctx.connectionId, SLOWLOG_CAPTURE, entries, lastSeenId)) {
        const maxIdInBatch = Math.max(...entries.map(e => e.id));
        this.logger.warn(
          `Slowlog ID wraparound detected for ${ctx.connectionName} (lastSeenId: ${lastSeenId}, maxIdInBatch: ${maxIdInBatch}). Resetting tracker.`
        );
        this.lastSeenIds.set(ctx.connectionId, null);
      }

      // Filter out entries we've already seen
      const currentLastSeenId = this.lastSeenIds.get(ctx.connectionId) ?? null;
      const newEntries = isProxy
        ? this.proxyEntries.fresh(ctx.connectionId, 'slowlog', entries)
        : currentLastSeenId !== null
          ? entries.filter(e => e.id > currentLastSeenId)
          : entries;

      // Ids through a proxy repeat across shards and say nothing about holes.
      // With COMMANDLOG, SLOWLOG GET reads the command log's slow type (same
      // ids, same max-len), so the command log poller records the hole. This
      // one takes over only while COMMANDLOG is blocked.
      const recordsGaps =
        !isProxy &&
        !(
          ctx.client.getCapabilities?.().hasCommandLog === true &&
          this.runtimeCapabilityTracker.isAvailable(ctx.connectionId, 'canCommandLog')
        );

      if (newEntries.length === 0) {
        if (!isProxy) this.gaps.completePoll(ctx.connectionId, SLOWLOG_CAPTURE, entries, currentLastSeenId);
        if (!this.externalEntryCounts.has(ctx.connectionId)) {
          this.externalEntryCounts.set(ctx.connectionId, 0);
        }
        this.baselineDue.delete(ctx.connectionId);
        this.logger.debug(`No new slow log entries to save for ${ctx.connectionName}`);
        this.pollClock.set(ctx.connectionId, read.key, SLOWLOG_CAPTURE, Date.now());
        if (recordsGaps) {
          await this.logStates.completePoll(ctx.connectionId, read.key, 'slowlog', received, ctx.client);
        }
        return;
      }

      // Transform to storage format
      const storedEntries: StoredSlowLogEntry[] = newEntries.map(e => ({
        id: e.id,
        timestamp: e.timestamp,
        duration: e.duration,
        command: e.command,
        clientAddress: e.clientAddress || '',
        clientName: e.clientName || '',
        capturedAt: now,
        sourceHost: source.host,
        sourcePort: source.port,
        sourceRunId: isProxy ? proxyEntryRunId(e) : source.runId,
        connectionId: ctx.connectionId,
      }));

      let saved: number;
      // Through a proxy, an entry whose hash has been forgotten (a shard back
      // after more than REMEMBERED other entries) is read as new but is stored
      // already. The external entries are counted by the rows they insert, so
      // it isn't counted twice. They are saved last: if their save fails, the
      // retry inserts and counts them.
      let externalInserted: number | null = null;
      if (isProxy) {
        const ignored = storedEntries.filter((_, i) => this.isIgnoredSlowlogEntry(newEntries[i]));
        const external = storedEntries.filter((_, i) => !this.isIgnoredSlowlogEntry(newEntries[i]));
        saved = ignored.length > 0 ? await this.storage.saveSlowLogEntries(ignored, ctx.connectionId) : 0;
        externalInserted = external.length > 0 ? await this.storage.saveSlowLogEntries(external, ctx.connectionId) : 0;
        saved += externalInserted;
        this.proxyEntries.stored(ctx.connectionId, 'slowlog', newEntries);
      } else {
        saved = await this.storage.saveSlowLogEntries(storedEntries, ctx.connectionId);
      }
      const missed = isProxy ? 0 : this.gaps.completePoll(ctx.connectionId, SLOWLOG_CAPTURE, entries, currentLastSeenId);
      if (missed > 0) {
        this.logger.warn(
          `Slow log of ${ctx.connectionName}: ${missed} entries after id ${currentLastSeenId} were never read (evicted or reset on the server, or not read back by this poll)`
        );
      }

      if (recordsGaps) {
        await recordCaptureGap(this.storage, this.logger, {
          connectionId: ctx.connectionId,
          connectionName: ctx.connectionName,
          logType: 'slowlog',
          lastSeenId: currentLastSeenId,
          entries,
          requested,
          received,
          readServerMaxLen: () => fetchServerMaxLen(ctx.client, LOG_CAPTURE_MAX_LEN_PARAMETER.slowlog),
          previous: this.logStates.previous(ctx.connectionId, read.key, 'slowlog'),
          previousPollAt: this.pollClock.get(ctx.connectionId, read.key, SLOWLOG_CAPTURE),
          intervalMs: this.getIntervalMs(),
          now,
        });
        await this.logStates.completePoll(ctx.connectionId, read.key, 'slowlog', received, ctx.client);
      }

      // Update lastSeenId to the highest ID we've seen
      const maxId = Math.max(...newEntries.map(e => e.id));
      const storedLastSeenId = this.lastSeenIds.get(ctx.connectionId);
      if (storedLastSeenId === null || storedLastSeenId === undefined || maxId > storedLastSeenId) {
        this.lastSeenIds.set(ctx.connectionId, maxId);
      }
      this.pollClock.set(ctx.connectionId, read.key, SLOWLOG_CAPTURE, Date.now());

      // The entries that were never read have no known client. They are
      // assumed to have the same mix as the ones read: a burst is then not
      // capped at the fetch size, and a burst of ignored entries still adds
      // nothing.
      const externalRead =
        externalInserted ?? newEntries.filter((entry) => !this.isIgnoredSlowlogEntry(entry)).length;
      const externalMissed = Math.round((missed * externalRead) / newEntries.length);
      // Published only after the save: a failed first poll, or a failed first
      // poll after a move, must still be that poll when it is retried.
      const baseline = this.baselineDue.delete(ctx.connectionId);
      const previous = this.externalEntryCounts.get(ctx.connectionId) ?? 0;
      this.externalEntryCounts.set(
        ctx.connectionId,
        baseline ? previous : previous + externalRead + externalMissed,
      );

      this.logger.debug(`Saved ${saved} new slow log entries for ${ctx.connectionName} (lastSeenId: ${this.lastSeenIds.get(ctx.connectionId)})`);
    } catch (error) {
      if (this.runtimeCapabilityTracker.recordFailure(ctx.connectionId, 'canSlowLog', error instanceof Error ? error : String(error))) {
        this.logger.warn(`Slow log disabled for ${ctx.connectionName} due to blocked command`);
        return;
      }
      this.logger.error(`Error capturing slow log for ${ctx.connectionName}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      throw error;
    }
  }

  protected onConnectionRemoved(connectionId: string): void {
    this.lastSeenIds.delete(connectionId);
    this.pollClock.forget(connectionId);
    this.logStates.forget(connectionId);
    this.externalEntryCounts.delete(connectionId);
    this.baselineDue.delete(connectionId);
    this.logSources.forget(connectionId);
    this.gaps.forget(connectionId);
    this.proxyEntries.forget(connectionId);
    this.cachedEntries.delete(connectionId);
    this.cachedAnalysis.delete(connectionId);
    this.lastCacheUpdate.delete(connectionId);
    this.logger.debug(`Cleaned up state for removed connection ${connectionId}`);
  }

  // Public methods for querying stored slow log

  async getStoredSlowLog(options?: SlowLogQueryOptions): Promise<StoredSlowLogEntry[]> {
    return this.storage.getSlowLogEntries(options);
  }

  async pruneOldEntries(retentionDays: number = 7, connectionId?: string): Promise<number> {
    const cutoffTimestamp = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
    return this.storage.pruneOldSlowLogEntries(cutoffTimestamp, connectionId);
  }

  // Methods for Prometheus metrics (uses cached data from polling)

  getCachedEntries(connectionId?: string): SlowLogEntry[] {
    if (connectionId) {
      return this.cachedEntries.get(connectionId) || [];
    }
    // Return all cached entries combined if no connectionId
    const all: SlowLogEntry[] = [];
    for (const entries of this.cachedEntries.values()) {
      all.push(...entries);
    }
    return all;
  }

  getCachedAnalysis(connectionId?: string): SlowLogPatternAnalysis | null {
    if (connectionId) {
      return this.cachedAnalysis.get(connectionId) || null;
    }
    // If no connectionId, return analysis for the default connection
    const defaultId = this.connectionRegistry.getDefaultId();
    if (defaultId) {
      return this.cachedAnalysis.get(defaultId) || null;
    }
    return null;
  }

  getLastCacheUpdate(connectionId?: string): number {
    if (connectionId) {
      return this.lastCacheUpdate.get(connectionId) || 0;
    }
    // Return most recent update time if no connectionId
    let mostRecent = 0;
    for (const ts of this.lastCacheUpdate.values()) {
      if (ts > mostRecent) mostRecent = ts;
    }
    return mostRecent;
  }

  async getSlowLogLength(connectionId?: string): Promise<number> {
    const targetId = connectionId || this.connectionRegistry.getDefaultId() || '';
    if (!this.runtimeCapabilityTracker.isAvailable(targetId, 'canSlowLog')) {
      return 0;
    }
    const client = this.connectionRegistry.get(connectionId);
    return client.getSlowLogLength();
  }

  getLostEntries(connectionId: string): ReadonlyMap<string, number> {
    return this.gaps.lostEntries(connectionId);
  }

  getLastSeenId(connectionId?: string): number | null {
    if (connectionId) {
      return this.lastSeenIds.get(connectionId) ?? null;
    }
    // Return lastSeenId for default connection
    const defaultId = this.connectionRegistry.getDefaultId();
    if (defaultId) {
      return this.lastSeenIds.get(defaultId) ?? null;
    }
    return null;
  }

  /**
   * Cumulative count of new slowlog entries that anomaly detection counts.
   * Null until the first completed poll for this connection. It does not
   * restart when the log source moves.
   */
  getExternalEntryCount(connectionId?: string): number | null {
    const id = connectionId || this.connectionRegistry.getDefaultId();
    if (!id || !this.externalEntryCounts.has(id)) return null;
    return this.externalEntryCounts.get(id) ?? null;
  }

  private isIgnoredSlowlogEntry(entry: SlowLogEntry): boolean {
    const name = entry.clientName ?? '';
    if (this.ignoreOwnClients && isBetterDbClientName(name)) return true;
    if (name && this.ignoreClientPrefixes.some((prefix) => name.startsWith(prefix))) return true;
    if (this.ignoreCommands.size === 0) return false;
    // `get` matches GET with any arguments; `cluster|slot-stats` matches only
    // that subcommand.
    const [cmd, sub] = (entry.command ?? []).slice(0, 2).map((part) => part.toLowerCase());
    if (!cmd) return false;
    return (
      this.ignoreCommands.has(cmd) ||
      (sub !== undefined && this.ignoreCommands.has(`${cmd}|${sub}`))
    );
  }
}
