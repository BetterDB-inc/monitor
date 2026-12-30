import { randomUUID } from 'crypto';
import { KV_CACHE_SAMPLE_COUNTER_FIELDS } from './kv-cache-sample-columns';
import { matchesScaleRecommendationSettings, scaleInCreateCooling } from './scale-recommendation-rows';
import type { RawDatabaseHandle, RawDatabaseHandleProvider } from '../raw-database-handle';
import { globMatches } from '../../session-explorer/glob-match';
import {
  approxOtelSpanBytes,
  otelSpanByteCap,
  otelSpanCap,
  otelSpanLowWaterMark,
  OTEL_SPAN_CAP_LOW_WATER_RATIO,
} from '../otel-span-cap';
import {
  StoragePort,
  StoredAclEntry,
  AuditQueryOptions,
  AuditStats,
  StoredClientSnapshot,
  ClientSnapshotQueryOptions,
  ClientCaptureReadBounds,
  ClientCaptureRowCount,
  ClientCaptureSummary,
  ClientTimeSeriesPoint,
  ClientAnalyticsStats,
  StoredAnomalyEvent,
  StoredBulkDeleteAudit,
  BulkDeleteAuditQueryOptions,
  StoredCorrelatedGroup,
  AnomalyEventCursor,
  AnomalyQueryOptions,
  AnomalyScopeFilter,
  IncidentBoundaryQuery,
  StoredIncidentBoundary,
  CorrelatedGroupQueryOptions,
  AnomalyStats,
  KeyPatternSnapshot,
  KeyPatternQueryOptions,
  KeyAnalyticsSummary,
  AppSettings,
  Webhook,
  WebhookDelivery,
  WebhookEventType,
  StoredSlowLogEntry,
  SlowLogQueryOptions,
  StoredCommandLogEntry,
  CommandLogQueryOptions,
  CommandLogType,
  StoredLatencySnapshot,
  LatencySnapshotQueryOptions,
  StoredMemorySnapshot,
  MemorySnapshotQueryOptions,
  StoredLatencyHistogram,
  HotKeyEntry,
  HotKeyQueryOptions,
  DatabaseConnectionConfig,
  StoredCommandStatsSample,
  CommandStatsHistoryQueryOptions,
  StoredLatencyStatsSample,
  StoredReplicationDivergenceWindow,
  ReplicationDivergenceWindowQueryOptions,
  LatencyStatsHistoryQueryOptions,
  StoredAiCacheSample,
  AiCacheHistoryQueryOptions,
  StoredOtelSpan,
  OtelTraceSummary,
  OtelTraceQueryOptions,
  StoredCaptureSession,
  CaptureSessionQueryOptions,
  StoredCaptureChunk,
  CaptureSessionPatch,
  CaptureChunkStats,
  UpdateCaptureSessionOptions,
  StoredCaptureTrigger,
  CaptureTriggerQueryOptions,
  CaptureTriggerPatch,
  CaptureTriggerStatus,
  StoredScheduledCapture,
  ScheduledCaptureQueryOptions,
  ScheduledCapturePatch,
  LogSource,
  WebhookUpdate,
} from '../../common/interfaces/storage-port.interface';
import type {
  AgentToken,
  TokenType,
  VectorIndexSnapshot,
  VectorIndexSnapshotQueryOptions,
  MetricForecastSettings,
  MetricKind,
  StoredCveDataset,
  CveScanResult,
  StoredCacheProposal,
  StoredCacheProposalAudit,
  CreateCacheProposalInput,
  ListCacheProposalsOptions,
  StoredMemoryProposal,
  StoredMemoryProposalAudit,
  CreateMemoryProposalInput,
  ListMemoryProposalsOptions,
  UpdateMemoryProposalStatusInput,
  AppendMemoryProposalAuditInput,
  UpdateProposalStatusInput,
  AppendProposalAuditInput,
} from '@betterdb/shared';
import {
  assertPlacementSteps,
  parsePlacementCursor,
  placementCursor,
  placementPageLimit,
  placementActionToCreate,
  placementEndStamp,
  assertPlacementMove,
  holdsPlacementLocks,
} from './placement-action-rows';
import {
  actionCursor,
  actionEndStamp,
  actionPageLimit,
  assertActionMove,
  assertNewAction,
  parseActionCursor,
} from './action-rows';
import {
  defaultPlacementSettings,
  PLACEMENT_OPEN_STATES,
  PLACEMENT_TERMINAL_STATES,
  ACTION_ID_PREFIX,
  ACTION_OPEN_STATES,
  ACTION_TERMINAL_STATES,
  PROPOSAL_DEFAULT_EXPIRY_MS,
  variantPayloadSchemaFor,
  MEMORY_PROPOSAL_DEFAULT_EXPIRY_MS,
  memoryForgetTargetDiscriminator,
  placementAutoFieldsOf,
} from '@betterdb/shared';
import type { ClientAnalyticsRollup, ClientSnapshotGroupRow } from '@betterdb/shared';
import {
  clientAddrIp,
  foldClientAnalyticsStats,
  summarizeClientCaptures,
  type ClientStatsGroup,
} from './client-analytics-stats';
import { WebhookMemoryRepository } from './repositories/webhook.memory.repository';
import {
  SlowLogMemoryRepository,
  isSameLogEntry,
  matchesLogSource,
} from './repositories/slowlog.memory.repository';
import { InvitationMemoryRepository } from './repositories/invitation.memory.repository';
import type { InvitationRepository } from '../../common/interfaces/invitation-repository.interface';
import { ActivityMemoryRepository } from './repositories/activity.memory.repository';
import { LogCaptureGapMemoryRepository } from './repositories/log-capture-gap.memory.repository';
import type { LogCaptureGapRepository } from '../../common/interfaces/log-capture-gap-repository.interface';
import type { ActivityRepository } from '../../common/interfaces/activity-repository.interface';

import type {
  ClusterNodeLoadSampleQuery,
  StoredScalingReadinessScore,
  ScalingReadinessScoreQuery,
  StoredKvCacheEngine,
  KvCacheRangeQuery,
  KvCacheFootprintQuery,
  KvCacheSampleQuery,
  KvCacheSampleTotals,
  PlacementActionExpect,
  PlacementCreateOptions,
  PlacementRollbackLink,
} from '../../common/interfaces/storage-port.interface';
import type {
  ClusterLoadTotal,
  ClusterNodeLoadSample,
  ScaleEvaluation,
  ScaleRecommendation,
  ScaleRecommendationQuery,
  StoredScaleRecommendationSettings,
  ReadinessBand,
  ReadinessDimension,
  ReadinessDimensionKey,
  ScalingReadinessSettings,
  PlacementPolicy,
  PlacementModeWrite,
  PlacementModeSaved,
  PlacementSettingsWrite,
  PlacementPauseSaved,
  PlacementPauseWrite,
  PlacementAutoPauseWrite,
  PlacementAutoDropWrite,
  PlacementAction,
  PlacementActionListParams,
  PlacementActionPage,
  PlacementActionPatch,
  PlacementActionState,
  PlacementStep,
  PlacementStepPatch,
  PlacementStepClaim,
  PlacementStepClaimHeld,
  PlacementStepState,
  PlacementStepRead,
  Action,
  ActionIgnore,
  ActionListParams,
  ActionMode,
  ActionModeRecord,
  ActionAutoOptIn,
  ActionAutoDrop,
  ActionPage,
  ActionPatch,
  ActionState,
  KvCacheEngineSample,
  KvCacheFootprintSnapshot,
  KvCacheSettings,
  SessionNamespace,
} from '@betterdb/shared';

const NULL_SUB_DISCRIMINATOR = '__betterdb_null__';

function pendingProposalSubDiscriminator(p: {
  proposal_type: string;
  proposal_payload: unknown;
}): string | null {
  const payload = p.proposal_payload as Record<string, unknown> | null | undefined;
  if (p.proposal_type === 'threshold_adjust') {
    const category = payload?.category;
    return typeof category === 'string' ? category : NULL_SUB_DISCRIMINATOR;
  }
  if (p.proposal_type === 'tool_ttl_adjust') {
    const toolName = payload?.tool_name;
    return typeof toolName === 'string' ? toolName : NULL_SUB_DISCRIMINATOR;
  }
  return null;
}

// Index of the first row at or after the timestamp, in rows sorted by timestamp.
function firstAtOrAfter(rows: readonly { timestamp: number }[], timestamp: number): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].timestamp < timestamp) low = mid + 1;
    else high = mid;
  }
  return low;
}

function definedOf<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(structuredClone(patch)).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

export class MemoryAdapter implements StoragePort, RawDatabaseHandleProvider {
  private aclEntries: StoredAclEntry[] = [];
  private clientSnapshots: StoredClientSnapshot[] = [];
  /** Keyed by `${connectionId}:${bucketStart}`. */
  private clientAnalyticsRollups: Map<string, ClientAnalyticsRollup> = new Map();
  private anomalyEvents = new Map<string, StoredAnomalyEvent>();
  /** When each anomaly row was first inserted. A rewrite keeps the original. */
  private anomalySavedAt = new Map<string, number>();
  private bulkDeleteAudits: StoredBulkDeleteAudit[] = [];
  private correlatedGroups: StoredCorrelatedGroup[] = [];
  private incidentBoundaries: StoredIncidentBoundary[] = [];
  private commandLogEntries: StoredCommandLogEntry[] = [];
  private latencySnapshots: StoredLatencySnapshot[] = [];
  private latencyHistograms: StoredLatencyHistogram[] = [];
  private memorySnapshots: StoredMemorySnapshot[] = [];
  private vectorIndexSnapshots: VectorIndexSnapshot[] = [];
  private cveDataset: StoredCveDataset | null = null;
  private cveScanResults: CveScanResult[] = [];
  private metricForecastSettings: Map<string, MetricForecastSettings> = new Map();
  private settings: AppSettings | null = null;
  private readonly MAX_DELIVERIES_PER_WEBHOOK = 1000;
  private readonly webhookRepo = new WebhookMemoryRepository(this.MAX_DELIVERIES_PER_WEBHOOK);
  private readonly slowlogRepo = new SlowLogMemoryRepository();
  private readonly invitationRepo = new InvitationMemoryRepository();
  private readonly activityRepo = new ActivityMemoryRepository();
  private readonly logCaptureGapRepo = new LogCaptureGapMemoryRepository();
  private idCounter = 1;
  private ready: boolean = false;

  async initialize(): Promise<void> {
    this.ready = true;
  }

  getRawDatabaseHandle(): RawDatabaseHandle {
    return { kind: 'memory' };
  }

  async close(): Promise<void> {
    this.aclEntries = [];
    this.clientSnapshots = [];
    this.clientAnalyticsRollups.clear();
    this.ready = false;
  }

  isReady(): boolean {
    return this.ready;
  }

  async saveAclEntries(entries: StoredAclEntry[], connectionId: string): Promise<number> {
    for (const entry of entries) {
      // Check for duplicates based on unique constraint (including connectionId)
      const existingIndex = this.aclEntries.findIndex(
        (e) =>
          e.timestampCreated === entry.timestampCreated &&
          e.username === entry.username &&
          e.object === entry.object &&
          e.reason === entry.reason &&
          e.sourceHost === entry.sourceHost &&
          e.sourcePort === entry.sourcePort &&
          e.connectionId === connectionId,
      );

      if (existingIndex >= 0) {
        // Update existing entry
        this.aclEntries[existingIndex] = {
          ...this.aclEntries[existingIndex],
          count: entry.count,
          ageSeconds: entry.ageSeconds,
          clientInfo: entry.clientInfo,
          timestampLastUpdated: entry.timestampLastUpdated,
          capturedAt: entry.capturedAt,
        };
      } else {
        // Add new entry with connectionId
        this.aclEntries.push({ ...entry, id: this.idCounter++, connectionId });
      }
    }
    return entries.length;
  }

  async getAclEntries(options: AuditQueryOptions = {}): Promise<StoredAclEntry[]> {
    let filtered = [...this.aclEntries];

    if (options.connectionId) {
      filtered = filtered.filter((e) => e.connectionId === options.connectionId);
    }

    if (options.username) {
      filtered = filtered.filter((e) => e.username === options.username);
    }

    if (options.reason) {
      filtered = filtered.filter((e) => e.reason === options.reason);
    }

    if (options.startTime) {
      filtered = filtered.filter((e) => e.capturedAt >= options.startTime!);
    }

    if (options.endTime) {
      filtered = filtered.filter((e) => e.capturedAt <= options.endTime!);
    }

    // Sort by captured_at DESC, id DESC
    filtered.sort((a, b) => {
      if (b.capturedAt !== a.capturedAt) {
        return b.capturedAt - a.capturedAt;
      }
      return (b.id || 0) - (a.id || 0);
    });

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    return filtered.slice(offset, offset + limit);
  }

  async getAuditStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AuditStats> {
    let filtered = [...this.aclEntries];

    if (connectionId) {
      filtered = filtered.filter((e) => e.connectionId === connectionId);
    }

    if (startTime) {
      filtered = filtered.filter((e) => e.capturedAt >= startTime);
    }

    if (endTime) {
      filtered = filtered.filter((e) => e.capturedAt <= endTime);
    }

    const entriesByReason: Record<string, number> = {};
    const entriesByUser: Record<string, number> = {};
    const uniqueUsers = new Set<string>();

    for (const entry of filtered) {
      entriesByReason[entry.reason] = (entriesByReason[entry.reason] || 0) + 1;
      entriesByUser[entry.username] = (entriesByUser[entry.username] || 0) + 1;
      uniqueUsers.add(entry.username);
    }

    let timeRange = null;
    if (filtered.length > 0) {
      const timestamps = filtered.map((e) => e.capturedAt).sort((a, b) => a - b);
      timeRange = {
        earliest: timestamps[0],
        latest: timestamps[timestamps.length - 1],
      };
    }

    return {
      totalEntries: filtered.length,
      uniqueUsers: uniqueUsers.size,
      entriesByReason,
      entriesByUser,
      timeRange,
    };
  }

  async pruneOldEntries(olderThanSeconds: number, connectionId?: string): Promise<number> {
    const before = this.aclEntries.length;
    if (connectionId) {
      this.aclEntries = this.aclEntries.filter(
        (e) => e.capturedAt >= olderThanSeconds || e.connectionId !== connectionId,
      );
    } else {
      this.aclEntries = this.aclEntries.filter((e) => e.capturedAt >= olderThanSeconds);
    }
    return before - this.aclEntries.length;
  }

  async saveClientSnapshot(clients: StoredClientSnapshot[], connectionId: string): Promise<number> {
    for (const client of clients) {
      this.clientSnapshots.push({ ...client, id: this.idCounter++, connectionId });
    }
    return clients.length;
  }

  async getClientSnapshots(
    options: ClientSnapshotQueryOptions = {},
  ): Promise<StoredClientSnapshot[]> {
    let filtered = [...this.clientSnapshots];

    if (options.connectionId) {
      filtered = filtered.filter((c) => c.connectionId === options.connectionId);
    }

    if (options.clientName) {
      filtered = filtered.filter((c) => c.name === options.clientName);
    }

    if (options.user) {
      filtered = filtered.filter((c) => c.user === options.user);
    }

    if (options.addr) {
      if (options.addr.includes('%')) {
        // `%` is the only wildcard; everything else is escaped so it stays literal.
        // A linear-time glob (not a `.*` regex) so runs like `%a%a%a…` can't backtrack.
        const pattern = `*${options.addr
          .split('%')
          .map((part) => part.replace(/[*?[\\]/g, '\\$&'))
          .join('*')}*`;
        filtered = filtered.filter((c) => globMatches(pattern, c.addr));
      } else {
        filtered = filtered.filter((c) => c.addr === options.addr);
      }
    }

    if (options.startTime) {
      filtered = filtered.filter((c) => c.capturedAt >= options.startTime!);
    }

    if (options.endTime) {
      filtered = filtered.filter((c) => c.capturedAt <= options.endTime!);
    }

    // Sort by captured_at DESC, id DESC
    filtered.sort((a, b) => {
      if (b.capturedAt !== a.capturedAt) {
        return b.capturedAt - a.capturedAt;
      }
      return (b.id || 0) - (a.id || 0);
    });

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    return filtered.slice(offset, offset + limit);
  }

  async getClientCaptureSummary(
    connectionId: string,
    since: number,
    until: number,
    bounds: ClientCaptureReadBounds,
  ): Promise<ClientCaptureSummary> {
    const rows = this.clientSnapshots.filter(
      (snapshot) =>
        snapshot.connectionId === connectionId &&
        snapshot.capturedAt >= since &&
        snapshot.capturedAt <= until &&
        (snapshot.capturedAt < bounds.skipFrom || snapshot.capturedAt >= bounds.skipTo) &&
        !/[SM]/.test(snapshot.flags),
    );
    if (rows.length > bounds.maxRows) return { captures: [], connections: [], truncated: true };
    return summarizeClientCaptures(rows);
  }

  async getClientCaptureRowCounts(
    connectionId: string,
    since: number,
    until: number,
    skip: Pick<ClientCaptureReadBounds, 'skipFrom' | 'skipTo'>,
  ): Promise<ClientCaptureRowCount[]> {
    const counts = new Map<number, number>();
    for (const { connectionId: id, capturedAt } of this.clientSnapshots) {
      if (id !== connectionId || capturedAt < since || capturedAt > until) continue;
      if (capturedAt >= skip.skipFrom && capturedAt < skip.skipTo) continue;
      counts.set(capturedAt, (counts.get(capturedAt) ?? 0) + 1);
    }
    return [...counts]
      .sort(([a], [b]) => a - b)
      .map(([capturedAt, rows]) => ({ capturedAt, rows }));
  }

