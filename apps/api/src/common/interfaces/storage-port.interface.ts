export type { StoredAclEntry, AuditQueryOptions, AuditStats } from '@betterdb/shared';
export type {
  StoredClientSnapshot,
  ClientSnapshotQueryOptions,
  ClientCaptureReadBounds,
  ClientCaptureRowCount,
  ClientCaptureSummary,
  ClientTimeSeriesPoint,
  ClientAnalyticsStats,
  CommandDistributionParams,
  CommandDistributionResponse,
  IdleConnectionsParams,
  IdleConnectionsResponse,
  BufferAnomaliesParams,
  BufferAnomaliesResponse,
  ActivityTimelineParams,
  ActivityTimelineResponse,
  SpikeDetectionParams,
  SpikeDetectionResponse,
  AppSettings,
  SettingsUpdateRequest,
  KeyPatternSnapshot,
  KeyPatternQueryOptions,
  KeyAnalyticsSummary,
  HotKeyEntry,
  HotKeyQueryOptions,
  Webhook,
  WebhookDelivery,
  WebhookEventType,
  DeliveryStatus,
  DatabaseConnectionConfig,
  VectorIndexSnapshot,
  VectorIndexSnapshotQueryOptions,
  StoredAiCacheSample,
  AiCacheHistoryQueryOptions,
  StoredOtelSpan,
  OtelTraceSummary,
  OtelTraceQueryOptions,
} from '@betterdb/shared';
import type {
  DeliveryStatus,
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
  SessionNamespace,
  KvCacheEngineSample,
  KvCacheEngineSource,
  KvCacheFootprintSnapshot,
  KvCacheSettings,
} from '@betterdb/shared';
export type { MetricForecastSettings, MetricKind } from '@betterdb/shared';
export type { StoredCveDataset, CveScanResult } from '@betterdb/shared';
export type {
  CacheType,
  ProposalType,
  ProposalStatus,
  ProposalAuditEvent,
  ActorSource,
  ProposalPayload,
  StoredCacheProposal,
  StoredCacheProposalAudit,
  CreateCacheProposalInput,
  ListCacheProposalsOptions,
  UpdateProposalStatusInput,
  AppendProposalAuditInput,
  AppliedResult,
  StoredMemoryProposal,
  StoredMemoryProposalAudit,
  CreateMemoryProposalInput,
  ListMemoryProposalsOptions,
  UpdateMemoryProposalStatusInput,
  AppendMemoryProposalAuditInput,
} from '@betterdb/shared';
export type {
  CaptureSessionStatus,
  CaptureSessionSource,
  StoredCaptureSession,
  CaptureSessionQueryOptions,
  StoredCaptureChunk,
  CaptureSessionPatch,
  CaptureNodeSegment,
  CaptureTriggerStatus,
  StoredCaptureTrigger,
  CaptureTriggerQueryOptions,
  CaptureTriggerPatch,
  StoredScheduledCapture,
  ScheduledCaptureQueryOptions,
  ScheduledCapturePatch,
} from '@betterdb/shared';
import type { MaintenanceWindowRepository } from './maintenance-window-repository.interface';
import type { InvitationRepository } from './invitation-repository.interface';
import type { ActivityRepository } from './activity-repository.interface';
import type {
  AppSettings,
  AuditQueryOptions,
  AuditStats,
  ClientAnalyticsRollup,
  ClientAnalyticsStats,
  ClientSnapshotGroupRow,
  ClientSnapshotQueryOptions,
  ClientCaptureReadBounds,
  ClientCaptureRowCount,
  ClientCaptureSummary,
  ClientTimeSeriesPoint,
  DatabaseConnectionConfig,
  HotKeyEntry,
  HotKeyQueryOptions,
  KeyAnalyticsSummary,
  KeyPatternQueryOptions,
  KeyPatternSnapshot,
  SettingsUpdateRequest,
  StoredAclEntry,
  StoredClientSnapshot,
  MetricForecastSettings,
  MetricKind,
  StoredCveDataset,
  CveScanResult,
  VectorIndexSnapshot,
  VectorIndexSnapshotQueryOptions,
  StoredAiCacheSample,
  AiCacheHistoryQueryOptions,
  StoredOtelSpan,
  OtelTraceSummary,
  OtelTraceQueryOptions,
  Webhook,
  WebhookDelivery,
  WebhookEventType,
  StoredCacheProposal,
  StoredCacheProposalAudit,
  CreateCacheProposalInput,
  ListCacheProposalsOptions,
  UpdateProposalStatusInput,
  AppendProposalAuditInput,
  StoredMemoryProposal,
  StoredMemoryProposalAudit,
  CreateMemoryProposalInput,
  ListMemoryProposalsOptions,
  UpdateMemoryProposalStatusInput,
  AppendMemoryProposalAuditInput,
  StoredCaptureSession,
  CaptureSessionQueryOptions,
  StoredCaptureChunk,
  CaptureSessionPatch,
  CaptureSessionStatus,
  CaptureTriggerStatus,
  StoredCaptureTrigger,
  CaptureTriggerQueryOptions,
  CaptureTriggerPatch,
  StoredScheduledCapture,
  ScheduledCaptureQueryOptions,
  ScheduledCapturePatch,
} from '@betterdb/shared';
import type { AgentToken, ClusterNodeRef, TokenType } from '@betterdb/shared';

/**
 * Totals over stored capture chunks. byteCount uses CaptureWriter's accounting
 * (line bytes + 1 per line), i.e. SUM(chunk bytes) + one per chunk, so it equals
 * what the writer would have finalized for every flushed line.
 */
export interface CaptureChunkTotals {
  lastTs: number;
  byteCount: number;
  lineCount: number;
}

export interface CaptureChunkStats extends CaptureChunkTotals {
  /** Per node id; chunks without a node id count only in the overall totals. */
  byNode: Record<string, CaptureChunkTotals>;
}

export interface UpdateCaptureSessionOptions {
  /** Compare-and-set: apply the patch only while the stored status equals this. */
  ifStatus?: CaptureSessionStatus;
}

// Anomaly Event Types
export type AnomalyKind = 'upgrade_regression' | 'sustained_degradation';

export interface StoredAnomalyEvent {
  id: string;
  timestamp: number;
  metricType: string;
  anomalyType: string;
  severity: string;
  value: number;
  baseline: number;
  stdDev: number;
  zScore: number;
  threshold: number;
  message: string;
  correlationId?: string;
  relatedMetrics?: string[];
  replicaAddr?: string;
  nodeAddr?: string;
  node?: ClusterNodeRef;
  dedupeKey?: string;
  commands?: string[];
  eventSequence?: number;
  kind?: AnomalyKind;
  retryTrigger?: string;
  fleetEpisodeId?: string;
  clusterWide?: boolean;
  affectedConnections?: number;
  scopeConnections?: number;
  fleetJoinedLate?: boolean;
  resolved: boolean;
  resolvedAt?: number;
  durationMs?: number;
  sourceHost?: string;
  sourcePort?: number;
  connectionId?: string;
  scopeId?: string;
}

// Bulk-Delete Audit Types (one row per execute run; dry-runs are not audited)
export interface StoredBulkDeleteAudit {
  id: string;
  connectionId: string;
  /** Job start time (ms). */
  timestamp: number;
  completedAt: number | null;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  match: string;
  type: string | null;
  scope: 'node' | 'cluster';
  matched: number;
  deleted: number;
  batches: number;
  nodes: number;
  truncated: boolean;
  /** Cluster primaries skipped because they were unreachable. */
  skippedNodes: string[];
  error: string | null;
  sourceHost: string | null;
  sourcePort: number | null;
}

export interface BulkDeleteAuditQueryOptions {
  connectionId?: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
}

export interface StoredCorrelatedGroup {
  correlationId: string;
  timestamp: number;
  pattern: string;
  severity: string;
  diagnosis: string;
  recommendations: string[];
  anomalyCount: number;
  metricTypes: string[];
  sourceHost?: string;
  sourcePort?: number;
  connectionId?: string;
  anomalyIds?: string[];
  scopeId?: string;
}

export interface AnomalyEventCursor {
  timestamp: number;
  id: string;
}

export interface StoredIncidentBoundary {
  scopeId: string;
  startedAt: number;
  anomalyId: string;
  metricType?: string;
  connectionId?: string;
}

export interface IncidentBoundaryQuery {
  scopeIds?: string[];
  startTime: number;
  endTime?: number;
}

export interface AnomalyScopeFilter {
  id: string;
  connectionIds: string[];
}

export interface AnomalyAboutNodeFilter {
  nodeId: string;
  connectionIds: string[];
}

export interface AnomalyQueryOptions {
  startTime?: number;
  endTime?: number;
  severity?: string;
  metricType?: string;
  pattern?: string;
  resolved?: boolean;
  limit?: number;
  offset?: number;
  connectionId?: string;
  aboutNode?: AnomalyAboutNodeFilter;
  order?: 'asc' | 'desc';
  after?: AnomalyEventCursor;
  scope?: AnomalyScopeFilter;
  nodeAddr?: string | null;
  commands?: string[];
  dedupeKeys?: string[];
  excludeFleetMembers?: boolean;
  fleetEpisodeId?: string;
  /** Insert time, epoch ms. A row saved later still matches an older timestamp. */
  savedAfter?: number;
}

export interface CorrelatedGroupQueryOptions
  extends Omit<
    AnomalyQueryOptions,
    'metricType' | 'resolved' | 'order' | 'after' | 'nodeAddr' | 'commands' | 'dedupeKeys' | 'aboutNode'
  > {
  patterns?: string[];
  involvingConnectionId?: string;
}

export interface AnomalyStats {
  totalEvents: number;
  bySeverity: Record<string, number>;
  byMetric: Record<string, number>;
  byPattern: Record<string, number>;
  unresolvedCount: number;
}

// Slow Log Entry Types
/**
 * The server a slow/command log entry was read from. Log IDs are per server
 * process, so entries are tracked and deduplicated per process (`runId`, from
 * INFO server). host/port is where the process was reached; it is only the key
 * when the run id is unavailable (empty).
 */
export interface LogSource {
  host: string;
  port: number;
  runId?: string;
}

export interface StoredSlowLogEntry {
  id: number; // Original slowlog ID from Valkey/Redis
  timestamp: number; // Unix timestamp in seconds
  duration: number; // Microseconds
  command: string[]; // Command name + args (e.g., ['GET', 'key1'])
  clientAddress: string;
  clientName: string;
  capturedAt: number; // When we captured this entry (ms)
  sourceHost: string;
  sourcePort: number;
  /** Server process run id the entry was read from; empty when unknown. */
  sourceRunId?: string;
  connectionId?: string;
}

/**
 * Ordering for slow/command-log queries.
 * - `recent` (default): newest first (`captured_at`/`timestamp` DESC).
 * - `magnitude`: worst offenders first (`duration` DESC). Note `duration` holds
 *   microseconds for `slow` entries and bytes for `large-request`/`large-reply`,
 *   so `magnitude` means "largest value of that log type" in both cases.
 */
export type CommandLogSortBy = 'recent' | 'magnitude';

export interface SlowLogQueryOptions {
  startTime?: number; // Unix timestamp in seconds
  endTime?: number;
  command?: string;
  clientName?: string;
  minDuration?: number; // Microseconds
  limit?: number;
  offset?: number;
  connectionId?: string;
  sortBy?: CommandLogSortBy;
}

// Command Log Entry Types (Valkey-specific)
export type CommandLogType = 'slow' | 'large-request' | 'large-reply';

export interface StoredCommandLogEntry {
  id: number; // Original commandlog ID from Valkey
  timestamp: number; // Unix timestamp in seconds
  duration: number; // Microseconds
  command: string[]; // Command name + args
  clientAddress: string;
  clientName: string;
  type: CommandLogType; // slow, large-request, or large-reply
  capturedAt: number; // When we captured this entry (ms)
  sourceHost: string;
  sourcePort: number;
  /** Server process run id the entry was read from; empty when unknown. */
  sourceRunId?: string;
  connectionId?: string;
}

export interface CommandLogQueryOptions {
  startTime?: number; // Unix timestamp in seconds
  endTime?: number;
  command?: string;
  clientName?: string;
  type?: CommandLogType;
  minDuration?: number; // Microseconds
  limit?: number;
  offset?: number;
  connectionId?: string;
  sortBy?: CommandLogSortBy;
}

// Latency Snapshot Types
export interface StoredLatencySnapshot {
  id: string; // UUID
  timestamp: number; // When we captured this snapshot (ms)
  eventName: string;
  latestEventTimestamp: number; // Unix timestamp from LATENCY LATEST
  maxLatency: number; // Milliseconds, as LATENCY LATEST reports it
  connectionId?: string;
}