  async getClientTimeSeries(
    startTime: number,
    endTime: number,
    bucketSizeMs: number = 60000,
    connectionId?: string,
  ): Promise<ClientTimeSeriesPoint[]> {
    let filtered = this.clientSnapshots.filter(
      (c) => c.capturedAt >= startTime && c.capturedAt <= endTime,
    );
    if (connectionId) {
      filtered = filtered.filter((c) => c.connectionId === connectionId);
    }

    const pointsMap = new Map<number, ClientTimeSeriesPoint>();

    for (const client of filtered) {
      const bucketTime = Math.floor(client.capturedAt / bucketSizeMs) * bucketSizeMs;

      if (!pointsMap.has(bucketTime)) {
        pointsMap.set(bucketTime, {
          timestamp: bucketTime,
          totalConnections: 0,
          byName: {},
          byUser: {},
          byAddr: {},
        });
      }

      const point = pointsMap.get(bucketTime)!;
      point.totalConnections += 1;

      if (client.name) {
        point.byName[client.name] = (point.byName[client.name] || 0) + 1;
      }
      if (client.user) {
        point.byUser[client.user] = (point.byUser[client.user] || 0) + 1;
      }
      const ip = clientAddrIp(client.addr);
      point.byAddr[ip] = (point.byAddr[ip] || 0) + 1;
    }

    return Array.from(pointsMap.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  async getClientAnalyticsStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsStats> {
    const groups = new Map<string, ClientStatsGroup>();
    const ips = new Set<string>();
    for (const c of this.clientSnapshots) {
      if (connectionId && c.connectionId !== connectionId) continue;
      if (startTime && c.capturedAt < startTime) continue;
      if (endTime && c.capturedAt > endTime) continue;
      const name = c.name || '';
      const user = c.user || '';
      const key = JSON.stringify([c.capturedAt, user, name]);
      let group = groups.get(key);
      if (!group) {
        group = { capturedAt: c.capturedAt, name, user, count: 0, ageSum: 0 };
        groups.set(key, group);
      }
      group.count += 1;
      group.ageSum += c.age;
      ips.add(clientAddrIp(c.addr));
    }
    return foldClientAnalyticsStats(groups.values(), ips.size);
  }

  async getClientConnectionHistory(
    identifier: { name?: string; user?: string; addr?: string },
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<StoredClientSnapshot[]> {
    let filtered = [...this.clientSnapshots];

    if (connectionId) {
      filtered = filtered.filter((c) => c.connectionId === connectionId);
    }

    if (identifier.name) {
      filtered = filtered.filter((c) => c.name === identifier.name);
    }

    if (identifier.user) {
      filtered = filtered.filter((c) => c.user === identifier.user);
    }

    if (identifier.addr) {
      filtered = filtered.filter((c) => c.addr === identifier.addr);
    }

    if (startTime) {
      filtered = filtered.filter((c) => c.capturedAt >= startTime);
    }

    if (endTime) {
      filtered = filtered.filter((c) => c.capturedAt <= endTime);
    }

    // Sort by captured_at ASC
    return filtered.sort((a, b) => a.capturedAt - b.capturedAt);
  }

  async pruneOldClientSnapshots(
    olderThanTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.clientSnapshots.length;
    if (connectionId) {
      this.clientSnapshots = this.clientSnapshots.filter(
        (c) => c.capturedAt >= olderThanTimestamp || c.connectionId !== connectionId,
      );
    } else {
      this.clientSnapshots = this.clientSnapshots.filter((c) => c.capturedAt >= olderThanTimestamp);
    }
    return before - this.clientSnapshots.length;
  }

  async getClientSnapshotBounds(
    connectionId: string,
  ): Promise<{ earliest: number; latest: number } | null> {
    let earliest = Infinity;
    let latest = -Infinity;
    for (const c of this.clientSnapshots) {
      if (c.connectionId !== connectionId) continue;
      if (c.capturedAt < earliest) earliest = c.capturedAt;
      if (c.capturedAt > latest) latest = c.capturedAt;
    }
    return earliest === Infinity ? null : { earliest, latest };
  }

  async getClientSnapshotNextCapturedAt(
    connectionId: string,
    afterExclusive: number,
  ): Promise<number | null> {
    let next = Infinity;
    for (const c of this.clientSnapshots) {
      if (c.connectionId === connectionId && c.capturedAt > afterExclusive && c.capturedAt < next) {
        next = c.capturedAt;
      }
    }
    return next === Infinity ? null : next;
  }

  async getClientSnapshotGroups(
    connectionId: string,
    startExclusive: number,
    endInclusive: number,
  ): Promise<ClientSnapshotGroupRow[]> {
    const groups = new Map<string, ClientSnapshotGroupRow>();
    for (const c of this.clientSnapshots) {
      if (c.connectionId !== connectionId) continue;
      if (c.capturedAt <= startExclusive || c.capturedAt > endInclusive) continue;
      const name = c.name || '';
      const user = c.user || '';
      const ip = clientAddrIp(c.addr);
      const key = JSON.stringify([c.capturedAt, name, user, ip]);
      let group = groups.get(key);
      if (!group) {
        group = { capturedAt: c.capturedAt, name, user, ip, count: 0, ageSum: 0 };
        groups.set(key, group);
      }
      group.count += 1;
      group.ageSum += c.age;
    }
    const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    return Array.from(groups.values()).sort(
      (a, b) =>
        a.capturedAt - b.capturedAt ||
        cmp(a.name, b.name) ||
        cmp(a.user, b.user) ||
        cmp(a.ip, b.ip),
    );
  }

  async upsertClientAnalyticsRollups(rollups: ClientAnalyticsRollup[]): Promise<void> {
    for (const rollup of rollups) {
      this.clientAnalyticsRollups.set(
        `${rollup.connectionId}:${rollup.bucketStart}`,
        structuredClone(rollup),
      );
    }
  }

  async getClientAnalyticsRollups(
    startBucket: number,
    endBucket: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsRollup[]> {
    const result: ClientAnalyticsRollup[] = [];
    for (const rollup of this.clientAnalyticsRollups.values()) {
      if (connectionId && rollup.connectionId !== connectionId) continue;
      if (rollup.bucketStart < startBucket || rollup.bucketStart > endBucket) continue;
      result.push(structuredClone(rollup));
    }
    return result.sort(
      (a, b) =>
        a.bucketStart - b.bucketStart ||
        (a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0),
    );
  }

  async getClientAnalyticsRollupWatermark(connectionId: string): Promise<number | null> {
    let max: number | null = null;
    for (const rollup of this.clientAnalyticsRollups.values()) {
      if (rollup.connectionId !== connectionId) continue;
      if (max === null || rollup.lastCapturedAt > max) max = rollup.lastCapturedAt;
    }
    return max;
  }

  async getClientAnalyticsRollupFloor(connectionId: string): Promise<number | null> {
    let min: number | null = null;
    for (const rollup of this.clientAnalyticsRollups.values()) {
      if (rollup.connectionId !== connectionId) continue;
      if (min === null || rollup.bucketStart < min) min = rollup.bucketStart;
    }
    return min;
  }

  async getClientAnalyticsRollupPeak(
    connectionId: string,
    sinceBucket: number,
  ): Promise<{ peak: number; capturedAt: number } | null> {
    let best: { peak: number; capturedAt: number } | null = null;
    for (const rollup of this.clientAnalyticsRollups.values()) {
      if (rollup.connectionId !== connectionId || rollup.bucketStart < sinceBucket) continue;
      if (
        best === null ||
        rollup.peakConnections > best.peak ||
        (rollup.peakConnections === best.peak && rollup.peakCapturedAt < best.capturedAt)
      ) {
        best = { peak: rollup.peakConnections, capturedAt: rollup.peakCapturedAt };
      }
    }
    return best;
  }

  async pruneOldClientAnalyticsRollups(
    olderThanBucketStart: number,
    connectionId?: string,
  ): Promise<number> {
    let deleted = 0;
    for (const [key, rollup] of this.clientAnalyticsRollups) {
      if (connectionId && rollup.connectionId !== connectionId) continue;
      if (rollup.bucketStart < olderThanBucketStart) {
        this.clientAnalyticsRollups.delete(key);
        deleted++;
      }
    }
    return deleted;
  }

  async isClientSnapshotIndexReady(): Promise<boolean> {
    return true;
  }

  async saveAnomalyEvent(event: StoredAnomalyEvent, connectionId: string): Promise<string> {
    this.upsertAnomalyEvent({ ...event, connectionId });
    return event.id;
  }

  async saveAnomalyEventIfNoneOpen(
    event: StoredAnomalyEvent,
    connectionId: string,
  ): Promise<boolean> {
    const open = [...this.anomalyEvents.values()].some(
      (each) =>
        event.dedupeKey !== undefined &&
        each.connectionId === connectionId &&
        each.dedupeKey === event.dedupeKey &&
        !each.resolved,
    );
    if (open) return false;
    this.upsertAnomalyEvent({ ...event, connectionId });
    return true;
  }

  private upsertAnomalyEvent(event: StoredAnomalyEvent): void {
    const existing = this.anomalyEvents.get(event.id);
    if (!existing) {
      this.anomalyEvents.set(event.id, event);
      this.anomalySavedAt.set(event.id, Date.now());
      return;
    }
    this.anomalyEvents.set(event.id, {
      ...existing,
      message: event.message ?? existing.message,
      correlationId: event.correlationId ?? existing.correlationId,
      relatedMetrics: event.relatedMetrics ?? existing.relatedMetrics,
      replicaAddr: event.replicaAddr ?? existing.replicaAddr,
      nodeAddr: event.nodeAddr ?? existing.nodeAddr,
      node: existing.node ?? event.node,
      dedupeKey: event.dedupeKey ?? existing.dedupeKey,
      commands: existing.commands ?? event.commands,
      eventSequence: existing.eventSequence ?? event.eventSequence,
      kind: existing.kind ?? event.kind,
      retryTrigger: existing.retryTrigger ?? event.retryTrigger,
      fleetEpisodeId: existing.fleetEpisodeId ?? event.fleetEpisodeId,
      clusterWide: event.clusterWide ?? existing.clusterWide,
      affectedConnections: event.affectedConnections ?? existing.affectedConnections,
      scopeConnections: event.scopeConnections ?? existing.scopeConnections,
      fleetJoinedLate: existing.fleetJoinedLate ?? event.fleetJoinedLate,
      resolved: existing.resolved || event.resolved,
      resolvedAt: existing.resolvedAt ?? event.resolvedAt,
      durationMs: existing.durationMs ?? event.durationMs,
      scopeId: existing.scopeId ?? event.scopeId,
    });
  }

  async saveBulkDeleteAudit(record: StoredBulkDeleteAudit): Promise<string> {
    // Upsert by id so a running record can be finalized in place.
    const idx = this.bulkDeleteAudits.findIndex((r) => r.id === record.id);
    if (idx >= 0) this.bulkDeleteAudits[idx] = { ...record };
    else this.bulkDeleteAudits.push({ ...record });
    return record.id;
  }

  async getBulkDeleteAudits(
    options: BulkDeleteAuditQueryOptions = {},
  ): Promise<StoredBulkDeleteAudit[]> {
    let filtered = [...this.bulkDeleteAudits];
    if (options.connectionId)
      filtered = filtered.filter((r) => r.connectionId === options.connectionId);
    if (options.startTime) filtered = filtered.filter((r) => r.timestamp >= options.startTime!);
    if (options.endTime) filtered = filtered.filter((r) => r.timestamp <= options.endTime!);
    return filtered.sort((a, b) => b.timestamp - a.timestamp).slice(0, options.limit ?? 100);
  }

  async markInterruptedBulkDeleteRuns(error: string, completedAt: number): Promise<number> {
    let updated = 0;
    for (const record of this.bulkDeleteAudits) {
      if (record.status === 'running') {
        record.status = 'failed';
        record.error = error;
        record.completedAt = completedAt;
        updated += 1;
      }
    }
    return updated;
  }

  async saveAnomalyEvents(events: StoredAnomalyEvent[], connectionId: string): Promise<number> {
    for (const event of events) {
      this.upsertAnomalyEvent({ ...event, connectionId });
    }
    return events.length;
  }

  async getAnomalyEvents(options: AnomalyQueryOptions = {}): Promise<StoredAnomalyEvent[]> {
    let filtered = [...this.anomalyEvents.values()];

    if (options.connectionId) {
      const connectionId = options.connectionId;
      const about = options.aboutNode;
      filtered = filtered.filter(
        (e) =>
          e.connectionId === connectionId ||
          (about !== undefined &&
            e.connectionId !== undefined &&
            about.connectionIds.includes(e.connectionId) &&
            e.node?.nodeId === about.nodeId),
      );
    }
    if (options.startTime) filtered = filtered.filter((e) => e.timestamp >= options.startTime!);
    if (options.endTime) filtered = filtered.filter((e) => e.timestamp <= options.endTime!);
    if (options.savedAfter !== undefined) {
      const savedAfter = options.savedAfter;
      filtered = filtered.filter((e) => {
        const savedAt = this.anomalySavedAt.get(e.id);
        return savedAt === undefined || savedAt >= savedAfter;
      });
    }
    if (options.severity) filtered = filtered.filter((e) => e.severity === options.severity);
    if (options.metricType) filtered = filtered.filter((e) => e.metricType === options.metricType);
    if (options.resolved !== undefined)
      filtered = filtered.filter((e) => e.resolved === options.resolved);
    if (options.scope) filtered = filtered.filter(this.inScope(options.scope));
    if (options.nodeAddr !== undefined) {
      const nodeAddr = options.nodeAddr ?? '';
      filtered = filtered.filter((e) => (e.nodeAddr ?? '') === nodeAddr);
    }
    if (options.commands !== undefined) {
      const commands = options.commands;
      filtered = filtered.filter((e) => {
        const stored = e.commands ?? [];
        return stored.length === commands.length && stored.every((c, i) => c === commands[i]);
      });
    }
    if (options.dedupeKeys) {
      const keys = new Set(options.dedupeKeys);
      filtered = filtered.filter((e) => e.dedupeKey !== undefined && keys.has(e.dedupeKey));
    }
    if (options.excludeFleetMembers) filtered = filtered.filter((e) => !e.fleetEpisodeId);
    if (options.fleetEpisodeId) {
      const episode = options.fleetEpisodeId;
      filtered = filtered.filter((e) => e.id === episode || e.fleetEpisodeId === episode);
    }

    const direction = options.order === 'asc' ? 1 : -1;
    const compare = (a: AnomalyEventCursor, b: AnomalyEventCursor) =>
      direction * (a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const { after } = options;
    if (after) filtered = filtered.filter((e) => compare(e, after) > 0);

    return filtered
      .sort(compare)
      .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100));
  }

  async getAnomalyStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AnomalyStats> {
    let filtered = [...this.anomalyEvents.values()];
    if (connectionId) filtered = filtered.filter((e) => e.connectionId === connectionId);
    if (startTime) filtered = filtered.filter((e) => e.timestamp >= startTime);
    if (endTime) filtered = filtered.filter((e) => e.timestamp <= endTime);

    const bySeverity: Record<string, number> = {};
    const byMetric: Record<string, number> = {};

    for (const e of filtered) {
      bySeverity[e.severity] = (bySeverity[e.severity] ?? 0) + 1;
      byMetric[e.metricType] = (byMetric[e.metricType] ?? 0) + 1;
    }

    return {
      totalEvents: filtered.length,
      bySeverity,
      byMetric,
      byPattern: {},
      unresolvedCount: filtered.filter((e) => !e.resolved).length,
    };
  }

  async resolveAnomaly(id: string, resolvedAt: number): Promise<boolean> {
    const event = this.anomalyEvents.get(id);
    if (!event) return false; // no such anomaly
    if (!event.resolved) {
      event.resolved = true;
      event.resolvedAt = resolvedAt;
      event.durationMs = resolvedAt - event.timestamp;
    }
    // Idempotent: report success whether we just resolved it or it was already resolved.
    return true;
  }

  async resolveOpenAnomaly(id: string, resolvedAt: number): Promise<boolean> {
    const event = this.anomalyEvents.get(id);
    if (!event || event.resolved) return false;
    event.resolved = true;
    event.resolvedAt = resolvedAt;
    event.durationMs = resolvedAt - event.timestamp;
    return true;
  }

  async pruneOldAnomalyEvents(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.anomalyEvents.size;
    for (const event of this.anomalyEvents.values()) {
      if (event.timestamp >= cutoffTimestamp) continue;
      if (!connectionId || event.connectionId === connectionId) {
        this.anomalyEvents.delete(event.id);
        this.anomalySavedAt.delete(event.id);
      }
    }
    return before - this.anomalyEvents.size;
  }

  async saveCorrelatedGroup(group: StoredCorrelatedGroup, connectionId: string): Promise<string> {
    const existing = this.correlatedGroups.findIndex(
      (g) => g.correlationId === group.correlationId && g.connectionId === connectionId,
    );
    if (existing >= 0) {
      const scopeId = this.correlatedGroups[existing].scopeId ?? group.scopeId;
      this.correlatedGroups[existing] = { ...group, connectionId, scopeId };
    } else {
      this.correlatedGroups.push({ ...group, connectionId });
    }
    return group.correlationId;
  }

  async getCorrelatedGroups(
    options: CorrelatedGroupQueryOptions = {},
  ): Promise<StoredCorrelatedGroup[]> {
    let filtered = [...this.correlatedGroups];

    if (options.connectionId)
      filtered = filtered.filter((g) => g.connectionId === options.connectionId);
    if (options.startTime) filtered = filtered.filter((g) => g.timestamp >= options.startTime!);
    if (options.endTime) filtered = filtered.filter((g) => g.timestamp <= options.endTime!);
    if (options.severity) filtered = filtered.filter((g) => g.severity === options.severity);
    if (options.pattern) filtered = filtered.filter((g) => g.pattern === options.pattern);
    if (options.scope) filtered = filtered.filter(this.inScope(options.scope));
    if (options.patterns) {
      const patterns = new Set(options.patterns);
      filtered = filtered.filter((g) => patterns.has(g.pattern));
    }
    if (options.involvingConnectionId) {
      const caller = options.involvingConnectionId;
      const involved = new Set(
        [...this.anomalyEvents.values()]
          .filter((e) => e.connectionId === caller)
          .map((e) => e.correlationId),
      );
      filtered = filtered.filter(
        (g) => g.connectionId === caller || involved.has(g.correlationId),
      );
    }

    return filtered
      .sort(
        (a, b) =>
          b.timestamp - a.timestamp ||
          (a.correlationId < b.correlationId ? 1 : a.correlationId > b.correlationId ? -1 : 0),
      )
      .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 50));
  }

  private inScope(scope: AnomalyScopeFilter) {
    const members = new Set(scope.connectionIds);
    return (row: { scopeId?: string; connectionId?: string }) =>
      row.scopeId === scope.id || (row.connectionId !== undefined && members.has(row.connectionId));
  }

  async getCorrelatedGroupMembers(
    correlationIds: string[],
    anomalyIds: string[],
    maxPerGroup: number,
    maxRows: number,
  ): Promise<StoredAnomalyEvent[]> {
    const groups = new Set(correlationIds);
    const ids = new Set(anomalyIds);
    const seenPerGroup = new Map<string, number>();
    return [...this.anomalyEvents.values()]
      .filter((e) => (e.correlationId && groups.has(e.correlationId)) || ids.has(e.id))
      .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .filter((e) => {
        const group = e.correlationId ?? e.id;
        const seen = (seenPerGroup.get(group) ?? 0) + 1;
        seenPerGroup.set(group, seen);
        return seen <= maxPerGroup;
      })
      .slice(0, maxRows)
      .reverse();
  }

  async saveIncidentBoundaries(boundaries: StoredIncidentBoundary[]): Promise<number> {
    let saved = 0;
    for (const boundary of boundaries) {
      const exists = this.incidentBoundaries.some(
        (b) =>
          b.scopeId === boundary.scopeId &&
          b.startedAt === boundary.startedAt &&
          b.anomalyId === boundary.anomalyId,
      );
      if (exists) continue;
      this.incidentBoundaries.push({
        scopeId: boundary.scopeId,
        startedAt: boundary.startedAt,
        anomalyId: boundary.anomalyId,
      });
      saved += 1;
    }
    return saved;
  }

  async getIncidentBoundaries(query: IncidentBoundaryQuery): Promise<StoredIncidentBoundary[]> {
    const scopes = query.scopeIds && new Set(query.scopeIds);
    const inScope = this.incidentBoundaries.filter((b) => !scopes || scopes.has(b.scopeId));
    const latestBefore = new Map<string, number>();
    for (const b of inScope) {
      if (b.startedAt >= query.startTime) continue;
      latestBefore.set(b.scopeId, Math.max(latestBefore.get(b.scopeId) ?? 0, b.startedAt));
    }
    return inScope
      .filter(
        (b) =>
          latestBefore.get(b.scopeId) === b.startedAt ||
          (b.startedAt >= query.startTime && (!query.endTime || b.startedAt <= query.endTime)),
      )
      .sort(
        (a, b) =>
          a.startedAt - b.startedAt || (a.anomalyId < b.anomalyId ? -1 : a.anomalyId > b.anomalyId ? 1 : 0),
      )
      .map((b) => {
        const anchor = this.anomalyEvents.get(b.anomalyId);
        return anchor
          ? { ...b, metricType: anchor.metricType, connectionId: anchor.connectionId }
          : { ...b };
      });
  }

  async pruneOldIncidentBoundaries(cutoffTimestamp: number): Promise<number> {
    const before = this.incidentBoundaries.length;
    this.incidentBoundaries = this.incidentBoundaries.filter((b) => b.startedAt >= cutoffTimestamp);
    return before - this.incidentBoundaries.length;
  }

  async pruneOldCorrelatedGroups(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.correlatedGroups.length;
    if (connectionId) {
      this.correlatedGroups = this.correlatedGroups.filter(
        (g) => g.timestamp >= cutoffTimestamp || g.connectionId !== connectionId,
      );
    } else {
      this.correlatedGroups = this.correlatedGroups.filter((g) => g.timestamp >= cutoffTimestamp);
    }
    return before - this.correlatedGroups.length;
  }

  async saveKeyPatternSnapshots(
    _snapshots: KeyPatternSnapshot[],
    _connectionId: string,
  ): Promise<number> {
    throw new Error('Key analytics not supported in memory adapter');
  }

  async getKeyPatternSnapshots(_options?: KeyPatternQueryOptions): Promise<KeyPatternSnapshot[]> {
    throw new Error('Key analytics not supported in memory adapter');
  }

  async getKeyAnalyticsSummary(
    _startTime?: number,
    _endTime?: number,
    _connectionId?: string,
  ): Promise<KeyAnalyticsSummary | null> {
    throw new Error('Key analytics not supported in memory adapter');
  }

  async getKeyPatternTrends(
    _pattern: string,
    _startTime: number,
    _endTime: number,
    _connectionId?: string,
  ): Promise<
    Array<{
      timestamp: number;
      keyCount: number;
      memoryBytes: number;
      staleCount: number;
    }>
  > {
    throw new Error('Key analytics not supported in memory adapter');
  }

  async pruneOldKeyPatternSnapshots(
    _cutoffTimestamp: number,
    _connectionId?: string,
  ): Promise<number> {
    // Nothing is ever stored here, so there is nothing to prune. Returning 0
    // (instead of throwing like the read/write paths) keeps the retention
    // sweep from logging an error on every pass with the memory backend.
    return 0;
  }

  async getKeyAnalyticsDatabases(_connectionId?: string): Promise<number[]> {
    // Nothing is ever stored here, so no databases have analytics data.
    return [];
  }

  async saveHotKeys(_entries: HotKeyEntry[], _connectionId: string): Promise<number> {
    throw new Error('Hot key stats not supported in memory adapter');
  }

  async getHotKeys(_options?: HotKeyQueryOptions): Promise<HotKeyEntry[]> {
    throw new Error('Hot key stats not supported in memory adapter');
  }

  async getHotKeyDatabases(_connectionId?: string): Promise<number[]> {
    // Nothing is ever stored here, so no databases have hot-key data.
    return [];
  }

  async pruneOldHotKeys(_cutoffTimestamp: number, _connectionId?: string): Promise<number> {
    // Nothing is ever stored here, so there is nothing to prune. Returning 0
    // (instead of throwing like the read/write paths) keeps the retention
    // sweep from logging an error on every pass with the memory backend.
    return 0;
  }

  async getSettings(): Promise<AppSettings | null> {
    return this.settings ? { ...this.settings } : null;
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const now = Date.now();
    this.settings = {
      ...settings,
      id: 1,
      updatedAt: now,
      createdAt: this.settings?.createdAt ?? now,
    };
    return { ...this.settings };
  }

  async updateSettings(updates: Partial<AppSettings>): Promise<AppSettings> {
    if (!this.settings) {
      throw new Error('Settings not found. Initialize settings first.');
    }

    // Only update valid settings fields, ignore any extra fields
    const validUpdates: Partial<AppSettings> = {};
    if (updates.auditPollIntervalMs !== undefined) {
      validUpdates.auditPollIntervalMs = updates.auditPollIntervalMs;
    }
    if (updates.clientAnalyticsPollIntervalMs !== undefined) {
      validUpdates.clientAnalyticsPollIntervalMs = updates.clientAnalyticsPollIntervalMs;
    }
    if (updates.anomalyPollIntervalMs !== undefined) {
      validUpdates.anomalyPollIntervalMs = updates.anomalyPollIntervalMs;
    }
    if (updates.anomalyCacheTtlMs !== undefined) {
      validUpdates.anomalyCacheTtlMs = updates.anomalyCacheTtlMs;
    }
    if (updates.anomalyPrometheusIntervalMs !== undefined) {
      validUpdates.anomalyPrometheusIntervalMs = updates.anomalyPrometheusIntervalMs;
    }
    if (updates.metricForecastingEnabled !== undefined) {
      validUpdates.metricForecastingEnabled = updates.metricForecastingEnabled;
    }
    if (updates.metricForecastingDefaultRollingWindowMs !== undefined) {
      validUpdates.metricForecastingDefaultRollingWindowMs =
        updates.metricForecastingDefaultRollingWindowMs;
    }
    if (updates.metricForecastingDefaultAlertThresholdMs !== undefined) {
      validUpdates.metricForecastingDefaultAlertThresholdMs =
        updates.metricForecastingDefaultAlertThresholdMs;
    }
    if (updates.inferenceSlaConfig !== undefined) {
      validUpdates.inferenceSlaConfig = updates.inferenceSlaConfig;
    }
    if (updates.anomalyDetectorConfig !== undefined) {
      validUpdates.anomalyDetectorConfig = updates.anomalyDetectorConfig;
    }
    if (updates.localRetentionDays !== undefined) {
      validUpdates.localRetentionDays = updates.localRetentionDays;
    }

    this.settings = {
      ...this.settings,
      ...validUpdates,
      updatedAt: Date.now(),
    };
    return { ...this.settings };
  }

  async createWebhook(webhook: Omit<Webhook, 'id' | 'createdAt' | 'updatedAt'>): Promise<Webhook> {
    return this.webhookRepo.createWebhook(webhook);
  }

  async getWebhook(id: string): Promise<Webhook | null> {
    return this.webhookRepo.getWebhook(id);
  }

  async getWebhooksByInstance(connectionId?: string): Promise<Webhook[]> {
    return this.webhookRepo.getWebhooksByInstance(connectionId);
  }

  async getWebhooksByEvent(event: WebhookEventType, connectionId?: string): Promise<Webhook[]> {
    return this.webhookRepo.getWebhooksByEvent(event, connectionId);
  }

  async getScopedWebhooksByEvent(event: WebhookEventType): Promise<Webhook[]> {
    return this.webhookRepo.getScopedWebhooksByEvent(event);
  }

  async updateWebhook(
    id: string,
    updates: WebhookUpdate,
  ): Promise<Webhook | null> {
    return this.webhookRepo.updateWebhook(id, updates);
  }

  async deleteWebhook(id: string): Promise<boolean> {
    return this.webhookRepo.deleteWebhook(id);
  }

  async createDelivery(
    delivery: Omit<WebhookDelivery, 'id' | 'createdAt'>,
  ): Promise<WebhookDelivery> {
    return this.webhookRepo.createDelivery(delivery);
  }

  async getDelivery(id: string): Promise<WebhookDelivery | null> {
    return this.webhookRepo.getDelivery(id);
  }

  async getDeliveriesByWebhook(
    webhookId: string,
    limit: number = 50,
    offset: number = 0,
  ): Promise<WebhookDelivery[]> {
    return this.webhookRepo.getDeliveriesByWebhook(webhookId, limit, offset);
  }

  async updateDelivery(
    id: string,
    updates: Partial<Omit<WebhookDelivery, 'id' | 'webhookId' | 'createdAt'>>,
  ): Promise<boolean> {
    return this.webhookRepo.updateDelivery(id, updates);
  }

  async getRetriableDeliveries(
    limit: number = 100,
    connectionId?: string,
  ): Promise<WebhookDelivery[]> {
    return this.webhookRepo.getRetriableDeliveries(limit, connectionId);
  }

  async pruneOldDeliveries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    return this.webhookRepo.pruneOldDeliveries(cutoffTimestamp, connectionId);
  }