export interface LatencySnapshotQueryOptions {
  connectionId?: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
  offset?: number;
}

export interface StoredLatencyHistogram {
  id: string;
  timestamp: number;
  data: Record<string, { calls: number; histogram: Record<string, number> }>;
  connectionId?: string;
}

// Command Stats Sample Types
export interface StoredCommandStatsSample {
  id: string;
  connectionId: string;
  command: string;
  callsTotal: number;
  usecTotal: number | null;
  usecPerCall: number | null;
  rejectedCalls: number | null;
  failedCalls: number | null;
  callsDelta: number;
  usecDelta: number | null;
  intervalMs: number;
  capturedAt: number;
}

export interface CommandStatsHistoryQueryOptions {
  connectionId: string;
  command: string;
  startTime: number;
  endTime: number;
  limit?: number;
}

// Latency Stats Sample Types (INFO latencystats, per-command p50/p99/p99.9)
export interface StoredLatencyStatsSample {
  id: string;
  connectionId: string;
  command: string;
  p50Us: number;
  p99Us: number;
  p999Us: number;
  serverVersion: string;
  capturedAt: number;
}

export interface LatencyStatsHistoryQueryOptions {
  connectionId: string;
  /** Optional so the regression detector can pull all commands in one query. */
  command?: string;
  startTime: number;
  endTime: number;
  /**
   * Max rows to keep PER COMMAND (most-recent within the window). Without a `command` filter the
   * cap is applied per command, not across the combined result — otherwise a busy instance with
   * many tracked commands would keep only a short shared slice per command and the regression
   * baselines (6h/≥5 upgrade, 24h/≥30 sustained) would be starved despite older rows in storage.
   * Default 10,000.
   */
  limit?: number;
}

export interface StoredReplicationDivergenceWindow {
  id: string;
  connectionId: string;
  replicaAddr: string;
  windowStart: number;
  windowEnd: number;
  gapBytes: number;
  bytesPerSec: number | null;
  secondsBehind: number | null;
  replicaGapBytes: number | null;
  replicaView: ReplicaViewStatus | null;
}

export type ReplicaViewStatus = 'ok' | 'unreachable' | 'replid_mismatch' | 'not_replica';

export interface ReplicationDivergenceWindowQueryOptions {
  connectionId: string;
  replicaAddr?: string;
  startTime: number;
  endTime: number;
  limit?: number;
}

// Memory Snapshot Types
export interface StoredMemorySnapshot {
  id: string; // UUID
  timestamp: number; // When we captured this snapshot (ms)
  usedMemory: number;
  usedMemoryRss: number | null;
  usedMemoryPeak: number | null;
  memFragmentationRatio: number | null;
  maxmemory: number;
  allocatorFragRatio: number | null;
  opsPerSec: number;
  cpuSys: number;
  cpuUser: number;
  ioThreadedReads: number | null;
  ioThreadedWrites: number | null;
  connectedClients?: number | null;
  maxclients?: number | null;
  totalKeys?: number | null;
  connectionId?: string;
}

export interface StoredScalingReadinessScore {
  id: string;
  connectionId: string;
  timestamp: number;
  score: number;
  band: ReadinessBand;
  bindingDimension: ReadinessDimensionKey | null;
  dimensions: ReadinessDimension[];
}

export interface ScalingReadinessScoreQuery {
  connectionId: string;
  from?: number;
  to?: number;
  limit?: number;
}

export interface ClusterNodeLoadSampleQuery {
  clusterId: string;
  from: number;
  to: number;
  limit?: number;
}

// latestStoredAt is the cursor for the next read. earliestTimestamp is the oldest
// sample committed after that cursor, so a cached hour can be read again.
export interface ClusterNodeLoadWatermark {
  latestStoredAt: number;
  earliestTimestamp: number | null;
}

export interface StoredKvCacheEngine {
  id: string;
  connectionId: string;
  name: string;
  source: KvCacheEngineSource;
  scrapeUrl: string | null;
  scrapeAuthHeader: string | null;
  scrapeAuthEncrypted: boolean;
  otlpEngineId: string | null;
  enabled: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  lastError: string | null;
}

export interface KvCacheRangeQuery {
  connectionId: string;
  from?: number;
  to?: number;
  limit?: number;
}

export interface KvCacheFootprintQuery extends KvCacheRangeQuery {
  bucketMs?: number;
}

export interface KvCacheSampleQuery extends KvCacheRangeQuery {
  engineId?: string;
  modelName?: string;
  bucketMs?: number;
}

export interface KvCacheSampleTotals {
  requestedTokens: number;
  hitTokens: number;
}

export interface MemorySnapshotQueryOptions {
  connectionId?: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
  offset?: number;
}

/**
 * Common fields shared between StoredSlowLogEntry and StoredCommandLogEntry
 * that can be mapped to SlowLogEntry for pattern analysis.
 */
interface StoredLogEntryBase {
  id: number;
  timestamp: number;
  duration: number;
  command: string[];
  clientAddress: string;
  clientName: string;
}

/**
 * Converts a stored log entry (slowlog or commandlog) to SlowLogEntry format
 * for use with the pattern analyzer.
 */
export function toSlowLogEntry(entry: StoredLogEntryBase): {
  id: number;
  timestamp: number;
  duration: number;
  command: string[];
  clientAddress: string;
  clientName: string;
} {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    duration: entry.duration,
    command: entry.command,
    clientAddress: entry.clientAddress,
    clientName: entry.clientName,
  };
}

export interface PlacementActionExpect {
  gateDecisions?: number;
  anomalyEventIds?: number;
  rolledBackBy?: string | null;
}

export interface PlacementCreateOptions {
  aloneOnConnection?: boolean;
}

export interface PlacementRollbackLink {
  from: readonly PlacementActionState[];
  rolledBackBy: string | null;
}

export interface StoragePort {
  initialize(): Promise<void>;
  close(): Promise<void>;
  isReady(): boolean;

  // ACL/Audit Methods - connectionId required for writes, optional filter for reads
  saveAclEntries(entries: StoredAclEntry[], connectionId: string): Promise<number>;
  getAclEntries(options?: AuditQueryOptions): Promise<StoredAclEntry[]>;
  getAuditStats(startTime?: number, endTime?: number, connectionId?: string): Promise<AuditStats>;
  pruneOldEntries(olderThanSeconds: number, connectionId?: string): Promise<number>;