  // Slow Log Methods
  async saveSlowLogEntries(entries: StoredSlowLogEntry[], connectionId: string): Promise<number> {
    return this.slowlogRepo.saveSlowLogEntries(entries, connectionId);
  }

  async getSlowLogEntries(options: SlowLogQueryOptions = {}): Promise<StoredSlowLogEntry[]> {
    return this.slowlogRepo.getSlowLogEntries(options);
  }

  async getLatestSlowLogId(connectionId?: string, source?: LogSource): Promise<number | null> {
    return this.slowlogRepo.getLatestSlowLogId(connectionId, source);
  }

  async pruneOldSlowLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    return this.slowlogRepo.pruneOldSlowLogEntries(cutoffTimestamp, connectionId);
  }

  // Command Log Methods
  async saveCommandLogEntries(
    entries: StoredCommandLogEntry[],
    connectionId: string,
  ): Promise<number> {
    let savedCount = 0;
    for (const entry of entries) {
      const exists = this.commandLogEntries.some(
        (e) => e.type === entry.type && isSameLogEntry(e, entry, connectionId),
      );
      if (!exists) {
        this.commandLogEntries.push({ ...entry, connectionId });
        savedCount++;
      }
    }
    return savedCount;
  }

  async getCommandLogEntries(
    options: CommandLogQueryOptions = {},
  ): Promise<StoredCommandLogEntry[]> {
    let filtered = [...this.commandLogEntries];

    if (options.connectionId) {
      filtered = filtered.filter((e) => e.connectionId === options.connectionId);
    }
    if (options.startTime) {
      filtered = filtered.filter((e) => e.timestamp >= options.startTime!);
    }
    if (options.endTime) {
      filtered = filtered.filter((e) => e.timestamp <= options.endTime!);
    }
    if (options.command) {
      const cmd = options.command.toLowerCase();
      filtered = filtered.filter((e) => e.command[0]?.toLowerCase().includes(cmd));
    }
    if (options.clientName) {
      const name = options.clientName.toLowerCase();
      filtered = filtered.filter((e) => e.clientName.toLowerCase().includes(name));
    }
    if (options.type) {
      filtered = filtered.filter((e) => e.type === options.type);
    }
    if (options.minDuration) {
      filtered = filtered.filter((e) => e.duration >= options.minDuration!);
    }

    const compare =
      options.sortBy === 'magnitude'
        ? (a: StoredCommandLogEntry, b: StoredCommandLogEntry) =>
            b.duration - a.duration || b.timestamp - a.timestamp
        : (a: StoredCommandLogEntry, b: StoredCommandLogEntry) => b.timestamp - a.timestamp;

    return filtered
      .sort(compare)
      .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100));
  }

  async getLatestCommandLogId(type: CommandLogType, connectionId?: string, source?: LogSource): Promise<number | null> {
    let entriesOfType = this.commandLogEntries.filter((e) => e.type === type);
    if (connectionId) {
      entriesOfType = entriesOfType.filter((e) => e.connectionId === connectionId);
    }
    if (source) {
      entriesOfType = entriesOfType.filter((e) => matchesLogSource(e, source));
    }
    if (entriesOfType.length === 0) return null;
    return Math.max(...entriesOfType.map((e) => e.id));
  }

  async hasRunIdLogEntries(connectionId: string): Promise<boolean> {
    return (
      this.slowlogRepo.hasRunIdEntries(connectionId) ||
      this.commandLogEntries.some((e) => e.connectionId === connectionId && !!e.sourceRunId)
    );
  }

  async pruneOldCommandLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.commandLogEntries.length;
    if (connectionId) {
      this.commandLogEntries = this.commandLogEntries.filter(
        (e) => e.capturedAt >= cutoffTimestamp || e.connectionId !== connectionId,
      );
    } else {
      this.commandLogEntries = this.commandLogEntries.filter(
        (e) => e.capturedAt >= cutoffTimestamp,
      );
    }
    return before - this.commandLogEntries.length;
  }

  // Latency Snapshot Methods
  async saveLatencySnapshots(
    snapshots: StoredLatencySnapshot[],
    connectionId: string,
  ): Promise<number> {
    for (const snapshot of snapshots) {
      this.latencySnapshots.push({ ...snapshot, connectionId });
    }
    return snapshots.length;
  }

  async getLatencySnapshots(
    options: LatencySnapshotQueryOptions = {},
  ): Promise<StoredLatencySnapshot[]> {
    let filtered = [...this.latencySnapshots];

    if (options.connectionId) {
      filtered = filtered.filter((e) => e.connectionId === options.connectionId);
    }
    if (options.startTime) {
      filtered = filtered.filter((e) => e.timestamp >= options.startTime!);
    }
    if (options.endTime) {
      filtered = filtered.filter((e) => e.timestamp <= options.endTime!);
    }

    return filtered
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100));
  }

  async pruneOldLatencySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.latencySnapshots.length;
    if (connectionId) {
      this.latencySnapshots = this.latencySnapshots.filter(
        (e) => e.timestamp >= cutoffTimestamp || e.connectionId !== connectionId,
      );
    } else {
      this.latencySnapshots = this.latencySnapshots.filter((e) => e.timestamp >= cutoffTimestamp);
    }
    return before - this.latencySnapshots.length;
  }

  // Latency Histogram Methods
  async saveLatencyHistogram(
    histogram: StoredLatencyHistogram,
    connectionId: string,
  ): Promise<number> {
    this.latencyHistograms.push({ ...histogram, connectionId });
    return 1;
  }

  async getLatencyHistograms(
    options: { connectionId?: string; startTime?: number; endTime?: number; limit?: number } = {},
  ): Promise<StoredLatencyHistogram[]> {
    let filtered = [...this.latencyHistograms];
    if (options.connectionId)
      filtered = filtered.filter((e) => e.connectionId === options.connectionId);
    if (options.startTime) filtered = filtered.filter((e) => e.timestamp >= options.startTime!);
    if (options.endTime) filtered = filtered.filter((e) => e.timestamp <= options.endTime!);
    return filtered.sort((a, b) => b.timestamp - a.timestamp).slice(0, options.limit ?? 1);
  }

  async pruneOldLatencyHistograms(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.latencyHistograms.length;
    if (connectionId) {
      this.latencyHistograms = this.latencyHistograms.filter(
        (e) => e.timestamp >= cutoffTimestamp || e.connectionId !== connectionId,
      );
    } else {
      this.latencyHistograms = this.latencyHistograms.filter((e) => e.timestamp >= cutoffTimestamp);
    }
    return before - this.latencyHistograms.length;
  }

  // Memory Snapshot Methods
  async saveMemorySnapshots(
    snapshots: StoredMemorySnapshot[],
    connectionId: string,
  ): Promise<number> {
    for (const snapshot of snapshots) {
      this.memorySnapshots.push({ ...snapshot, connectionId });
    }
    return snapshots.length;
  }

  async getMemorySnapshots(
    options: MemorySnapshotQueryOptions = {},
  ): Promise<StoredMemorySnapshot[]> {
    let filtered = [...this.memorySnapshots];

    if (options.connectionId) {
      filtered = filtered.filter((e) => e.connectionId === options.connectionId);
    }
    if (options.startTime) {
      filtered = filtered.filter((e) => e.timestamp >= options.startTime!);
    }
    if (options.endTime) {
      filtered = filtered.filter((e) => e.timestamp <= options.endTime!);
    }

    return filtered
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100));
  }

  async pruneOldMemorySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.memorySnapshots.length;
    if (connectionId) {
      this.memorySnapshots = this.memorySnapshots.filter(
        (e) => e.timestamp >= cutoffTimestamp || e.connectionId !== connectionId,
      );
    } else {
      this.memorySnapshots = this.memorySnapshots.filter((e) => e.timestamp >= cutoffTimestamp);
    }
    return before - this.memorySnapshots.length;
  }

  private scalingReadinessScores: StoredScalingReadinessScore[] = [];
  private scalingReadinessSettings = new Map<string, ScalingReadinessSettings>();
  private placementPolicies = new Map<string, PlacementPolicy>();

  async saveScalingReadinessScore(score: StoredScalingReadinessScore): Promise<void> {
    this.scalingReadinessScores.push({ ...score });
  }

  async getScalingReadinessScores(
    query: ScalingReadinessScoreQuery,
  ): Promise<StoredScalingReadinessScore[]> {
    return this.scalingReadinessScores
      .filter(
        (r) =>
          r.connectionId === query.connectionId &&
          (query.from === undefined || r.timestamp >= query.from) &&
          (query.to === undefined || r.timestamp <= query.to),
      )
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-(query.limit ?? 2000));
  }

  async pruneOldScalingReadinessScores(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.scalingReadinessScores.length;
    this.scalingReadinessScores = this.scalingReadinessScores.filter(
      (r) =>
        r.timestamp >= cutoffTimestamp ||
        (connectionId !== undefined && r.connectionId !== connectionId),
    );
    return before - this.scalingReadinessScores.length;
  }

  async getScalingReadinessSettings(
    connectionId: string,
  ): Promise<ScalingReadinessSettings | null> {
    return this.scalingReadinessSettings.get(connectionId) ?? null;
  }

  async saveScalingReadinessSettings(
    settings: ScalingReadinessSettings,
  ): Promise<ScalingReadinessSettings> {
    this.scalingReadinessSettings.set(settings.connectionId, { ...settings });
    return settings;
  }

  // Per cluster, ascending by timestamp: the collector writes each tick after the last.
  private clusterNodeLoadSamples = new Map<string, ClusterNodeLoadSample[]>();
  // Per cluster, every insert in order, with the insert clock, so a sample committed into
  // a cached hour can be found without scanning the window: the clock only rises, so the
  // inserts after a mark are a suffix. One process is one clock.
  private clusterNodeLoadInserts = new Map<string, { storedAt: number; timestamp: number }[]>();
  private clusterNodeLoadStoredClock = 0;
  private scaleEvaluations = new Map<string, ScaleEvaluation>();
  private scaleRecommendationSettings = new Map<string, StoredScaleRecommendationSettings>();
  private scaleRecommendations = new Map<string, ScaleRecommendation>();

  async saveClusterNodeLoadSamples(samples: ClusterNodeLoadSample[]): Promise<void> {
    for (const sample of samples) {
      const rows = this.clusterNodeLoadSamples.get(sample.clusterId) ?? [];
      const at = firstAtOrAfter(rows, sample.timestamp);
      let duplicate = false;
      for (let i = at; i < rows.length && rows[i].timestamp === sample.timestamp; i++) {
        if (rows[i].nodeId === sample.nodeId) duplicate = true;
      }
      if (duplicate) continue;
      rows.splice(firstAtOrAfter(rows, sample.timestamp + 1), 0, { ...sample });
      this.clusterNodeLoadSamples.set(sample.clusterId, rows);
      this.clusterNodeLoadStoredClock = Math.max(Date.now(), this.clusterNodeLoadStoredClock + 1);
      const inserts = this.clusterNodeLoadInserts.get(sample.clusterId) ?? [];
      inserts.push({ storedAt: this.clusterNodeLoadStoredClock, timestamp: sample.timestamp });
      this.clusterNodeLoadInserts.set(sample.clusterId, inserts);
    }
  }

  private loadSamplesIn(query: ClusterNodeLoadSampleQuery): ClusterNodeLoadSample[] {
    const rows = this.clusterNodeLoadSamples.get(query.clusterId) ?? [];
    return rows.slice(firstAtOrAfter(rows, query.from), firstAtOrAfter(rows, query.to + 1));
  }

  async getClusterNodeLoadSamples(
    query: ClusterNodeLoadSampleQuery,
  ): Promise<ClusterNodeLoadSample[]> {
    const rows = [...this.loadSamplesIn(query)].sort(
      (a, b) => a.timestamp - b.timestamp || (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0),
    );
    return rows.slice(-(query.limit ?? 200_000)).map((row) => ({ ...row }));
  }

  async clusterNodeLoadWatermark(
    query: ClusterNodeLoadSampleQuery & { storedAfter: number },
  ): Promise<{ latestStoredAt: number; earliestTimestamp: number | null }> {
    // Called every minute over the whole scale-in window, so it reads from the newest
    // insert back: the latest insert in range comes first, and only the inserts after
    // storedAfter can carry the earliest new timestamp.
    const inserts = this.clusterNodeLoadInserts.get(query.clusterId) ?? [];
    let latestStoredAt = 0;
    let earliestTimestamp: number | null = null;
    for (let i = inserts.length - 1; i >= 0; i--) {
      const { storedAt, timestamp } = inserts[i];
      if (storedAt <= query.storedAfter && latestStoredAt > 0) break;
      if (timestamp < query.from || timestamp > query.to) continue;
      if (latestStoredAt === 0) latestStoredAt = storedAt;
      if (
        storedAt > query.storedAfter &&
        (earliestTimestamp === null || timestamp < earliestTimestamp)
      ) {
        earliestTimestamp = timestamp;
      }
    }
    return { latestStoredAt, earliestTimestamp };
  }

  async getClusterLoadTotals(query: ClusterNodeLoadSampleQuery): Promise<ClusterLoadTotal[]> {
    const totals: (ClusterLoadTotal & { unknown: boolean })[] = [];
    for (const row of this.loadSamplesIn(query)) {
      const last = totals[totals.length - 1];
      if (last && last.timestamp === row.timestamp) {
        last.rows += 1;
        last.primaryCount = Math.max(last.primaryCount, row.primaryCount);
        last.usedMemory += row.usedMemory ?? 0;
        last.maxmemory += row.maxmemory;
        if (row.usedMemory === null) last.unknown = true;
      } else {
        totals.push({
          timestamp: row.timestamp,
          rows: 1,
          primaryCount: row.primaryCount,
          usedMemory: row.usedMemory ?? 0,
          maxmemory: row.maxmemory,
          unknown: row.usedMemory === null,
        });
      }
    }
    return totals
      .filter((total) => !total.unknown)
      .map(({ unknown: _unknown, ...total }) => total);
  }

  async pruneOldClusterNodeLoadSamples(cutoffTimestamp: number, clusterId?: string): Promise<number> {
    let pruned = 0;
    for (const [id, rows] of this.clusterNodeLoadSamples) {
      if (clusterId !== undefined && id !== clusterId) continue;
      const keepFrom = firstAtOrAfter(rows, cutoffTimestamp);
      pruned += keepFrom;
      if (keepFrom > 0) {
        const inserts = this.clusterNodeLoadInserts.get(id) ?? [];
        const kept = inserts.filter((insert) => insert.timestamp >= cutoffTimestamp);
        if (kept.length > 0) this.clusterNodeLoadInserts.set(id, kept);
        else this.clusterNodeLoadInserts.delete(id);
      }
      if (keepFrom === rows.length) this.clusterNodeLoadSamples.delete(id);
      else if (keepFrom > 0) this.clusterNodeLoadSamples.set(id, rows.slice(keepFrom));
    }
    return pruned;
  }

  async getScaleEvaluation(clusterId: string): Promise<ScaleEvaluation | null> {
    const evaluation = this.scaleEvaluations.get(clusterId);
    return evaluation ? structuredClone(evaluation) : null;
  }

  async saveScaleEvaluation(evaluation: ScaleEvaluation): Promise<void> {
    this.scaleEvaluations.set(evaluation.clusterId, structuredClone(evaluation));
  }

  async getScaleRecommendationSettings(
    clusterId: string,
  ): Promise<StoredScaleRecommendationSettings | null> {
    const stored = this.scaleRecommendationSettings.get(clusterId);
    return stored ? structuredClone(stored) : null;
  }

  async saveScaleRecommendationSettings(
    stored: StoredScaleRecommendationSettings,
  ): Promise<StoredScaleRecommendationSettings> {
    this.scaleRecommendationSettings.set(stored.clusterId, structuredClone(stored));
    return stored;
  }

  async createScaleRecommendation(record: ScaleRecommendation): Promise<ScaleRecommendation | null> {
    // The rule of the unique index: one record per cluster and direction that is open
    // or still being judged after it was acted on. A scale-in record also waits while a
    // scale-out record is active, so the two cannot both be opened.
    const active = (each: ScaleRecommendation) =>
      each.status === 'open' || each.actedOn?.verdict === 'pending';
    if (!active(record)) {
      this.scaleRecommendations.set(record.id, structuredClone(record));
      return record;
    }
    const rows = [...this.scaleRecommendations.values()];
    const taken = rows.some(
      (each) => each.clusterId === record.clusterId && each.direction === record.direction && active(each),
    );
    if (taken) return null;
    if (
      record.direction === 'in' &&
      rows.some((each) => each.clusterId === record.clusterId && each.direction === 'out' && active(each))
    ) {
      return null;
    }
    this.scaleRecommendations.set(record.id, structuredClone(record));
    return record;
  }

  async applyScaleRecommendationWrites(
    write: Parameters<StoragePort['applyScaleRecommendationWrites']>[0],
  ): Promise<{ applied: boolean; cleared: ScaleRecommendation[] }> {
    const expected = write.expectedSettings;
    if (expected && !matchesScaleRecommendationSettings(this.scaleRecommendationSettings.get(expected.clusterId)?.settings, expected)) {
      return { applied: false, cleared: [] };
    }
    const saved = new Map(
      [...this.scaleRecommendations].map(([id, record]) => [id, structuredClone(record)]),
    );
    const active = (record: ScaleRecommendation) =>
      record.status === 'open' || record.actedOn?.verdict === 'pending';
    try {
      for (const record of write.creates) {
        if (this.scaleRecommendations.has(record.id)) throw new Error('conflict');
        const rows = [...this.scaleRecommendations.values()];
        if (
          active(record) &&
          rows.some(
            (each) =>
              each.clusterId === record.clusterId &&
              each.direction === record.direction &&
              active(each),
          )
        ) {
          throw new Error('conflict');
        }
        const outInBatch = write.creates.some(
          (each) =>
            each.clusterId === record.clusterId && each.direction === 'out' && active(each),
        );
        if (
          record.direction === 'in' &&
          active(record) &&
          (outInBatch ||
            rows.some(
              (each) =>
                each.clusterId === record.clusterId && each.direction === 'out' && active(each),
            ))
        ) {
          throw new Error('conflict');
        }
        if (record.direction === 'in' && active(record)) {
          const latest =
            rows
              .filter((each) => each.clusterId === record.clusterId && each.direction === 'in')
              .sort(
                (a, b) =>
                  b.openedAt - a.openedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
              )[0] ?? null;
          if (scaleInCreateCooling(latest, record.openedAt)) throw new Error('conflict');
        }
        this.scaleRecommendations.set(record.id, structuredClone(record));
      }
      for (const record of write.updates) {
        const stored = this.scaleRecommendations.get(record.id);
        if (!stored || stored.revision !== record.revision) throw new Error('conflict');
        this.scaleRecommendations.set(
          record.id,
          structuredClone({ ...record, revision: record.revision + 1 }),
        );
      }
      const cleared: ScaleRecommendation[] = [];
      for (const created of write.creates) {
        if (created.direction !== 'out' || !active(created)) continue;
        for (const [id, record] of this.scaleRecommendations) {
          if (record.clusterId !== created.clusterId) continue;
          if (record.direction !== 'in' || record.status !== 'open') continue;
          // A record this batch closed is no longer open. One it left open is cleared.
          // One that changed after the scale-out was evaluated rolls the batch back.
          if (record.updatedAt > created.updatedAt) throw new Error('conflict');
          const next: ScaleRecommendation = {
            ...structuredClone(record),
            status: 'cleared',
            closedAt: created.updatedAt,
            updatedAt: Math.max(record.updatedAt, created.updatedAt),
            revision: record.revision + 1,
            clearedReason: 'scale_out',
          };
          this.scaleRecommendations.set(id, next);
          cleared.push(structuredClone(next));
        }
      }
      return { applied: true, cleared };
    } catch {
      this.scaleRecommendations = saved;
      return { applied: false, cleared: [] };
    }
  }

  async updateScaleRecommendation(record: ScaleRecommendation): Promise<boolean> {
    const stored = this.scaleRecommendations.get(record.id);
    if (!stored || stored.revision !== record.revision) return false;
    this.scaleRecommendations.set(
      record.id,
      structuredClone({ ...record, revision: record.revision + 1 }),
    );
    return true;
  }

  async getScaleRecommendation(id: string): Promise<ScaleRecommendation | null> {
    const record = this.scaleRecommendations.get(id);
    return record ? structuredClone(record) : null;
  }

  async listScaleRecommendations(query: ScaleRecommendationQuery): Promise<ScaleRecommendation[]> {
    const actedOnAt = (record: ScaleRecommendation) => record.actedOn?.at ?? null;
    return [...this.scaleRecommendations.values()]
      .filter((record) => {
        if (record.clusterId !== query.clusterId) return false;
        if (query.directions?.length && !query.directions.includes(record.direction)) {
          return false;
        }
        if (query.statuses?.length && !query.statuses.includes(record.status)) return false;
        const at = actedOnAt(record);
        if (query.actedOnFrom !== undefined && (at === null || at < query.actedOnFrom)) return false;
        if (query.actedOnTo !== undefined && (at === null || at > query.actedOnTo)) return false;
        return true;
      })
      .sort((a, b) => b.openedAt - a.openedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, query.limit ?? 100)
      .map((record) => structuredClone(record));
  }

  async pruneOldScaleRecommendations(cutoffTimestamp: number): Promise<number> {
    let pruned = 0;
    for (const [id, record] of this.scaleRecommendations) {
      const pending = record.actedOn?.verdict === 'pending';
      if (
        record.status !== 'open' &&
        !pending &&
        record.closedAt !== null &&
        record.closedAt < cutoffTimestamp
      ) {
        this.scaleRecommendations.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  async getPlacementPolicy(connectionId: string): Promise<PlacementPolicy | null> {
    const policy = this.placementPolicies.get(connectionId);
    return policy ? structuredClone(policy) : null;
  }

  async listPlacementPolicies(): Promise<PlacementPolicy[]> {
    return structuredClone(
      [...this.placementPolicies.values()].sort((a, b) =>
        a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0,
      ),
    );
  }

  async savePlacementMode(write: PlacementModeWrite): Promise<PlacementModeSaved | null> {
    const current = this.placementPolicies.get(write.connectionId);
    if (write.autoOptIn && (current?.version ?? 0) !== write.autoOptIn.policyVersion) return null;
    const policy: PlacementPolicy = {
      connectionId: write.connectionId,
      mode: write.mode,
      settings: current?.settings ?? defaultPlacementSettings(),
      version: current?.version ?? 0,
      updatedAt: write.updatedAt,
      ...(current?.pausedAt !== undefined ? { pausedAt: current.pausedAt } : {}),
      ...placementAutoFieldsOf(
        write.autoOptIn === undefined ? current?.autoOptIn : write.autoOptIn,
        write.autoOptIn === undefined ? current?.autoDrop : undefined,
      ),
    };
    this.placementPolicies.set(write.connectionId, policy);
    return { policy: structuredClone(policy), replacedMode: current?.mode ?? null };
  }

  async savePlacementSettings(
    write: PlacementSettingsWrite,
    expectedVersion: number,
  ): Promise<PlacementPolicy | null> {
    const current = this.placementPolicies.get(write.connectionId);
    if ((current?.version ?? 0) !== expectedVersion) return null;
    if (write.autoOptInAt !== undefined && (current?.autoOptIn?.at ?? null) !== write.autoOptInAt) {
      return null;
    }
    const policy: PlacementPolicy = {
      connectionId: write.connectionId,
      mode: current?.mode ?? write.modeIfNew,
      settings: structuredClone(write.settings),
      version: expectedVersion + 1,
      updatedAt: write.updatedAt,
      ...(current?.pausedAt !== undefined ? { pausedAt: current.pausedAt } : {}),
      ...placementAutoFieldsOf(current?.autoOptIn, current?.autoDrop),
    };
    this.placementPolicies.set(write.connectionId, policy);
    return structuredClone(policy);
  }

  async savePlacementPause(write: PlacementPauseWrite): Promise<PlacementPauseSaved> {
    const current = this.placementPolicies.get(write.connectionId);
    const replacedPausedAt = current?.pausedAt ?? null;
    const pausedAt = write.pausedAt === null ? null : (replacedPausedAt ?? write.pausedAt);
    const policy: PlacementPolicy = {
      connectionId: write.connectionId,
      mode: current?.mode ?? write.modeIfNew,
      settings: current?.settings ?? defaultPlacementSettings(),
      version: current?.version ?? 0,
      updatedAt: write.updatedAt,
      ...(current?.invalid ? { invalid: current.invalid } : {}),
      ...(pausedAt === null ? {} : { pausedAt }),
      ...placementAutoFieldsOf(current?.autoOptIn, current?.autoDrop),
    };
    this.placementPolicies.set(write.connectionId, policy);
    return { policy: structuredClone(policy), replacedPausedAt };
  }

  async pausePlacementAuto(write: PlacementAutoPauseWrite): Promise<PlacementPolicy | null> {
    const current = this.placementPolicies.get(write.connectionId);
    if (current?.mode !== 'auto' || typeof current.pausedAt === 'number') return null;
    const policy: PlacementPolicy = {
      ...current,
      pausedAt: write.pausedAt,
      updatedAt: write.updatedAt,
    };
    this.placementPolicies.set(write.connectionId, policy);
    return structuredClone(policy);
  }

  async dropPlacementAuto(write: PlacementAutoDropWrite): Promise<PlacementPolicy | null> {
    const current = this.placementPolicies.get(write.connectionId);
    if (current?.mode !== 'auto' || current.autoOptIn?.at !== write.optInAt) return null;
    if (write.version !== undefined && current.version !== write.version) return null;
    const policy: PlacementPolicy = {
      connectionId: current.connectionId,
      mode: 'approve',
      settings: current.settings,
      version: current.version,
      updatedAt: write.updatedAt,
      ...(current.invalid ? { invalid: current.invalid } : {}),
      ...(current.pausedAt !== undefined ? { pausedAt: current.pausedAt } : {}),
      autoDrop: structuredClone(write.drop),
    };
    this.placementPolicies.set(write.connectionId, policy);
    return structuredClone(policy);
  }

  private placementActions = new Map<string, PlacementAction>();
  private placementSteps = new Map<string, PlacementStep[]>();
  private placementClaims = 0;
  private placementLocks = new Map<string, { actionId: string; acquiredAt: number }>();

  async createPlacementAction(
    action: PlacementAction,
    steps: PlacementStep[],
  ): Promise<PlacementAction> {
    return this.insertPlacementAction(action, steps);
  }

  private insertPlacementAction(action: PlacementAction, steps: PlacementStep[]): PlacementAction {
    if (this.placementActions.has(action.id)) {
      throw new Error(`Placement action ${action.id} already exists`);
    }
    assertPlacementSteps(action, steps);
    const stored = placementActionToCreate(action, Date.now());
    this.placementActions.set(action.id, structuredClone(stored));
    this.placementSteps.set(
      action.id,
      structuredClone(steps).sort((a, b) => a.index - b.index),
    );
    return structuredClone(stored);
  }

  async createPlacementRollback(
    rollback: PlacementAction,
    steps: PlacementStep[],
    link: PlacementRollbackLink,
  ): Promise<{ rollback: PlacementAction; original: PlacementAction } | null> {
    if (rollback.rollbackOf === null) {
      throw new Error(`Placement rollback ${rollback.id} rolls back no action`);
    }
    const current = this.placementActions.get(rollback.rollbackOf);
    if (
      !current ||
      !link.from.includes(current.state) ||
      current.rolledBackBy !== link.rolledBackBy
    ) {
      return null;
    }
    const created = this.insertPlacementAction(rollback, steps);
    const original = { ...current, rolledBackBy: rollback.id };
    this.placementActions.set(original.id, original);
    return { rollback: created, original: structuredClone(original) };
  }

  async createPlacementActionIfNoneOpen(
    action: PlacementAction,
    steps: PlacementStep[],
    options: PlacementCreateOptions = {},
  ): Promise<PlacementAction | null> {
    const taken = [...this.placementActions.values()].some(
      (each) =>
        each.connectionId === action.connectionId &&
        PLACEMENT_OPEN_STATES.includes(each.state) &&
        (each.sourceShardId === action.sourceShardId ||
          (options.aloneOnConnection === true && each.state !== 'proposed')),
    );
    return taken ? null : this.createPlacementAction(action, steps);
  }

  async getPlacementAction(
    id: string,
  ): Promise<{ action: PlacementAction; steps: PlacementStep[] } | null> {
    const action = this.placementActions.get(id);
    if (!action) return null;
    return {
      action: structuredClone(action),
      steps: structuredClone(this.placementSteps.get(id) ?? []),
    };
  }

  async listPlacementActions(
    connectionId: string,
    params: PlacementActionListParams,
  ): Promise<PlacementActionPage> {
    const limit = placementPageLimit(params.limit);
    const after = params.cursor ? parsePlacementCursor(params.cursor) : null;
    const matching = [...this.placementActions.values()]
      .filter(
        (action) =>
          action.connectionId === connectionId &&
          (!params.states || params.states.includes(action.state)) &&
          (!params.startedOnly || action.startedAt !== null) &&
          (params.verifiedFrom === undefined ||
            (action.verifiedAt !== null && action.verifiedAt >= params.verifiedFrom)) &&
          (params.endedFrom === undefined ||
            (action.endedAt !== null && action.endedAt >= params.endedFrom)) &&
          (params.openOrEndedFrom === undefined ||
            action.endedAt === null ||
            action.endedAt >= params.openOrEndedFrom) &&
          (params.from === undefined || action.createdAt >= params.from) &&
          (params.to === undefined || action.createdAt <= params.to) &&
          (!after ||
            action.createdAt < after.createdAt ||
            (action.createdAt === after.createdAt && action.id < after.id)),
      )
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const items = matching.slice(0, limit);
    return {
      items: structuredClone(items),
      nextCursor: matching.length > limit ? placementCursor(items[items.length - 1]) : null,
    };
  }

  async listOpenPlacementActions(): Promise<PlacementAction[]> {
    return structuredClone(
      [...this.placementActions.values()]
        .filter((action) => !PLACEMENT_TERMINAL_STATES.includes(action.state))
        .sort((a, b) => a.createdAt - b.createdAt),
    );
  }

  async transitionPlacementAction(
    id: string,
    from: readonly PlacementActionState[],
    patch: PlacementActionPatch,
    expect: PlacementActionExpect = {},
  ): Promise<PlacementAction | null> {
    assertPlacementMove(id, from, patch.state);
    const current = this.placementActions.get(id);
    if (!current || !from.includes(current.state)) return null;
    if (
      (expect.gateDecisions !== undefined &&
        current.gateDecisions.length !== expect.gateDecisions) ||
      (expect.anomalyEventIds !== undefined &&
        current.anomalyEventIds.length !== expect.anomalyEventIds) ||
      (expect.rolledBackBy !== undefined && current.rolledBackBy !== expect.rolledBackBy) ||
      (expect.stepStates !== undefined &&
        !sameStepStates(this.placementSteps.get(id) ?? [], expect.stepStates))
    ) {
      return null;
    }
    if (
      patch.state === 'approved' &&
      [...this.placementActions.values()].some(
        (other) =>
          other.id !== id &&
          other.connectionId === current.connectionId &&
          other.modeAtCreation === 'auto' &&
          other.state !== 'proposed' &&
          PLACEMENT_OPEN_STATES.includes(other.state),
      )
    ) {
      return null;
    }
    const endStamp = placementEndStamp(patch, Date.now());
    const next = {
      ...current,
      ...definedOf(patch),
      ...(endStamp === null ? {} : { endedAt: current.endedAt ?? endStamp }),
      id,
      connectionId: current.connectionId,
    };
    if (next.state === 'running') {
      const nodeIds = [...new Set(next.clusterNodes)];
      const handedFrom =
        next.kind === 'rollback' &&
        next.rollbackOf !== null &&
        this.placementActions.get(next.rollbackOf)?.state === 'rolling_back'
          ? next.rollbackOf
          : null;
      const free = (holder: string | undefined) =>
        holder === undefined || holder === id || holder === handedFrom;
      if (
        nodeIds.length === 0 ||
        nodeIds.some((nodeId) => !free(this.placementLocks.get(nodeId)?.actionId))
      ) {
        return null;
      }
      const acquiredAt = next.startedAt ?? Date.now();
      for (const nodeId of nodeIds) {
        const lock = this.placementLocks.get(nodeId);
        if (lock) lock.actionId = id;
        else this.placementLocks.set(nodeId, { actionId: id, acquiredAt });
      }
    }
    this.placementActions.set(id, next);
    if (PLACEMENT_TERMINAL_STATES.includes(next.state)) {
      const original =
        next.kind !== 'rollback' || next.rollbackOf === null
          ? undefined
          : this.placementActions.get(next.rollbackOf);
      const handBack =
        original && holdsPlacementLocks(original.state) ? new Set(original.clusterNodes) : null;
      for (const [nodeId, lock] of this.placementLocks) {
        if (lock.actionId !== id) continue;
        if (original && handBack?.has(nodeId)) lock.actionId = original.id;
        else this.placementLocks.delete(nodeId);
      }
    }
    return structuredClone(next);
  }

  async updatePlacementStep(
    actionId: string,
    index: number,
    from: readonly PlacementStepState[] | null,
    patch: PlacementStepPatch,
    claim?: PlacementStepClaimHeld,
  ): Promise<PlacementStep | null> {
    const steps = this.placementSteps.get(actionId);
    const position = steps?.findIndex((each) => each.index === index) ?? -1;
    if (!steps || position < 0) return null;
    const current = steps[position];
    if (from && !from.includes(current.state)) return null;
    if (
      claim &&
      (current.claimOrder !== claim.claimOrder || current.sendingAt !== claim.sendingAt)
    ) {
      return null;
    }
    const next = {
      ...current,
      ...definedOf(patch),
      actionId,
      index,
      sourceNodeId: current.sourceNodeId,
      targetNodeId: current.targetNodeId,
    };
    steps[position] = next;
    return structuredClone(next);
  }

  async claimPlacementStep(
    actionId: string,
    index: number,
    claim: PlacementStepClaim,
  ): Promise<PlacementStep | null> {
    const steps = this.placementSteps.get(actionId);
    const position = steps?.findIndex((each) => each.index === index) ?? -1;
    if (!steps || position < 0 || steps[position].state !== 'planned') return null;
    const { requireAuto, ...written } = claim;
    if (requireAuto) {
      const connectionId = this.placementActions.get(actionId)?.connectionId;
      const mode = connectionId ? this.placementPolicies.get(connectionId)?.mode : undefined;
      if (mode !== undefined && mode !== 'auto') return null;
    }
    this.placementClaims += 1;
    const next: PlacementStep = {
      ...steps[position],
      ...written,
      state: 'sending',
      claimOrder: this.placementClaims,
    };
    steps[position] = next;
    return structuredClone(next);
  }

  async freeOrphanedPlacementLocks(): Promise<number> {
    let freed = 0;
    for (const [nodeId, lock] of this.placementLocks) {
      const action = this.placementActions.get(lock.actionId);
      if (lock.actionId.startsWith(ACTION_ID_PREFIX)) continue;
      if (!action || PLACEMENT_TERMINAL_STATES.includes(action.state)) {
        this.placementLocks.delete(nodeId);
        freed++;
      }
    }
    return freed;
  }

  async placementStepsSince(connectionId: string, since: number): Promise<PlacementStepRead[]> {
    const steps: PlacementStepRead[] = [];
    for (const action of this.placementActions.values()) {
      if (action.connectionId !== connectionId) continue;
      for (const each of this.placementSteps.get(action.id) ?? []) {
        if (
          each.sendingAt !== null &&
          (each.sendingAt >= since || each.endedAt === null || each.endedAt >= since)
        ) {
          steps.push({ ...structuredClone(each), sourceShardId: action.sourceShardId });
        }
      }
    }
    return steps.sort(
      (a, b) =>
        (a.actionId < b.actionId ? -1 : a.actionId > b.actionId ? 1 : 0) || a.index - b.index,
    );
  }

  async prunePlacementActions(before: number): Promise<number> {
    let pruned = 0;
    for (const [id, action] of this.placementActions) {
      if (
        PLACEMENT_TERMINAL_STATES.includes(action.state) &&
        action.endedAt !== null &&
        action.endedAt < before
      ) {
        this.placementActions.delete(id);
        this.placementSteps.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  private actionModes = new Map<string, ActionModeRecord>();
  private actions = new Map<string, Action>();

  async getActionModes(connectionId: string): Promise<ActionModeRecord[]> {
    return [...this.actionModes.entries()]
      .filter(([key]) => key.startsWith(`${connectionId}\u0000`))
      .map(([, value]) => structuredClone(value))
      .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  }

  async saveActionMode(
    connectionId: string,
    kind: string,
    mode: ActionMode,
    updatedAt: number,
    autoOptIn: ActionAutoOptIn | null = null,
  ): Promise<void> {
    this.actionModes.set(`${connectionId}\u0000${kind}`, {
      kind,
      mode,
      updatedAt,
      autoOptIn: autoOptIn ? { ...autoOptIn } : null,
      autoDrop: null,
    });
  }

  async dropActionAuto(
    connectionId: string,
    kind: string,
    optInAt: number,
    drop: ActionAutoDrop,
  ): Promise<boolean> {
    const key = `${connectionId}\u0000${kind}`;
    const current = this.actionModes.get(key);
    if (current?.mode !== 'auto' || current.autoOptIn?.at !== optInAt) return false;
    this.actionModes.set(key, {
      ...current,
      mode: 'approve',
      updatedAt: drop.at,
      autoOptIn: null,
      autoDrop: { ...drop },
    });
    return true;
  }

  async createActionIfNoneOpen(action: Action): Promise<Action | null> {
    assertNewAction(action);
    if (this.actions.has(action.id)) throw new Error(`Action ${action.id} already exists`);
    const taken = [...this.actions.values()].some(
      (each) =>
        each.connectionId === action.connectionId &&
        each.kind === action.kind &&
        each.findingKey === action.findingKey &&
        ACTION_OPEN_STATES.includes(each.state),
    );
    if (taken) return null;
    this.actions.set(action.id, structuredClone(action));
    return structuredClone(action);
  }

  async getAction(id: string): Promise<Action | null> {
    const action = this.actions.get(id);
    return action ? structuredClone(action) : null;
  }

  async listActions(connectionId: string | null, params: ActionListParams): Promise<ActionPage> {
    const limit = actionPageLimit(params.limit);
    const after = params.cursor ? parseActionCursor(params.cursor) : null;
    const matching = [...this.actions.values()]
      .filter(
        (action) =>
          (connectionId === null || action.connectionId === connectionId) &&
          (!params.states || params.states.includes(action.state)) &&
          (!params.kinds || params.kinds.includes(action.kind)) &&
          (params.findingKey === undefined || action.findingKey === params.findingKey) &&
          (params.createdFrom === undefined || action.createdAt >= params.createdFrom) &&
          (!after ||
            action.createdAt < after.createdAt ||
            (action.createdAt === after.createdAt && action.id < after.id)),
      )
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const items = matching.slice(0, limit);
    return {
      items: structuredClone(items),
      nextCursor: matching.length > limit ? actionCursor(items[items.length - 1]) : null,
    };
  }

  async listOpenActions(): Promise<Action[]> {
    return structuredClone(
      [...this.actions.values()]
        .filter((action) => ACTION_OPEN_STATES.includes(action.state))
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    );
  }

  async transitionAction(
    id: string,
    from: readonly ActionState[],
    patch: ActionPatch,
  ): Promise<Action | null> {
    assertActionMove(id, from, patch.state);
    const current = this.actions.get(id);
    if (!current || !from.includes(current.state)) return null;
    const endStamp = patch.endedAt == null ? actionEndStamp(patch.state, Date.now()) : null;
    const next: Action = {
      ...current,
      ...(definedOf(patch) as Partial<Action>),
      ...(endStamp === null ? {} : { endedAt: current.endedAt ?? endStamp }),
      id,
      connectionId: current.connectionId,
      kind: current.kind,
      findingKey: current.findingKey,
    };
    if (next.state === 'running') {
      const nodeIds = [...new Set(next.nodeIds)];
      if (
        nodeIds.length === 0 ||
        nodeIds.some((nodeId) => {
          const holder = this.placementLocks.get(nodeId)?.actionId;
          return holder !== undefined && holder !== id;
        })
      ) {
        return null;
      }
      const acquiredAt = next.startedAt ?? Date.now();
      for (const nodeId of nodeIds) {
        if (!this.placementLocks.has(nodeId)) {
          this.placementLocks.set(nodeId, { actionId: id, acquiredAt });
        }
      }
    }
    this.actions.set(id, next);
    if (ACTION_TERMINAL_STATES.includes(next.state)) {
      for (const [nodeId, lock] of this.placementLocks) {
        if (lock.actionId === id) this.placementLocks.delete(nodeId);
      }
    }
    return structuredClone(next);
  }

  async getNodeLockHolders(nodeIds: readonly string[]): Promise<Record<string, string>> {
    const holders: Record<string, string> = {};
    for (const nodeId of nodeIds) {
      const lock = this.placementLocks.get(nodeId);
      if (lock) holders[nodeId] = lock.actionId;
    }
    return holders;
  }

  async freeOrphanedActionLocks(): Promise<number> {
    let freed = 0;
    for (const [nodeId, lock] of this.placementLocks) {
      if (!lock.actionId.startsWith(ACTION_ID_PREFIX)) continue;
      if (this.actions.get(lock.actionId)?.state !== 'running') {
        this.placementLocks.delete(nodeId);
        freed++;
      }
    }
    return freed;
  }

  async pruneActions(before: number): Promise<number> {
    let pruned = 0;
    for (const [id, action] of this.actions) {
      if (
        !ACTION_OPEN_STATES.includes(action.state) &&
        action.endedAt !== null &&
        action.endedAt < before
      ) {
        this.actions.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  private actionIgnores = new Map<string, ActionIgnore>();

  async listActionIgnores(connectionId: string, kind?: string): Promise<ActionIgnore[]> {
    return [...this.actionIgnores.values()]
      .filter((each) => each.connectionId === connectionId && (!kind || each.kind === kind))
      .map((each) => ({ ...each }))
      .sort((a, b) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async addActionIgnore(ignore: ActionIgnore): Promise<boolean> {
    const id = `${ignore.connectionId}\u0000${ignore.kind}\u0000${ignore.key}`;
    if (this.actionIgnores.has(id)) return false;
    this.actionIgnores.set(id, { ...ignore });
    return true;
  }

  async removeActionIgnore(connectionId: string, kind: string, key: string): Promise<boolean> {
    return this.actionIgnores.delete(`${connectionId}\u0000${kind}\u0000${key}`);
  }

  private kvCacheSnapshots: KvCacheFootprintSnapshot[] = [];
  private kvCacheSamples: KvCacheEngineSample[] = [];
  private kvCacheEngines = new Map<string, StoredKvCacheEngine>();
  private kvCacheSettings = new Map<string, KvCacheSettings>();

  private inKvCacheRange(
    row: { connectionId: string; timestamp: number },
    query: KvCacheRangeQuery,
  ): boolean {
    return (
      row.connectionId === query.connectionId &&
      (query.from === undefined || row.timestamp >= query.from) &&
      (query.to === undefined || row.timestamp <= query.to)
    );
  }

  async saveKvCacheFootprintSnapshot(snapshot: KvCacheFootprintSnapshot): Promise<void> {
    this.kvCacheSnapshots.push(structuredClone(snapshot));
  }

  async getKvCacheFootprintSnapshots(
    query: KvCacheFootprintQuery,
  ): Promise<KvCacheFootprintSnapshot[]> {
    const rows = this.kvCacheSnapshots
      .filter((r) => this.inKvCacheRange(r, query))
      .sort((a, b) => a.timestamp - b.timestamp);
    const bucketMs = query.bucketMs;
    const bucketed = bucketMs
      ? [
          ...new Map(
            rows.map((r) => [Math.floor((r.timestamp - (query.from ?? 0)) / bucketMs), r]),
          ).values(),
        ]
      : rows;
    return bucketed.slice(-(query.limit ?? 2000)).map((r) => structuredClone(r));
  }

  async pruneOldKvCacheFootprintSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.kvCacheSnapshots.length;
    this.kvCacheSnapshots = this.kvCacheSnapshots.filter(
      (r) =>
        r.timestamp >= cutoffTimestamp ||
        (connectionId !== undefined && r.connectionId !== connectionId),
    );
    return before - this.kvCacheSnapshots.length;
  }

  async saveKvCacheEngineSamples(samples: KvCacheEngineSample[]): Promise<void> {
    this.kvCacheSamples.push(...samples.map((s) => ({ ...s })));
  }

  async getKvCacheEngineSamples(query: KvCacheSampleQuery): Promise<KvCacheEngineSample[]> {
    const rows = query.bucketMs
      ? this.bucketKvCacheSamples(this.matchingKvCacheSamples(query), Math.ceil(query.bucketMs))
      : this.matchingKvCacheSamples(query).sort((a, b) => a.timestamp - b.timestamp);
    return rows.slice(-(query.limit ?? 50_000)).map((r) => ({ ...r }));
  }

  private bucketKvCacheSamples(
    rows: KvCacheEngineSample[],
    bucketMs: number,
  ): KvCacheEngineSample[] {
    const buckets = new Map<string, KvCacheEngineSample>();
    for (const row of rows) {
      const timestamp = Math.floor(row.timestamp / bucketMs) * bucketMs;
      const key = JSON.stringify([row.engineId, row.connectionId, row.modelName, timestamp]);
      const bucket = buckets.get(key);
      if (!bucket) {
        buckets.set(key, { ...row, timestamp });
        continue;
      }
      for (const field of KV_CACHE_SAMPLE_COUNTER_FIELDS) bucket[field] += row[field];
    }
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...buckets.values()].sort(
      (a, b) =>
        a.timestamp - b.timestamp ||
        compare(a.engineId, b.engineId) ||
        compare(a.modelName, b.modelName),
    );
  }

  async getKvCacheSampleTotals(
    query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>,
  ): Promise<KvCacheSampleTotals> {
    return this.matchingKvCacheSamples(query).reduce(
      (totals, r) => ({
        requestedTokens: totals.requestedTokens + r.requestedTokens,
        hitTokens: totals.hitTokens + r.hitTokens,
      }),
      { requestedTokens: 0, hitTokens: 0 },
    );
  }

  private matchingKvCacheSamples(
    query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>,
  ): KvCacheEngineSample[] {
    return this.kvCacheSamples.filter(
      (r) =>
        this.inKvCacheRange(r, query) &&
        (query.engineId === undefined || r.engineId === query.engineId) &&
        (query.modelName === undefined || r.modelName === query.modelName),
    );
  }

  async pruneOldKvCacheEngineSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.kvCacheSamples.length;
    this.kvCacheSamples = this.kvCacheSamples.filter(
      (r) =>
        r.timestamp >= cutoffTimestamp ||
        (connectionId !== undefined && r.connectionId !== connectionId),
    );
    return before - this.kvCacheSamples.length;
  }

  async deleteKvCacheEngineSamples(engineId: string): Promise<void> {
    this.kvCacheSamples = this.kvCacheSamples.filter((r) => r.engineId !== engineId);
  }

  async saveKvCacheEngine(engine: StoredKvCacheEngine): Promise<StoredKvCacheEngine> {
    const existing = this.kvCacheEngines.get(engine.id);
    const stored = existing
      ? {
          ...engine,
          connectionId: existing.connectionId,
          source: existing.source,
          createdAt: existing.createdAt,
        }
      : { ...engine };
    this.kvCacheEngines.set(engine.id, stored);
    return { ...stored };
  }

  async getKvCacheEngines(connectionId?: string): Promise<StoredKvCacheEngine[]> {
    return [...this.kvCacheEngines.values()]
      .filter((e) => connectionId === undefined || e.connectionId === connectionId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((e) => ({ ...e }));
  }

  async getKvCacheEngine(id: string): Promise<StoredKvCacheEngine | null> {
    const engine = this.kvCacheEngines.get(id);
    return engine ? { ...engine } : null;
  }

  async deleteKvCacheEngine(id: string): Promise<boolean> {
    return this.kvCacheEngines.delete(id);
  }

  async getKvCacheSettings(connectionId: string): Promise<KvCacheSettings | null> {
    const settings = this.kvCacheSettings.get(connectionId);
    return settings ? { ...settings } : null;
  }

  async saveKvCacheSettings(settings: KvCacheSettings): Promise<KvCacheSettings> {
    this.kvCacheSettings.set(settings.connectionId, { ...settings });
    return settings;
  }

  async deleteKvCacheConnectionData(connectionId: string): Promise<void> {
    this.kvCacheSnapshots = this.kvCacheSnapshots.filter((r) => r.connectionId !== connectionId);
    this.kvCacheSamples = this.kvCacheSamples.filter((r) => r.connectionId !== connectionId);
    for (const [id, engine] of this.kvCacheEngines) {
      if (engine.connectionId === connectionId) this.kvCacheEngines.delete(id);
    }
    this.kvCacheSettings.delete(connectionId);
  }

  private sessionNamespaces = new Map<string, SessionNamespace>();

  async listSessionNamespaces(connectionId: string): Promise<SessionNamespace[]> {
    return [...this.sessionNamespaces.values()]
      .filter((n) => n.connectionId === connectionId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((n) => ({ ...n }));
  }

  async getSessionNamespace(connectionId: string, id: string): Promise<SessionNamespace | null> {
    const ns = this.sessionNamespaces.get(id);
    return ns && ns.connectionId === connectionId ? { ...ns } : null;
  }

  async saveSessionNamespace(ns: SessionNamespace): Promise<SessionNamespace> {
    const existing = this.sessionNamespaces.get(ns.id);
    if (existing && existing.connectionId !== ns.connectionId) {
      throw new Error('Session namespace id belongs to another connection');
    }
    const stored = { ...ns, createdAt: existing ? existing.createdAt : ns.createdAt };
    this.sessionNamespaces.set(ns.id, stored);
    return { ...stored };
  }

  async deleteSessionNamespace(connectionId: string, id: string): Promise<boolean> {
    const ns = this.sessionNamespaces.get(id);
    if (!ns || ns.connectionId !== connectionId) return false;
    return this.sessionNamespaces.delete(id);
  }

  // Command Stats Sample Methods
  private commandStatsSamples: StoredCommandStatsSample[] = [];

  async saveCommandStatsSamples(
    samples: Omit<StoredCommandStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    for (const s of samples) {
      this.commandStatsSamples.push({
        id: randomUUID(),
        connectionId,
        ...s,
      });
    }
    return samples.length;
  }

  async getCommandStatsHistory(
    options: CommandStatsHistoryQueryOptions,
  ): Promise<StoredCommandStatsSample[]> {
    return this.commandStatsSamples
      .filter(
        (s) =>
          s.connectionId === options.connectionId &&
          s.command === options.command &&
          s.capturedAt >= options.startTime &&
          s.capturedAt <= options.endTime,
      )
      .sort((a, b) => a.capturedAt - b.capturedAt)
      .slice(0, options.limit ?? 10_000);
  }

  async pruneOldCommandStatsSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.commandStatsSamples.length;
    if (connectionId) {
      this.commandStatsSamples = this.commandStatsSamples.filter(
        (s) => s.capturedAt >= cutoffTimestamp || s.connectionId !== connectionId,
      );
    } else {
      this.commandStatsSamples = this.commandStatsSamples.filter(
        (s) => s.capturedAt >= cutoffTimestamp,
      );
    }
    return before - this.commandStatsSamples.length;
  }

  // Latency Stats Sample Methods (INFO latencystats)
  private latencyStatsSamples: StoredLatencyStatsSample[] = [];

  async saveLatencyStatsSamples(
    samples: Omit<StoredLatencyStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    for (const s of samples) {
      this.latencyStatsSamples.push({
        id: randomUUID(),
        connectionId,
        ...s,
      });
    }
    return samples.length;
  }

  async getLatencyStatsHistory(
    options: LatencyStatsHistoryQueryOptions,
  ): Promise<StoredLatencyStatsSample[]> {
    // Keep the most-recent `limit` samples PER COMMAND (not a single global cap across all
    // commands, which would starve per-command baselines on busy instances), returned ascending —
    // the regression guard needs the newest samples for freshness/version/consecutive logic.
    const limit = options.limit ?? 10_000;
    // A limit of 0 (or negative) means no rows — mirror SQL `LIMIT 0`. Guard here because
    // `slice(-0)` is `slice(0)`, which would return every row instead of none.
    if (limit <= 0) return [];
    const filtered = this.latencyStatsSamples.filter(
      (s) =>
        s.connectionId === options.connectionId &&
        (!options.command || s.command === options.command) &&
        s.capturedAt >= options.startTime &&
        s.capturedAt <= options.endTime,
    );
    const byCommand = new Map<string, StoredLatencyStatsSample[]>();
    for (const s of filtered) {
      const arr = byCommand.get(s.command) ?? [];
      arr.push(s);
      byCommand.set(s.command, arr);
    }
    const kept: StoredLatencyStatsSample[] = [];
    for (const arr of byCommand.values()) {
      arr.sort((a, b) => a.capturedAt - b.capturedAt);
      kept.push(...arr.slice(-limit));
    }
    return kept.sort((a, b) => a.capturedAt - b.capturedAt);
  }

  async pruneOldLatencyStatsSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.latencyStatsSamples.length;
    if (connectionId) {
      this.latencyStatsSamples = this.latencyStatsSamples.filter(
        (s) => s.capturedAt >= cutoffTimestamp || s.connectionId !== connectionId,
      );
    } else {
      this.latencyStatsSamples = this.latencyStatsSamples.filter(
        (s) => s.capturedAt >= cutoffTimestamp,
      );
    }
    return before - this.latencyStatsSamples.length;
  }

  private replicationDivergenceWindows: StoredReplicationDivergenceWindow[] = [];
  private replicationDivergenceWindowKeys = new Set<string>();

  private replicationDivergenceWindowKey(
    connectionId: string,
    w: Pick<StoredReplicationDivergenceWindow, 'replicaAddr' | 'windowStart' | 'windowEnd'>,
  ): string {
    return JSON.stringify([connectionId, w.replicaAddr, w.windowStart, w.windowEnd]);
  }

  async saveReplicationDivergenceWindows(
    windows: Omit<StoredReplicationDivergenceWindow, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    let saved = 0;
    for (const w of windows) {
      const key = this.replicationDivergenceWindowKey(connectionId, w);
      if (this.replicationDivergenceWindowKeys.has(key)) continue;
      this.replicationDivergenceWindowKeys.add(key);
      this.replicationDivergenceWindows.push({ id: randomUUID(), connectionId, ...w });
      saved++;
    }
    return saved;
  }

  async getReplicationDivergenceWindows(
    options: ReplicationDivergenceWindowQueryOptions,
  ): Promise<StoredReplicationDivergenceWindow[]> {
    const limit = options.limit ?? 10_000;
    if (limit <= 0) return [];
    const byReplica = new Map<string, StoredReplicationDivergenceWindow[]>();
    for (const w of this.replicationDivergenceWindows) {
      if (
        w.connectionId !== options.connectionId ||
        (options.replicaAddr && w.replicaAddr !== options.replicaAddr) ||
        w.windowEnd < options.startTime ||
        w.windowEnd > options.endTime
      ) {
        continue;
      }
      const arr = byReplica.get(w.replicaAddr) ?? [];
      arr.push(w);
      byReplica.set(w.replicaAddr, arr);
    }
    const kept: StoredReplicationDivergenceWindow[] = [];
    for (const arr of byReplica.values()) {
      arr.sort((a, b) => a.windowEnd - b.windowEnd);
      kept.push(...arr.slice(-limit));
    }
    return kept.sort((a, b) => a.windowEnd - b.windowEnd);
  }

  async pruneOldReplicationDivergenceWindows(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.replicationDivergenceWindows.length;
    this.replicationDivergenceWindows = this.replicationDivergenceWindows.filter(
      (w) => w.windowEnd >= cutoffTimestamp || (connectionId !== undefined && w.connectionId !== connectionId),
    );
    this.replicationDivergenceWindowKeys = new Set(
      this.replicationDivergenceWindows.map((w) => this.replicationDivergenceWindowKey(w.connectionId, w)),
    );
    return before - this.replicationDivergenceWindows.length;
  }

  // AI Cache/Memory Sample Methods
  private aiCacheSamples: StoredAiCacheSample[] = [];

  async saveAiCacheSamples(
    samples: Omit<StoredAiCacheSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    for (const s of samples) {
      this.aiCacheSamples.push({
        id: randomUUID(),
        connectionId,
        ...s,
      });
    }
    return samples.length;
  }

  async getAiCacheHistory(options: AiCacheHistoryQueryOptions): Promise<StoredAiCacheSample[]> {
    // Keep the most-recent `limit` samples PER INSTANCE (not a single global cap), ascending.
    const limit = options.limit ?? 10_000;
    if (limit <= 0) return [];
    const filtered = this.aiCacheSamples.filter(
      (s) =>
        (!options.connectionId || s.connectionId === options.connectionId) &&
        (!options.instanceField || s.instanceField === options.instanceField) &&
        (!options.kind || s.kind === options.kind) &&
        (options.startTime === undefined || s.timestamp >= options.startTime) &&
        (options.endTime === undefined || s.timestamp <= options.endTime),
    );
    const byInstance = new Map<string, StoredAiCacheSample[]>();
    for (const s of filtered) {
      const arr = byInstance.get(s.instanceField) ?? [];
      arr.push(s);
      byInstance.set(s.instanceField, arr);
    }
    const kept: StoredAiCacheSample[] = [];
    for (const arr of byInstance.values()) {
      arr.sort((a, b) => a.timestamp - b.timestamp);
      kept.push(...arr.slice(-limit));
    }
    return kept.sort((a, b) => a.timestamp - b.timestamp);
  }

  async pruneOldAiCacheSamples(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    const before = this.aiCacheSamples.length;
    if (connectionId) {
      this.aiCacheSamples = this.aiCacheSamples.filter(
        (s) => s.timestamp >= cutoffTimestamp || s.connectionId !== connectionId,
      );
    } else {
      this.aiCacheSamples = this.aiCacheSamples.filter((s) => s.timestamp >= cutoffTimestamp);
    }
    return before - this.aiCacheSamples.length;
  }

  // OTLP Trace Methods
  // Keyed by `${traceId}:${spanId}` so a save is an O(1) upsert. The previous
  // array + findIndex per span was O(n) per insert, which let an anonymous
  // flood on the public ingest route degrade the event loop as the store grew.
  private otelSpans = new Map<string, StoredOtelSpan>();
  // Running approxOtelSpanBytes total of the store, for the byte budget. Kept
  // in step by setOtelSpan / deleteOtelSpan — every mutation goes through them.
  private otelSpanBytes = 0;

  private setOtelSpan(s: StoredOtelSpan): void {
    const key = `${s.traceId}:${s.spanId}`;
    const prev = this.otelSpans.get(key);
    if (prev) this.otelSpanBytes -= approxOtelSpanBytes(prev);
    this.otelSpans.set(key, s);
    this.otelSpanBytes += approxOtelSpanBytes(s);
  }

  private deleteOtelSpan(key: string, s: StoredOtelSpan): void {
    if (this.otelSpans.delete(key)) this.otelSpanBytes -= approxOtelSpanBytes(s);
  }

  async saveOtelSpans(spans: StoredOtelSpan[]): Promise<number> {
    for (const s of spans) {
      this.setOtelSpan(s);
    }
    this.enforceOtelSpanCap();
    return spans.length;
  }

  /**
   * Hard backstop for the public ingest route: when the store exceeds the
   * cap, evict whole traces oldest-ingested-first down to the low-water mark.
   * Whole traces, never individual spans, so the cap keeps the same no-split
   * invariant as pruneOldOtelSpans. Draining to the low-water mark (not just
   * back to the cap) is what keeps this O(n log n) pass off the event loop on
   * every save once the store sits at the cap under a sustained flood.
   *
   * The same pass enforces the byte budget (otelSpanByteCap): the store holds
   * everything on the heap, so a flood of max-size spans must not OOM the
   * process before the count cap is reached. Eviction drains until both the
   * count and the bytes are at their low-water marks.
   */
  private enforceOtelSpanCap(): void {
    const cap = otelSpanCap();
    const byteCap = otelSpanByteCap();
    if (this.otelSpans.size <= cap && this.otelSpanBytes <= byteCap) return;
    const lowWater = otelSpanLowWaterMark(cap);
    const byteLowWater = Math.floor(byteCap * OTEL_SPAN_CAP_LOW_WATER_RATIO);
    const minIngestByTrace = new Map<string, number>();
    const spanCountByTrace = new Map<string, number>();
    const bytesByTrace = new Map<string, number>();
    for (const s of this.otelSpans.values()) {
      const cur = minIngestByTrace.get(s.traceId);
      if (cur === undefined || s.ingestedAt < cur) minIngestByTrace.set(s.traceId, s.ingestedAt);
      spanCountByTrace.set(s.traceId, (spanCountByTrace.get(s.traceId) ?? 0) + 1);
      bytesByTrace.set(s.traceId, (bytesByTrace.get(s.traceId) ?? 0) + approxOtelSpanBytes(s));
    }
    const oldestFirst = [...minIngestByTrace.entries()].sort((a, b) => a[1] - b[1]);
    const evict = new Set<string>();
    let remaining = this.otelSpans.size;
    let remainingBytes = this.otelSpanBytes;
    for (const [traceId] of oldestFirst) {
      if (remaining <= lowWater && remainingBytes <= byteLowWater) break;
      evict.add(traceId);
      remaining -= spanCountByTrace.get(traceId) ?? 0;
      remainingBytes -= bytesByTrace.get(traceId) ?? 0;
    }
    for (const [key, s] of this.otelSpans) {
      if (evict.has(s.traceId)) this.deleteOtelSpan(key, s);
    }
  }

  async getOtelTraces(options: OtelTraceQueryOptions): Promise<OtelTraceSummary[]> {
    // Group ALL spans by trace first, then filter whole traces by their
    // trace-level start / service — so a boundary trace still gets a complete
    // summary (span count, root, duration) rather than a partial one.
    const byTrace = new Map<string, StoredOtelSpan[]>();
    for (const s of this.otelSpans.values()) {
      // Push into the existing array; spreading it per span is O(n^2) in the
      // trace's span count, so a single large trace (within the cap) froze the
      // UI on every listing.
      const spans = byTrace.get(s.traceId);
      if (spans) spans.push(s);
      else byTrace.set(s.traceId, [s]);
    }
    const summaries: OtelTraceSummary[] = [];
    for (const [traceId, spans] of byTrace) {
      const minStart = Math.min(...spans.map((s) => s.startTimeMs));
      if (options.startTime !== undefined && minStart < options.startTime) continue;
      if (options.endTime !== undefined && minStart > options.endTime) continue;
      if (options.service && !spans.some((s) => s.serviceName === options.service)) continue;

      const root = spans.find((s) => s.parentSpanId === null) ?? null;
      const durationNs = root
        ? root.durationNs
        : (Math.max(...spans.map((s) => s.startTimeMs + s.durationNs / 1_000_000)) - minStart) *
          1_000_000;
      summaries.push({
        traceId,
        rootName: root?.name ?? null,
        serviceName: root?.serviceName ?? spans.find((s) => s.serviceName)?.serviceName ?? null,
        startTimeMs: minStart,
        durationNs: Math.round(durationNs),
        spanCount: spans.length,
        betterdbSpanCount: spans.filter((s) => s.scopeName.startsWith('@betterdb/')).length,
        hasError: spans.some((s) => s.statusCode === 2),
      });
    }
    summaries.sort((a, b) => b.startTimeMs - a.startTimeMs);
    return summaries.slice(0, options.limit ?? 100);
  }

  async getOtelTraceSpans(traceId: string): Promise<StoredOtelSpan[]> {
    return [...this.otelSpans.values()]
      .filter((s) => s.traceId === traceId)
      .sort(
        (a, b) =>
          a.startTimeMs - b.startTimeMs || a.startTimeUnixNano.localeCompare(b.startTimeUnixNano),
      );
  }

  async pruneOldOtelSpans(cutoffTimestamp: number): Promise<number> {
    // Prune whole traces (never split one) by the server-stamped ingest time,
    // NOT the sender-supplied start time: startTimeMs comes from the OTLP
    // payload, so keying retention on it let a far-future value make spans
    // permanently un-prunable (unbounded growth via the public ingest route).
    // A trace ages out a fixed window after its first span was received;
    // later spans cannot extend it.
    const minIngestByTrace = new Map<string, number>();
    for (const s of this.otelSpans.values()) {
      const cur = minIngestByTrace.get(s.traceId);
      if (cur === undefined || s.ingestedAt < cur) minIngestByTrace.set(s.traceId, s.ingestedAt);
    }
    const before = this.otelSpans.size;
    for (const [key, s] of this.otelSpans) {
      if ((minIngestByTrace.get(s.traceId) ?? s.ingestedAt) < cutoffTimestamp) {
        this.deleteOtelSpan(key, s);
      }
    }
    return before - this.otelSpans.size;
  }

  // Vector Index Snapshot Methods
  async saveVectorIndexSnapshots(
    snapshots: VectorIndexSnapshot[],
    connectionId: string,
  ): Promise<number> {
    for (const snapshot of snapshots) {
      this.vectorIndexSnapshots.push({ ...snapshot, connectionId });
    }
    return snapshots.length;
  }

  async getVectorIndexSnapshots(
    options: VectorIndexSnapshotQueryOptions = {},
  ): Promise<VectorIndexSnapshot[]> {
    let filtered = [...this.vectorIndexSnapshots];

    if (options.connectionId) {
      filtered = filtered.filter((e) => e.connectionId === options.connectionId);
    }
    if (options.indexName) {
      filtered = filtered.filter((e) => e.indexName === options.indexName);
    }
    if (options.startTime) {
      filtered = filtered.filter((e) => e.timestamp >= options.startTime!);
    }
    if (options.endTime) {
      filtered = filtered.filter((e) => e.timestamp <= options.endTime!);
    }

    return filtered.sort((a, b) => b.timestamp - a.timestamp).slice(0, options.limit ?? 200);
  }

  async pruneOldVectorIndexSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    const before = this.vectorIndexSnapshots.length;
    if (connectionId) {
      this.vectorIndexSnapshots = this.vectorIndexSnapshots.filter(
        (e) => e.timestamp >= cutoffTimestamp || e.connectionId !== connectionId,
      );
    } else {
      this.vectorIndexSnapshots = this.vectorIndexSnapshots.filter(
        (e) => e.timestamp >= cutoffTimestamp,
      );
    }
    return before - this.vectorIndexSnapshots.length;
  }

  // CVE Inspection Methods
  async saveCveDataset(dataset: StoredCveDataset): Promise<void> {
    this.cveDataset = structuredClone(dataset);
  }

  async getCveDataset(): Promise<StoredCveDataset | null> {
    if (!this.cveDataset) {
      return null;
    }

    return structuredClone(this.cveDataset);
  }

  async saveCveScanResult(result: CveScanResult): Promise<void> {
    const otherConnections = this.cveScanResults.filter((entry) => {
      return entry.connectionId !== result.connectionId;
    });
    const forConnection = this.cveScanResults.filter((entry) => {
      return entry.connectionId === result.connectionId;
    });
    forConnection.push(structuredClone(result));

    const newest = forConnection.reduce((current, entry) => {
      return entry.scannedAt >= current.scannedAt ? entry : current;
    });

    this.cveScanResults = [...otherConnections, newest];
  }

  async getCveScanResult(connectionId: string): Promise<CveScanResult | null> {
    const forConnection = this.cveScanResults.filter((entry) => {
      return entry.connectionId === connectionId;
    });

    if (forConnection.length === 0) {
      return null;
    }

    const newest = forConnection.reduce((current, entry) => {
      return entry.scannedAt >= current.scannedAt ? entry : current;
    });

    return structuredClone(newest);
  }

  async deleteCveScanResult(connectionId: string): Promise<void> {
    this.cveScanResults = this.cveScanResults.filter((entry) => {
      return entry.connectionId !== connectionId;
    });
  }

  // Connection Management Methods (in-memory storage)
  private connections: Map<string, DatabaseConnectionConfig> = new Map();

  async saveConnection(config: DatabaseConnectionConfig): Promise<void> {
    this.connections.set(config.id, config);
  }

  async getConnections(): Promise<DatabaseConnectionConfig[]> {
    return Array.from(this.connections.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  async getConnection(id: string): Promise<DatabaseConnectionConfig | null> {
    return this.connections.get(id) || null;
  }

  async deleteConnection(id: string): Promise<void> {
    this.connections.delete(id);
    this.placementPolicies.delete(id);
    for (const [actionId, action] of this.actions) {
      if (action.connectionId !== id) continue;
      for (const [nodeId, lock] of this.placementLocks) {
        if (lock.actionId === actionId) this.placementLocks.delete(nodeId);
      }
      this.actions.delete(actionId);
    }
    for (const key of this.actionModes.keys()) {
      if (key.startsWith(`${id}\u0000`)) this.actionModes.delete(key);
    }
    for (const key of this.actionIgnores.keys()) {
      if (key.startsWith(`${id}\u0000`)) this.actionIgnores.delete(key);
    }
  }

  async updateConnection(id: string, updates: Partial<DatabaseConnectionConfig>): Promise<void> {
    const config = this.connections.get(id);
    if (config) {
      this.connections.set(id, { ...config, ...updates, updatedAt: Date.now() });
    }
  }

  private agentTokens = new Map<string, AgentToken>();

  async saveAgentToken(token: AgentToken): Promise<void> {
    this.agentTokens.set(token.id, { ...token });
  }

  async getAgentTokens(type?: TokenType): Promise<AgentToken[]> {
    const tokens = Array.from(this.agentTokens.values()).filter((token) => {
      return type === undefined || token.type === type;
    });
    return tokens
      .map((token) => {
        return { ...token };
      })
      .sort((a, b) => {
        return b.createdAt - a.createdAt;
      });
  }

  async getAgentTokenByHash(hash: string): Promise<AgentToken | null> {
    for (const token of this.agentTokens.values()) {
      if (token.tokenHash === hash) {
        return { ...token };
      }
    }
    return null;
  }

  async revokeAgentToken(id: string): Promise<void> {
    const token = this.agentTokens.get(id);
    if (token) {
      token.revokedAt = Date.now();
    }
  }

  async updateAgentTokenLastUsed(id: string): Promise<void> {
    const token = this.agentTokens.get(id);
    if (token) {
      token.lastUsedAt = Date.now();
    }
  }

  // Metric Forecasting Settings

  private metricForecastKey(connectionId: string, metricKind: MetricKind): string {
    return `${connectionId}:${metricKind}`;
  }

  async getMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<MetricForecastSettings | null> {
    return (
      this.metricForecastSettings.get(this.metricForecastKey(connectionId, metricKind)) ?? null
    );
  }

  async saveMetricForecastSettings(
    settings: MetricForecastSettings,
  ): Promise<MetricForecastSettings> {
    this.metricForecastSettings.set(
      this.metricForecastKey(settings.connectionId, settings.metricKind),
      settings,
    );
    return { ...settings };
  }

  async deleteMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<boolean> {
    return this.metricForecastSettings.delete(this.metricForecastKey(connectionId, metricKind));
  }

  async getActiveMetricForecastSettings(): Promise<MetricForecastSettings[]> {
    return [...this.metricForecastSettings.values()].filter((s) => s.enabled);
  }

  private cacheProposals: Map<string, StoredCacheProposal> = new Map();
  private cacheProposalAudit: Map<string, StoredCacheProposalAudit> = new Map();
  private memoryProposals: Map<string, StoredMemoryProposal> = new Map();
  private memoryProposalAudit: Map<string, StoredMemoryProposalAudit> = new Map();
  private captureSessions: Map<string, StoredCaptureSession> = new Map();
  private captureChunks: StoredCaptureChunk[] = [];
  private captureTriggers: Map<string, StoredCaptureTrigger> = new Map();
  private scheduledCaptures: Map<string, StoredScheduledCapture> = new Map();

  private cloneProposal(p: StoredCacheProposal): StoredCacheProposal {
    return structuredClone(p);
  }

  private cloneAudit(a: StoredCacheProposalAudit): StoredCacheProposalAudit {
    return structuredClone(a);
  }

  async createCacheProposal(input: CreateCacheProposalInput): Promise<StoredCacheProposal> {
    const subDiscriminator = pendingProposalSubDiscriminator(input);
    if (subDiscriminator !== null) {
      for (const existing of this.cacheProposals.values()) {
        if (
          existing.status === 'pending' &&
          existing.connection_id === input.connection_id &&
          existing.cache_name === input.cache_name &&
          existing.proposal_type === input.proposal_type &&
          pendingProposalSubDiscriminator(existing) === subDiscriminator
        ) {
          throw new Error(
            `UNIQUE constraint failed: cache_proposals (connection_id, cache_name, proposal_type, sub_discriminator) where status='pending'`,
          );
        }
      }
    }
    const proposedAt = input.proposed_at ?? Date.now();
    const expiresAt = input.expires_at ?? proposedAt + PROPOSAL_DEFAULT_EXPIRY_MS;
    const proposal: StoredCacheProposal = structuredClone({
      ...input,
      reasoning: input.reasoning ?? null,
      status: 'pending',
      proposed_by: input.proposed_by ?? null,
      proposed_at: proposedAt,
      reviewed_by: null,
      reviewed_at: null,
      applied_at: null,
      applied_result: null,
      expires_at: expiresAt,
    });
    this.cacheProposals.set(proposal.id, proposal);
    return this.cloneProposal(proposal);
  }

  async getCacheProposal(id: string): Promise<StoredCacheProposal | null> {
    const found = this.cacheProposals.get(id);
    return found ? this.cloneProposal(found) : null;
  }

  async listCacheProposals(options: ListCacheProposalsOptions): Promise<StoredCacheProposal[]> {
    if (Array.isArray(options.status) && options.status.length === 0) {
      return [];
    }

    let filtered = [...this.cacheProposals.values()].filter(
      (p) => p.connection_id === options.connection_id,
    );

    if (options.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      filtered = filtered.filter((p) => statuses.includes(p.status));
    }
    if (options.cache_name) {
      filtered = filtered.filter((p) => p.cache_name === options.cache_name);
    }
    if (options.cache_type) {
      filtered = filtered.filter((p) => p.cache_type === options.cache_type);
    }
    if (options.proposal_type) {
      filtered = filtered.filter((p) => p.proposal_type === options.proposal_type);
    }

    filtered.sort((a, b) => b.proposed_at - a.proposed_at);
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    return filtered.slice(offset, offset + limit).map((p) => this.cloneProposal(p));
  }

  async updateCacheProposalStatus(
    input: UpdateProposalStatusInput,
  ): Promise<StoredCacheProposal | null> {
    const existing = this.cacheProposals.get(input.id);
    if (!existing) {
      return null;
    }
    if (input.expected_status !== undefined) {
      const allowed = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (allowed.length === 0 || !allowed.includes(existing.status)) {
        return null;
      }
    }
    if (input.proposal_payload !== undefined) {
      const variantSchema = variantPayloadSchemaFor(existing.cache_type, existing.proposal_type);
      variantSchema.parse(input.proposal_payload);
    }
    const updated = structuredClone(existing);
    updated.status = input.status;
    if (input.reviewed_by !== undefined) {
      updated.reviewed_by = input.reviewed_by;
    }
    if (input.reviewed_at !== undefined) {
      updated.reviewed_at = input.reviewed_at;
    }
    if (input.applied_at !== undefined) {
      updated.applied_at = input.applied_at;
    }
    if (input.applied_result !== undefined) {
      updated.applied_result =
        input.applied_result === null ? null : structuredClone(input.applied_result);
    }
    if (input.proposal_payload !== undefined) {
      (updated as { proposal_payload: typeof input.proposal_payload }).proposal_payload =
        structuredClone(input.proposal_payload);
    }
    this.cacheProposals.set(input.id, updated);
    return this.cloneProposal(updated);
  }

  async expireCacheProposalsBefore(now: number): Promise<StoredCacheProposal[]> {
    const expired: StoredCacheProposal[] = [];
    for (const proposal of this.cacheProposals.values()) {
      if (proposal.status === 'pending' && proposal.expires_at <= now) {
        const updated = structuredClone({ ...proposal, status: 'expired' }) as StoredCacheProposal;
        this.cacheProposals.set(proposal.id, updated);
        expired.push(this.cloneProposal(updated));
      }
    }
    return expired;
  }

  async appendCacheProposalAudit(
    input: AppendProposalAuditInput,
  ): Promise<StoredCacheProposalAudit> {
    const audit: StoredCacheProposalAudit = structuredClone({
      id: input.id,
      proposal_id: input.proposal_id,
      event_type: input.event_type,
      event_payload: input.event_payload ?? null,
      event_at: input.event_at ?? Date.now(),
      actor: input.actor ?? null,
      actor_source: input.actor_source,
    });
    this.cacheProposalAudit.set(audit.id, audit);
    return this.cloneAudit(audit);
  }

  async getCacheProposalAudit(proposalId: string): Promise<StoredCacheProposalAudit[]> {
    return [...this.cacheProposalAudit.values()]
      .filter((a) => a.proposal_id === proposalId)
      .sort((a, b) => a.event_at - b.event_at)
      .map((a) => this.cloneAudit(a));
  }

  async createMemoryProposal(input: CreateMemoryProposalInput): Promise<StoredMemoryProposal> {
    const discriminator = memoryForgetTargetDiscriminator(input.proposal_payload);
    for (const existing of this.memoryProposals.values()) {
      // Matched on the stored column, not re-derived from the payload, so this
      // stays equivalent to the partial unique index even when an explicit
      // discriminator is supplied. Null is outside that index, so it never
      // collides here either.
      if (
        existing.status === 'pending' &&
        existing.connection_id === input.connection_id &&
        existing.store_name === input.store_name &&
        existing.target_discriminator !== null &&
        existing.target_discriminator === discriminator
      ) {
        throw new Error(
          `UNIQUE constraint failed: memory_proposals (connection_id, store_name, target) where status='pending'`,
        );
      }
    }
    const proposedAt = input.proposed_at ?? Date.now();
    const expiresAt = input.expires_at ?? proposedAt + MEMORY_PROPOSAL_DEFAULT_EXPIRY_MS;
    const proposal: StoredMemoryProposal = structuredClone({
      ...input,
      reasoning: input.reasoning ?? null,
      status: 'pending',
      proposed_by: input.proposed_by ?? null,
      proposed_at: proposedAt,
      reviewed_by: null,
      reviewed_at: null,
      applying_at: null,
      applied_at: null,
      applied_result: null,
      expires_at: expiresAt,
      target_discriminator: discriminator,
    });
    this.memoryProposals.set(proposal.id, proposal);
    return structuredClone(proposal);
  }

  async getMemoryProposal(id: string): Promise<StoredMemoryProposal | null> {
    const found = this.memoryProposals.get(id);
    return found ? structuredClone(found) : null;
  }

  async listMemoryProposals(options: ListMemoryProposalsOptions): Promise<StoredMemoryProposal[]> {
    if (Array.isArray(options.status) && options.status.length === 0) {
      return [];
    }
    let filtered = [...this.memoryProposals.values()].filter(
      (p) => p.connection_id === options.connection_id,
    );
    if (options.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      filtered = filtered.filter((p) => statuses.includes(p.status));
    }
    if (options.store_name) {
      filtered = filtered.filter((p) => p.store_name === options.store_name);
    }
    filtered.sort((a, b) => b.proposed_at - a.proposed_at);
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    return filtered.slice(offset, offset + limit).map((p) => structuredClone(p));
  }

  async updateMemoryProposalStatus(
    input: UpdateMemoryProposalStatusInput,
  ): Promise<StoredMemoryProposal | null> {
    const existing = this.memoryProposals.get(input.id);
    if (!existing) {
      return null;
    }
    if (input.expected_status !== undefined) {
      const allowed = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (allowed.length === 0 || !allowed.includes(existing.status)) {
        return null;
      }
    }
    const updated = structuredClone(existing);
    updated.status = input.status;
    if (input.reviewed_by !== undefined) {
      updated.reviewed_by = input.reviewed_by;
    }
    if (input.reviewed_at !== undefined) {
      updated.reviewed_at = input.reviewed_at;
    }
    if (input.applying_at !== undefined) {
      updated.applying_at = input.applying_at;
    }
    if (input.applied_at !== undefined) {
      updated.applied_at = input.applied_at;
    }
    if (input.applied_result !== undefined) {
      updated.applied_result =
        input.applied_result === null ? null : structuredClone(input.applied_result);
    }
    if (input.proposal_payload !== undefined) {
      updated.proposal_payload = structuredClone(input.proposal_payload);
    }
    this.memoryProposals.set(input.id, updated);
    return structuredClone(updated);
  }

  async appendMemoryProposalAudit(
    input: AppendMemoryProposalAuditInput,
  ): Promise<StoredMemoryProposalAudit> {
    const audit: StoredMemoryProposalAudit = structuredClone({
      id: input.id,
      proposal_id: input.proposal_id,
      event_type: input.event_type,
      event_payload: input.event_payload ?? null,
      event_at: input.event_at ?? Date.now(),
      actor: input.actor ?? null,
      actor_source: input.actor_source,
    });
    this.memoryProposalAudit.set(audit.id, audit);
    return structuredClone(audit);
  }

  async getMemoryProposalAudit(proposalId: string): Promise<StoredMemoryProposalAudit[]> {
    return [...this.memoryProposalAudit.values()]
      .filter((a) => a.proposal_id === proposalId)
      .sort((a, b) => a.event_at - b.event_at)
      .map((a) => structuredClone(a));
  }

  async expireMemoryProposalsBefore(now: number): Promise<StoredMemoryProposal[]> {
    const expired: StoredMemoryProposal[] = [];
    for (const proposal of this.memoryProposals.values()) {
      if (proposal.status === 'pending' && proposal.expires_at <= now) {
        const updated = structuredClone({ ...proposal, status: 'expired' as const });
        this.memoryProposals.set(proposal.id, updated);
        expired.push(structuredClone(updated));
      }
    }
    return expired;
  }

  async failStaleApplyingMemoryProposalsBefore(cutoff: number): Promise<StoredMemoryProposal[]> {
    const swept: StoredMemoryProposal[] = [];
    for (const proposal of this.memoryProposals.values()) {
      const claimedAt = proposal.applying_at;
      if (proposal.status !== 'applying' || claimedAt === null || claimedAt === undefined) {
        continue;
      }
      if (claimedAt > cutoff) {
        continue;
      }
      const updated = structuredClone({
        ...proposal,
        status: 'failed' as const,
        applied_at: Date.now(),
        applied_result: {
          success: false,
          error: 'apply presumed dead',
          details: { reason: 'stale_apply', partial: 'unknown' },
        },
      });
      this.memoryProposals.set(proposal.id, updated);
      swept.push(structuredClone(updated));
    }
    return swept;
  }

  async countPendingMemoryProposalsByTarget(input: {
    connection_id: string;
    store_name: string;
    target_discriminator: string;
  }): Promise<number> {
    let count = 0;
    for (const proposal of this.memoryProposals.values()) {
      if (
        proposal.status === 'pending' &&
        proposal.connection_id === input.connection_id &&
        proposal.store_name === input.store_name &&
        proposal.target_discriminator === input.target_discriminator
      ) {
        count++;
      }
    }
    return count;
  }

  async saveCaptureSession(session: StoredCaptureSession, connectionId: string): Promise<string> {
    this.captureSessions.set(session.id, { ...session, connectionId });
    return session.id;
  }

  async getCaptureSession(id: string): Promise<StoredCaptureSession | null> {
    const session = this.captureSessions.get(id);
    return session ? { ...session } : null;
  }

  async updateCaptureSession(
    id: string,
    patch: CaptureSessionPatch,
    options: UpdateCaptureSessionOptions = {},
  ): Promise<boolean> {
    const session = this.captureSessions.get(id);
    if (!session) return false;
    if (options.ifStatus !== undefined && session.status !== options.ifStatus) return false;
    if (patch.status !== undefined) session.status = patch.status;
    if (patch.endedAt !== undefined) session.endedAt = patch.endedAt;
    if (patch.durationMs !== undefined) session.durationMs = patch.durationMs;
    if (patch.byteCount !== undefined) session.byteCount = patch.byteCount;
    if (patch.lineCount !== undefined) session.lineCount = patch.lineCount;
    if (patch.terminationReason !== undefined) session.terminationReason = patch.terminationReason;
    if (patch.nodeSegments !== undefined) session.nodeSegments = patch.nodeSegments;
    if (patch.counterSnapshots !== undefined) session.counterSnapshots = patch.counterSnapshots;
    return true;
  }

  async saveCaptureChunk(chunk: StoredCaptureChunk): Promise<number> {
    this.captureChunks.push({ ...chunk, bytes: Buffer.from(chunk.bytes) });
    return 1;
  }

  async getCaptureChunks(sessionId: string): Promise<StoredCaptureChunk[]> {
    return this.captureChunks
      .filter((c) => c.sessionId === sessionId)
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
      .map((c) => ({ ...c, bytes: Buffer.from(c.bytes) }));
  }

  async getCaptureChunkStats(sessionId: string): Promise<CaptureChunkStats | null> {
    let overall: CaptureChunkStats | null = null;
    for (const c of this.captureChunks) {
      if (c.sessionId !== sessionId) continue;
      const bytes = c.bytes.length + 1;
      overall ??= { lastTs: c.lastTs, byteCount: 0, lineCount: 0, byNode: {} };
      overall.lastTs = Math.max(overall.lastTs, c.lastTs);
      overall.byteCount += bytes;
      overall.lineCount += c.lineCount;
      if (c.nodeId) {
        const n = (overall.byNode[c.nodeId] ??= { lastTs: c.lastTs, byteCount: 0, lineCount: 0 });
        n.lastTs = Math.max(n.lastTs, c.lastTs);
        n.byteCount += bytes;
        n.lineCount += c.lineCount;
      }
    }
    return overall;
  }

  async getCaptureSessions(
    options: CaptureSessionQueryOptions = {},
  ): Promise<StoredCaptureSession[]> {
    let sessions = [...this.captureSessions.values()];

    if (options.connectionId) {
      sessions = sessions.filter((s) => s.connectionId === options.connectionId);
    }
    if (options.status) {
      sessions = sessions.filter((s) => s.status === options.status);
    }
    if (options.source) {
      sessions = sessions.filter((s) => s.source === options.source);
    }
    if (options.startedAfter !== undefined) {
      sessions = sessions.filter((s) => s.startedAt >= options.startedAfter!);
    }
    if (options.startedBefore !== undefined) {
      sessions = sessions.filter((s) => s.startedAt <= options.startedBefore!);
    }

    sessions.sort((a, b) => b.startedAt - a.startedAt);

    const offset = options.offset ?? 0;
    const limit = options.limit ?? 100;
    return sessions.slice(offset, offset + limit).map((s) => ({ ...s }));
  }

  async saveCaptureTrigger(trigger: StoredCaptureTrigger): Promise<string> {
    this.captureTriggers.set(trigger.id, { ...trigger });
    return trigger.id;
  }

  async updateCaptureTrigger(
    id: string,
    patch: CaptureTriggerPatch,
    fromStatuses?: readonly CaptureTriggerStatus[],
  ): Promise<boolean> {
    const existing = this.captureTriggers.get(id);
    if (!existing || (fromStatuses && !fromStatuses.includes(existing.status))) {
      return false;
    }
    this.captureTriggers.set(id, { ...existing, ...patch });
    return true;
  }

  async getCaptureTrigger(id: string): Promise<StoredCaptureTrigger | null> {
    const trigger = this.captureTriggers.get(id);
    return trigger ? { ...trigger } : null;
  }

  async getCaptureTriggers(
    options: CaptureTriggerQueryOptions = {},
  ): Promise<StoredCaptureTrigger[]> {
    let triggers = [...this.captureTriggers.values()];
    if (options.connectionId) {
      triggers = triggers.filter((t) => t.connectionId === options.connectionId);
    }
    if (options.status) {
      triggers = triggers.filter((t) => t.status === options.status);
    }
    triggers.sort((a, b) => b.createdAt - a.createdAt);
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 100;
    return triggers.slice(offset, offset + limit).map((t) => ({ ...t }));
  }

  async saveScheduledCapture(schedule: StoredScheduledCapture): Promise<string> {
    this.scheduledCaptures.set(schedule.id, { ...schedule });
    return schedule.id;
  }

  async updateScheduledCapture(id: string, patch: ScheduledCapturePatch): Promise<boolean> {
    const existing = this.scheduledCaptures.get(id);
    if (!existing) {
      return false;
    }
    this.scheduledCaptures.set(id, { ...existing, ...patch });
    return true;
  }

  async deleteScheduledCapture(id: string): Promise<boolean> {
    return this.scheduledCaptures.delete(id);
  }

  async getScheduledCapture(id: string): Promise<StoredScheduledCapture | null> {
    const schedule = this.scheduledCaptures.get(id);
    return schedule ? { ...schedule } : null;
  }

  async getScheduledCaptures(
    options: ScheduledCaptureQueryOptions = {},
  ): Promise<StoredScheduledCapture[]> {
    let schedules = [...this.scheduledCaptures.values()];
    if (options.connectionId) {
      schedules = schedules.filter((s) => s.connectionId === options.connectionId);
    }
    if (options.status) {
      schedules = schedules.filter((s) => s.status === options.status);
    }
    schedules.sort((a, b) => b.createdAt - a.createdAt);
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 100;
    return schedules.slice(offset, offset + limit).map((s) => ({ ...s }));
  }

  async pruneOldCaptureSessions(cutoffTimestamp: number): Promise<number> {
    let pruned = 0;
    for (const [id, session] of this.captureSessions) {
      if (
        session.endedAt !== undefined &&
        session.endedAt < cutoffTimestamp &&
        session.status !== 'running'
      ) {
        this.captureSessions.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  async pruneOldCaptureChunks(cutoffTimestamp: number): Promise<number> {
    const initial = this.captureChunks.length;
    this.captureChunks = this.captureChunks.filter((c) => c.lastTs >= cutoffTimestamp);
    return initial - this.captureChunks.length;
  }

  async pruneOldCaptureTriggers(cutoffTimestamp: number): Promise<number> {
    const terminal = new Set(['fired', 'skipped', 'expired', 'cancelled']);
    let pruned = 0;
    for (const [id, trigger] of this.captureTriggers) {
      if (trigger.createdAt < cutoffTimestamp && terminal.has(trigger.status)) {
        this.captureTriggers.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  async pruneOldScheduledCaptures(cutoffTimestamp: number): Promise<number> {
    let pruned = 0;
    for (const [id, schedule] of this.scheduledCaptures) {
      if (schedule.createdAt < cutoffTimestamp && schedule.status === 'disabled') {
        this.scheduledCaptures.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  getInvitationRepository(): InvitationRepository {
    return this.invitationRepo;
  }

  getActivityRepository(): ActivityRepository {
    return this.activityRepo;
  }

  getLogCaptureGapRepository(): LogCaptureGapRepository {
    return this.logCaptureGapRepo;
  }
}

function sameStepStates(
  steps: ReadonlyArray<{ index: number; state: string }>,
  expected: readonly string[],
): boolean {
  const stored = new Set(steps.map((step) => `${step.index}:${step.state}`));
  return stored.size === expected.length && expected.every((each) => stored.has(each));
}