  // Client Analytics Methods - connectionId required for writes, optional filter for reads
  saveClientSnapshot(clients: StoredClientSnapshot[], connectionId: string): Promise<number>;
  getClientSnapshots(options?: ClientSnapshotQueryOptions): Promise<StoredClientSnapshot[]>;
  /**
   * The client snapshots captured in [since, until], replica and master links left out, aggregated
   * for retry attribution: per capture, the connections per (name, user, ip) with the oldest age and
   * the highest numeric client id over the whole capture; per connection (client_id, addr), when it
   * opened (the earliest captured_at - age) and its first capture. Each connection takes the name
   * and user of its newest row in the range, so a client captured before it ran CLIENT SETNAME
   * counts under the name it set later. The monitor's own connections are in, like any other.
   * Captures in [bounds.skipFrom, bounds.skipTo) are not read, so the read is two index ranges;
   * a read that matches more than bounds.maxRows rows stops there and aggregates nothing
   * (`truncated`), so its cost does not grow with the range.
   */
  getClientCaptureSummary(
    connectionId: string,
    since: number,
    until: number,
    bounds: ClientCaptureReadBounds,
  ): Promise<ClientCaptureSummary>;
  /**
   * The client_snapshots rows of each capture that getClientCaptureSummary with the same range and
   * skipped captures would read, so a caller can pick a range that fits its row bound. Replica and
   * master links are counted too: it reads only the (connection_id, captured_at) index, and its
   * counts are an upper bound of the rows the summary aggregates.
   */
  getClientCaptureRowCounts(
    connectionId: string,
    since: number,
    until: number,
    skip: Pick<ClientCaptureReadBounds, 'skipFrom' | 'skipTo'>,
  ): Promise<ClientCaptureRowCount[]>;
  getClientTimeSeries(
    startTime: number,
    endTime: number,
    bucketSizeMs?: number,
    connectionId?: string,
  ): Promise<ClientTimeSeriesPoint[]>;
  /**
   * Aggregate stats over raw client_snapshots rows with captured_at in [startTime, endTime].
   * Callers must pass both bounds (and normally a connectionId): the read is a single pass over every
   * matching row, so an unbounded call scans the connection's (or the whole table's) history.
   * Historical / scrape-time reads should merge rollups instead. Semantics: byName / byUser
   * track only non-empty values, byUserAndName only pairs where both are non-empty
   * (keyed `${user}:${name}`); current = count in the latest batch in range; peak = largest
   * single batch (ties resolve to the earliest captured_at); avgAge = mean over rows;
   * uniqueIps counts addr up to the first ':'; timeRange is null when no rows match.
   */
  getClientAnalyticsStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsStats>;
  getClientConnectionHistory(
    identifier: { name?: string; user?: string; addr?: string },
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<StoredClientSnapshot[]>;
  pruneOldClientSnapshots(olderThanTimestamp: number, connectionId?: string): Promise<number>;

  // Client Analytics Rollups - fed by ClientAnalyticsRollupService, read by Prometheus and the UI.
  // Every raw read below is bounded by connection and a captured_at range and must be served by the
  // (connection_id, captured_at) index; none may scan the whole table.
  /** Oldest and newest captured_at for one connection, or null when it has no rows. */
  getClientSnapshotBounds(connectionId: string): Promise<{ earliest: number; latest: number } | null>;
  /**
   * Smallest captured_at among one connection's rows with captured_at > afterExclusive, or null when
   * none is newer. A single probe of the (connection_id, captured_at) index; lets the aggregator jump
   * over an empty gap (monitor downtime) instead of walking it chunk by chunk.
   */
  getClientSnapshotNextCapturedAt(connectionId: string, afterExclusive: number): Promise<number | null>;
  /** Raw rows with captured_at > startExclusive AND captured_at <= endInclusive, grouped by (captured_at, name, user, ip), ordered by captured_at ascending. */
  getClientSnapshotGroups(
    connectionId: string,
    startExclusive: number,
    endInclusive: number,
  ): Promise<ClientSnapshotGroupRow[]>;
  /** Insert or replace whole bucket rows keyed by (connectionId, bucketStart). */
  upsertClientAnalyticsRollups(rollups: ClientAnalyticsRollup[]): Promise<void>;
  /** Bucket rows with bucketStart in [startBucket, endBucket] inclusive, ordered by bucketStart then connectionId. Omitting connectionId returns every connection's rows. */
  getClientAnalyticsRollups(
    startBucket: number,
    endBucket: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsRollup[]>;
  /** Newest lastCapturedAt among a connection's bucket rows, or null when it has none. */
  getClientAnalyticsRollupWatermark(connectionId: string): Promise<number | null>;
  /** Oldest bucketStart among a connection's bucket rows, or null when it has none. */
  getClientAnalyticsRollupFloor(connectionId: string): Promise<number | null>;
  /**
   * Largest peakConnections among a connection's bucket rows with bucketStart >= sinceBucket, with its
   * peakCapturedAt; ties resolve to the earliest peakCapturedAt. Null when no row matches. Reads only the
   * two numeric columns over the primary-key range, never the JSON columns.
   */
  getClientAnalyticsRollupPeak(
    connectionId: string,
    sinceBucket: number,
  ): Promise<{ peak: number; capturedAt: number } | null>;
  pruneOldClientAnalyticsRollups(olderThanBucketStart: number, connectionId?: string): Promise<number>;
  /** True once the (connection_id, captured_at) index on client_snapshots exists and is valid (always true on adapters that build it synchronously). */
  isClientSnapshotIndexReady(): Promise<boolean>;

  // Anomaly Methods - connectionId required for writes, optional filter for reads
  saveAnomalyEvent(event: StoredAnomalyEvent, connectionId: string): Promise<string>;
  saveAnomalyEventIfNoneOpen(event: StoredAnomalyEvent, connectionId: string): Promise<boolean>;
  saveAnomalyEvents(events: StoredAnomalyEvent[], connectionId: string): Promise<number>;
  getAnomalyEvents(options?: AnomalyQueryOptions): Promise<StoredAnomalyEvent[]>;
  getAnomalyStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AnomalyStats>;
  /**
   * Mark an anomaly resolved. Idempotent: returns true when the anomaly is
   * resolved (whether this call changed it or it was already resolved), and
   * false only when no anomaly with that id exists.
   */
  resolveAnomaly(id: string, resolvedAt: number): Promise<boolean>;
  /**
   * Resolve an anomaly only if it is still open. Returns true only when this
   * call resolved it, so a caller can tell it apart from one already resolved.
   */
  resolveOpenAnomaly(id: string, resolvedAt: number): Promise<boolean>;
  pruneOldAnomalyEvents(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  saveCorrelatedGroup(group: StoredCorrelatedGroup, connectionId: string): Promise<string>;
  getCorrelatedGroups(options?: CorrelatedGroupQueryOptions): Promise<StoredCorrelatedGroup[]>;
  getCorrelatedGroupMembers(
    correlationIds: string[],
    anomalyIds: string[],
    maxPerGroup: number,
    maxRows: number,
  ): Promise<StoredAnomalyEvent[]>;
  pruneOldCorrelatedGroups(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  saveIncidentBoundaries(boundaries: StoredIncidentBoundary[]): Promise<number>;

  getIncidentBoundaries(query: IncidentBoundaryQuery): Promise<StoredIncidentBoundary[]>;

  pruneOldIncidentBoundaries(cutoffTimestamp: number): Promise<number>;

  // Key Analytics Methods - connectionId required for writes, optional filter for reads
  saveKeyPatternSnapshots(snapshots: KeyPatternSnapshot[], connectionId: string): Promise<number>;
  getKeyPatternSnapshots(options?: KeyPatternQueryOptions): Promise<KeyPatternSnapshot[]>;
  getKeyAnalyticsSummary(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
    db?: number,
  ): Promise<KeyAnalyticsSummary | null>;
  getKeyPatternTrends(
    pattern: string,
    startTime: number,
    endTime: number,
    connectionId?: string,
    db?: number,
  ): Promise<
    Array<{
      timestamp: number;
      keyCount: number;
      memoryBytes: number;
      staleCount: number;
    }>
  >;
  pruneOldKeyPatternSnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number>;
  /** Distinct logical database indexes present in stored key-pattern snapshots. */
  getKeyAnalyticsDatabases(connectionId?: string): Promise<number[]>;

  // Hot Key Stats Methods - connectionId required for writes, optional filter for reads
  saveHotKeys(entries: HotKeyEntry[], connectionId: string): Promise<number>;
  getHotKeys(options?: HotKeyQueryOptions): Promise<HotKeyEntry[]>;
  /**
   * Distinct logical database indexes present in stored hot-key stats. Separate
   * from getKeyAnalyticsDatabases because hot-key / composite rows live in
   * hot_key_stats, which can diverge from key_pattern_snapshots.
   */
  getHotKeyDatabases(connectionId?: string): Promise<number[]>;
  pruneOldHotKeys(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // Settings Methods (global, not connection-scoped)
  getSettings(): Promise<AppSettings | null>;
  saveSettings(settings: AppSettings): Promise<AppSettings>;
  updateSettings(updates: Partial<AppSettings>): Promise<AppSettings>;

  // Webhook Methods - connectionId optional filter for scoping webhooks to connections
  createWebhook(webhook: Omit<Webhook, 'id' | 'createdAt' | 'updatedAt'>): Promise<Webhook>;
  getWebhook(id: string): Promise<Webhook | null>;
  getWebhooksByInstance(connectionId?: string): Promise<Webhook[]>;
  getWebhooksByEvent(event: WebhookEventType, connectionId?: string): Promise<Webhook[]>;
  /** Enabled webhooks for the event that are scoped to a connection, whichever it is. */
  getScopedWebhooksByEvent(event: WebhookEventType): Promise<Webhook[]>;
  updateWebhook(
    id: string,
    updates: Partial<Omit<Webhook, 'id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<Webhook | null>;
  deleteWebhook(id: string): Promise<boolean>;

  // Webhook Delivery Methods - connectionId optional filter
  createDelivery(delivery: Omit<WebhookDelivery, 'id' | 'createdAt'>): Promise<WebhookDelivery>;
  getDelivery(id: string): Promise<WebhookDelivery | null>;
  getDeliveriesByWebhook(
    webhookId: string,
    limit?: number,
    offset?: number,
    status?: DeliveryStatus,
    /** Leave out rows with this status before paging (health ignores SUPPRESSED). */
    excludeStatus?: DeliveryStatus,
  ): Promise<WebhookDelivery[]>;
  updateDelivery(
    id: string,
    updates: Partial<Omit<WebhookDelivery, 'id' | 'webhookId' | 'createdAt'>>,
  ): Promise<boolean>;
  getRetriableDeliveries(limit?: number, connectionId?: string): Promise<WebhookDelivery[]>;
  pruneOldDeliveries(cutoffTimestamp: number, connectionId?: string): Promise<number>;
  /**
   * For maintenance-window lifecycle rebuild: the newest delivery per
   * (connection_id, event_type, subject, status class) for the given events, where
   * the subject is the replica for divergence events ('' otherwise), the class is
   * 'suppressed', 'accepted' (success | retrying | pending) or 'other', and
   * "newest" is by payload timestamp, then insert time.
   * No time bound and no row cap: the result is at most connections × events × 3.
   */
  getLatestLifecycleDeliveries(events: WebhookEventType[]): Promise<WebhookDelivery[]>;

  // Bulk-Delete Audit Methods - one row per execute run
  saveBulkDeleteAudit(record: StoredBulkDeleteAudit): Promise<string>;
  getBulkDeleteAudits(options?: BulkDeleteAuditQueryOptions): Promise<StoredBulkDeleteAudit[]>;
  /**
   * Reconcile rows left 'running' by a crashed/restarted process: set them to
   * 'failed' with the given error/timestamp. Returns the number updated.
   */
  markInterruptedBulkDeleteRuns(error: string, completedAt: number): Promise<number>;

  // Slow Log Methods - connectionId required for writes, optional filter for reads
  saveSlowLogEntries(entries: StoredSlowLogEntry[], connectionId: string): Promise<number>;
  getSlowLogEntries(options?: SlowLogQueryOptions): Promise<StoredSlowLogEntry[]>;
  getLatestSlowLogId(connectionId?: string, source?: LogSource): Promise<number | null>;
  pruneOldSlowLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // Command Log Methods (Valkey-specific) - connectionId required for writes, optional filter for reads
  saveCommandLogEntries(entries: StoredCommandLogEntry[], connectionId: string): Promise<number>;
  getCommandLogEntries(options?: CommandLogQueryOptions): Promise<StoredCommandLogEntry[]>;
  getLatestCommandLogId(type: CommandLogType, connectionId?: string, source?: LogSource): Promise<number | null>;
  pruneOldCommandLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number>;
  /** Whether any slow or command log entry of the connection was stored under a run id. */
  hasRunIdLogEntries(connectionId: string): Promise<boolean>;

  // Latency Snapshot Methods - connectionId required for writes, optional filter for reads
  saveLatencySnapshots(snapshots: StoredLatencySnapshot[], connectionId: string): Promise<number>;
  getLatencySnapshots(options?: LatencySnapshotQueryOptions): Promise<StoredLatencySnapshot[]>;
  pruneOldLatencySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // Latency Histogram Methods
  saveLatencyHistogram(histogram: StoredLatencyHistogram, connectionId: string): Promise<number>;
  getLatencyHistograms(options?: {
    connectionId?: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
  }): Promise<StoredLatencyHistogram[]>;
  pruneOldLatencyHistograms(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // Memory Snapshot Methods - connectionId required for writes, optional filter for reads
  saveMemorySnapshots(snapshots: StoredMemorySnapshot[], connectionId: string): Promise<number>;
  getMemorySnapshots(options?: MemorySnapshotQueryOptions): Promise<StoredMemorySnapshot[]>;
  pruneOldMemorySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  saveScalingReadinessScore(score: StoredScalingReadinessScore): Promise<void>;
  getScalingReadinessScores(query: ScalingReadinessScoreQuery): Promise<StoredScalingReadinessScore[]>;
  pruneOldScalingReadinessScores(cutoffTimestamp: number, connectionId?: string): Promise<number>;
  getScalingReadinessSettings(connectionId: string): Promise<ScalingReadinessSettings | null>;
  saveScalingReadinessSettings(settings: ScalingReadinessSettings): Promise<ScalingReadinessSettings>;

  // Scaling recommendation: the per-primary series, keyed by cluster id (the seed
  // connection id in the first version), and the stored evaluation and recommendations.
  saveClusterNodeLoadSamples(samples: ClusterNodeLoadSample[]): Promise<void>;
  // Ascending by timestamp. The limit keeps the newest rows.
  getClusterNodeLoadSamples(query: ClusterNodeLoadSampleQuery): Promise<ClusterNodeLoadSample[]>;
  // A cursor over samples in the range, and the earliest sample committed after it.
  // On Postgres the cursor is the oldest transaction still in progress, so a row that
  // commits later stays at or beyond it. On SQLite and memory it is the insert clock,
  // which moves only once the write is visible. Postgres and SQLite read a marker
  // written with the sample, so a quiet minute does not scan the history. Rows from
  // before the cursor existed have none.
  clusterNodeLoadWatermark(
    query: ClusterNodeLoadSampleQuery & { storedAfter: number },
  ): Promise<ClusterNodeLoadWatermark>;
  getClusterLoadTotals(query: ClusterNodeLoadSampleQuery): Promise<ClusterLoadTotal[]>;
  pruneOldClusterNodeLoadSamples(cutoffTimestamp: number, clusterId?: string): Promise<number>;
  getScaleEvaluation(clusterId: string): Promise<ScaleEvaluation | null>;
  saveScaleEvaluation(evaluation: ScaleEvaluation): Promise<void>;
  getScaleRecommendationSettings(clusterId: string): Promise<StoredScaleRecommendationSettings | null>;
  saveScaleRecommendationSettings(
    stored: StoredScaleRecommendationSettings,
  ): Promise<StoredScaleRecommendationSettings>;
  // Null when the cluster already has an open recommendation in that direction, or when
  // a scale-in record is opened while a scale-out record is still active.
  createScaleRecommendation(record: ScaleRecommendation): Promise<ScaleRecommendation | null>;
  // Creates and updates in one transaction. A scale-out that is opened clears every
  // open scale-in the updates did not already close. A scale-in that changed after that
  // scale-out was evaluated conflicts instead of being cleared. A scale-in create during
  // the cooldown after a safety clear conflicts the same way. applied is false when a
  // create conflicts or an update lost its revision, and nothing is written.
  applyScaleRecommendationWrites(write: {
    creates: ScaleRecommendation[];
    updates: ScaleRecommendation[];
    expectedSettings?: { clusterId: string; enabled: boolean; scaleIn: boolean };
  }): Promise<{ applied: boolean; cleared: ScaleRecommendation[] }>;
  // Writes the record only when the stored row still has record.revision, and bumps it.
  // False when another writer changed the row since it was read.
  updateScaleRecommendation(record: ScaleRecommendation): Promise<boolean>;
  getScaleRecommendation(id: string): Promise<ScaleRecommendation | null>;
  // Newest first.
  listScaleRecommendations(query: ScaleRecommendationQuery): Promise<ScaleRecommendation[]>;
  // Closed recommendations whose close is older than the cutoff, except one acted on
  // whose verdict is still pending.
  pruneOldScaleRecommendations(cutoffTimestamp: number): Promise<number>;

  getPlacementPolicy(connectionId: string): Promise<PlacementPolicy | null>;
  listPlacementPolicies(): Promise<PlacementPolicy[]>;
  savePlacementMode(write: PlacementModeWrite): Promise<PlacementModeSaved | null>;
  savePlacementSettings(
    write: PlacementSettingsWrite,
    expectedVersion: number,
  ): Promise<PlacementPolicy | null>;
  savePlacementPause(write: PlacementPauseWrite): Promise<PlacementPauseSaved>;
  pausePlacementAuto(write: PlacementAutoPauseWrite): Promise<PlacementPolicy | null>;
  dropPlacementAuto(write: PlacementAutoDropWrite): Promise<PlacementPolicy | null>;
  createPlacementAction(action: PlacementAction, steps: PlacementStep[]): Promise<PlacementAction>;
  createPlacementActionIfNoneOpen(
    action: PlacementAction,
    steps: PlacementStep[],
    options?: PlacementCreateOptions,
  ): Promise<PlacementAction | null>;
  createPlacementRollback(
    rollback: PlacementAction,
    steps: PlacementStep[],
    link: PlacementRollbackLink,
  ): Promise<{ rollback: PlacementAction; original: PlacementAction } | null>;
  getPlacementAction(
    id: string,
  ): Promise<{ action: PlacementAction; steps: PlacementStep[] } | null>;
  listPlacementActions(
    connectionId: string,
    params: PlacementActionListParams,
  ): Promise<PlacementActionPage>;
  listOpenPlacementActions(): Promise<PlacementAction[]>;
  transitionPlacementAction(
    id: string,
    from: readonly PlacementActionState[],
    patch: PlacementActionPatch,
    expect?: PlacementActionExpect,
  ): Promise<PlacementAction | null>;
  updatePlacementStep(
    actionId: string,
    index: number,
    from: readonly PlacementStepState[] | null,
    patch: PlacementStepPatch,
    claim?: PlacementStepClaimHeld,
  ): Promise<PlacementStep | null>;
  claimPlacementStep(
    actionId: string,
    index: number,
    claim: PlacementStepClaim,
  ): Promise<PlacementStep | null>;
  freeOrphanedPlacementLocks(): Promise<number>;
  placementStepsSince(connectionId: string, since: number): Promise<PlacementStepRead[]>;
  prunePlacementActions(before: number): Promise<number>;

  // Actions
  getActionModes(connectionId: string): Promise<ActionModeRecord[]>;
  // Saving a mode clears a drop, and stores the opt-in when given (null clears it).
  saveActionMode(
    connectionId: string,
    kind: string,
    mode: ActionMode,
    updatedAt: number,
    autoOptIn?: ActionAutoOptIn | null,
  ): Promise<void>;
  // Sets a kind from Auto to Approve and stores why, only while it is in Auto under the
  // opt-in made at optInAt. False when another writer got there first.
  dropActionAuto(connectionId: string, kind: string, optInAt: number, drop: ActionAutoDrop): Promise<boolean>;
  createActionIfNoneOpen(action: Action): Promise<Action | null>;
  getAction(id: string): Promise<Action | null>;
  listActions(connectionId: string | null, params: ActionListParams): Promise<ActionPage>;
  listOpenActions(): Promise<Action[]>;
  transitionAction(id: string, from: readonly ActionState[], patch: ActionPatch): Promise<Action | null>;
  getNodeLockHolders(nodeIds: readonly string[]): Promise<Record<string, string>>;
  freeOrphanedActionLocks(): Promise<number>;
  pruneActions(before: number): Promise<number>;
  listActionIgnores(connectionId: string, kind?: string): Promise<ActionIgnore[]>;
  // False when the ignore was already stored.
  addActionIgnore(ignore: ActionIgnore): Promise<boolean>;
  removeActionIgnore(connectionId: string, kind: string, key: string): Promise<boolean>;

  saveKvCacheFootprintSnapshot(snapshot: KvCacheFootprintSnapshot): Promise<void>;
  getKvCacheFootprintSnapshots(query: KvCacheFootprintQuery): Promise<KvCacheFootprintSnapshot[]>;
  pruneOldKvCacheFootprintSnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number>;
  saveKvCacheEngineSamples(samples: KvCacheEngineSample[]): Promise<void>;
  getKvCacheEngineSamples(query: KvCacheSampleQuery): Promise<KvCacheEngineSample[]>;
  getKvCacheSampleTotals(query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>): Promise<KvCacheSampleTotals>;
  pruneOldKvCacheEngineSamples(cutoffTimestamp: number, connectionId?: string): Promise<number>;
  deleteKvCacheEngineSamples(engineId: string): Promise<void>;
  saveKvCacheEngine(engine: StoredKvCacheEngine): Promise<StoredKvCacheEngine>;
  getKvCacheEngines(connectionId?: string): Promise<StoredKvCacheEngine[]>;
  getKvCacheEngine(id: string): Promise<StoredKvCacheEngine | null>;
  deleteKvCacheEngine(id: string): Promise<boolean>;
  getKvCacheSettings(connectionId: string): Promise<KvCacheSettings | null>;
  saveKvCacheSettings(settings: KvCacheSettings): Promise<KvCacheSettings>;
  deleteKvCacheConnectionData(connectionId: string): Promise<void>;

  listSessionNamespaces(connectionId: string): Promise<SessionNamespace[]>;
  getSessionNamespace(connectionId: string, id: string): Promise<SessionNamespace | null>;
  saveSessionNamespace(ns: SessionNamespace): Promise<SessionNamespace>;
  deleteSessionNamespace(connectionId: string, id: string): Promise<boolean>;

  // Command Stats Sample Methods - connectionId required for writes
  saveCommandStatsSamples(
    samples: Omit<StoredCommandStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number>;
  getCommandStatsHistory(options: CommandStatsHistoryQueryOptions): Promise<StoredCommandStatsSample[]>;
  pruneOldCommandStatsSamples(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // Latency Stats Sample Methods (INFO latencystats) - connectionId required for writes
  saveLatencyStatsSamples(
    samples: Omit<StoredLatencyStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number>;
  getLatencyStatsHistory(options: LatencyStatsHistoryQueryOptions): Promise<StoredLatencyStatsSample[]>;
  pruneOldLatencyStatsSamples(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  saveReplicationDivergenceWindows(
    windows: Omit<StoredReplicationDivergenceWindow, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number>;
  getReplicationDivergenceWindows(
    options: ReplicationDivergenceWindowQueryOptions,
  ): Promise<StoredReplicationDivergenceWindow[]>;
  pruneOldReplicationDivergenceWindows(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // AI Cache/Memory Sample Methods (AI Cache & Memory observability) - connectionId required for writes
  saveAiCacheSamples(
    samples: Omit<StoredAiCacheSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number>;
  getAiCacheHistory(options: AiCacheHistoryQueryOptions): Promise<StoredAiCacheSample[]>;
  pruneOldAiCacheSamples(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // OTLP Trace Methods (AI Cache & Memory observability — Phase 2)
  saveOtelSpans(spans: StoredOtelSpan[]): Promise<number>;
  getOtelTraces(options: OtelTraceQueryOptions): Promise<OtelTraceSummary[]>;
  getOtelTraceSpans(traceId: string): Promise<StoredOtelSpan[]>;
  pruneOldOtelSpans(cutoffTimestamp: number): Promise<number>;

  // Vector Index Snapshot Methods
  saveVectorIndexSnapshots(snapshots: VectorIndexSnapshot[], connectionId: string): Promise<number>;
  getVectorIndexSnapshots(options: VectorIndexSnapshotQueryOptions): Promise<VectorIndexSnapshot[]>;
  pruneOldVectorIndexSnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number>;

  // CVE Inspection Methods
  saveCveDataset(dataset: StoredCveDataset): Promise<void>;
  getCveDataset(): Promise<StoredCveDataset | null>;
  saveCveScanResult(result: CveScanResult): Promise<void>;
  getCveScanResult(connectionId: string): Promise<CveScanResult | null>;
  deleteCveScanResult(connectionId: string): Promise<void>;

  // Monitor Capture Session Methods - connectionId required for writes, optional filter for reads
  saveCaptureSession(session: StoredCaptureSession, connectionId: string): Promise<string>;
  /** Returns false when no row matched (missing id, or `ifStatus` did not match). */
  updateCaptureSession(
    id: string,
    patch: CaptureSessionPatch,
    options?: UpdateCaptureSessionOptions,
  ): Promise<boolean>;
  getCaptureSession(id: string): Promise<StoredCaptureSession | null>;
  getCaptureSessions(options?: CaptureSessionQueryOptions): Promise<StoredCaptureSession[]>;
  saveCaptureChunk(chunk: StoredCaptureChunk): Promise<number>;
  getCaptureChunks(sessionId: string): Promise<StoredCaptureChunk[]>;
  /** Max last_ts and byte/line totals over a session's chunks, overall and per node. Null when no chunks. Chunk bytes are never loaded. */
  getCaptureChunkStats(sessionId: string): Promise<CaptureChunkStats | null>;

  // Monitor Capture Trigger Methods (Pro+)
  saveCaptureTrigger(trigger: StoredCaptureTrigger): Promise<string>;
  updateCaptureTrigger(
    id: string,
    patch: CaptureTriggerPatch,
    fromStatuses?: readonly CaptureTriggerStatus[],
  ): Promise<boolean>;
  getCaptureTrigger(id: string): Promise<StoredCaptureTrigger | null>;
  getCaptureTriggers(options?: CaptureTriggerQueryOptions): Promise<StoredCaptureTrigger[]>;

  // Monitor Scheduled Capture Methods (Pro+)
  saveScheduledCapture(schedule: StoredScheduledCapture): Promise<string>;
  updateScheduledCapture(id: string, patch: ScheduledCapturePatch): Promise<boolean>;
  deleteScheduledCapture(id: string): Promise<boolean>;
  getScheduledCapture(id: string): Promise<StoredScheduledCapture | null>;
  getScheduledCaptures(options?: ScheduledCaptureQueryOptions): Promise<StoredScheduledCapture[]>;

  // Monitor data-retention prune hooks (PR 22)
  pruneOldCaptureSessions(cutoffTimestamp: number): Promise<number>;
  pruneOldCaptureChunks(cutoffTimestamp: number): Promise<number>;
  pruneOldCaptureTriggers(cutoffTimestamp: number): Promise<number>;
  pruneOldScheduledCaptures(cutoffTimestamp: number): Promise<number>;

  // Connection Management Methods (not connection-scoped, they manage connections themselves)
  saveConnection(config: DatabaseConnectionConfig): Promise<void>;
  getConnections(): Promise<DatabaseConnectionConfig[]>;
  getConnection(id: string): Promise<DatabaseConnectionConfig | null>;
  deleteConnection(id: string): Promise<void>;
  updateConnection(id: string, updates: Partial<DatabaseConnectionConfig>): Promise<void>;

  saveAgentToken(token: AgentToken): Promise<void>;
  getAgentTokens(type?: TokenType): Promise<AgentToken[]>;
  getAgentTokenByHash(hash: string): Promise<AgentToken | null>;
  revokeAgentToken(id: string): Promise<void>;
  updateAgentTokenLastUsed(id: string): Promise<void>;

  // Metric Forecasting Settings
  getMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<MetricForecastSettings | null>;
  saveMetricForecastSettings(settings: MetricForecastSettings): Promise<MetricForecastSettings>;
  deleteMetricForecastSettings(connectionId: string, metricKind: MetricKind): Promise<boolean>;
  getActiveMetricForecastSettings(): Promise<MetricForecastSettings[]>;

  // Cache Proposal Methods
  createCacheProposal(input: CreateCacheProposalInput): Promise<StoredCacheProposal>;
  getCacheProposal(id: string): Promise<StoredCacheProposal | null>;
  listCacheProposals(options: ListCacheProposalsOptions): Promise<StoredCacheProposal[]>;
  updateCacheProposalStatus(input: UpdateProposalStatusInput): Promise<StoredCacheProposal | null>;
  expireCacheProposalsBefore(now: number): Promise<StoredCacheProposal[]>;
  appendCacheProposalAudit(input: AppendProposalAuditInput): Promise<StoredCacheProposalAudit>;
  getCacheProposalAudit(proposalId: string): Promise<StoredCacheProposalAudit[]>;

  // Memory Proposal Methods
  createMemoryProposal(input: CreateMemoryProposalInput): Promise<StoredMemoryProposal>;
  getMemoryProposal(id: string): Promise<StoredMemoryProposal | null>;
  listMemoryProposals(options: ListMemoryProposalsOptions): Promise<StoredMemoryProposal[]>;
  updateMemoryProposalStatus(
    input: UpdateMemoryProposalStatusInput,
  ): Promise<StoredMemoryProposal | null>;
  appendMemoryProposalAudit(
    input: AppendMemoryProposalAuditInput,
  ): Promise<StoredMemoryProposalAudit>;
  getMemoryProposalAudit(proposalId: string): Promise<StoredMemoryProposalAudit[]>;
  expireMemoryProposalsBefore(now: number): Promise<StoredMemoryProposal[]>;
  /**
   * Move `applying` rows claimed before `cutoff` to `failed`. The apply path
   * deliberately leaves a visible in-flight row if the process dies mid-apply;
   * without this they stay `applying` forever and are found only by hand.
   */
  failStaleApplyingMemoryProposalsBefore(cutoff: number): Promise<StoredMemoryProposal[]>;
  /**
   * How many pending proposals in this store already target the same thing.
   * Answers the duplicate question in the query rather than paging rows into
   * memory and comparing them there.
   */
  countPendingMemoryProposalsByTarget(input: {
    connection_id: string;
    store_name: string;
    target_discriminator: string;
  }): Promise<number>;

  getMaintenanceWindowRepository(): MaintenanceWindowRepository;

  getInvitationRepository(): InvitationRepository;

  getActivityRepository(): ActivityRepository;
}
