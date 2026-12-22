import { Injectable, OnModuleInit, Inject, Logger, Optional, forwardRef } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Registry,
  Gauge,
  Counter,
  Histogram,
  LabelValues,
  collectDefaultMetrics,
} from 'prom-client';
import {
  WebhookEventType,
  IWebhookEventsProService,
  IWebhookEventsEnterpriseService,
  WEBHOOK_EVENTS_PRO_SERVICE,
  WEBHOOK_EVENTS_ENTERPRISE_SERVICE,
  hasOwnKeyAnalytics,
  parseKeySizeDistribution,
  canonicalKeySizeType,
  KeySizeDistribution,
  KEY_ANALYTICS_FETCH_CAP,
} from '@betterdb/shared';
import { StoragePort } from '../common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { RuntimeCapabilityTracker } from '../connections/runtime-capability-tracker.service';
import { WebhookDispatcherService } from '../webhooks/webhook-dispatcher.service';
import { SlowLogAnalyticsService } from '../slowlog-analytics/slowlog-analytics.service';
import { CommandLogAnalyticsService } from '../commandlog-analytics/commandlog-analytics.service';
import { HealthService } from '../health/health.service';
import { DatabasePort } from '../common/interfaces/database-port.interface';
import { InfoResponse, MemoryInfo, SlotStats } from '../common/types/metrics.types';
import {
  MultiConnectionPoller,
  ConnectionContext,
} from '../common/services/multi-connection-poller';
import { MetricForecastingService } from '../metric-forecasting/metric-forecasting.service';
import { ALL_METRIC_KINDS, type KvCacheModelFootprint } from '@betterdb/shared';
import { isCveEnabled } from '../cve/cve.constants';
import { OtelEventDispatcherService } from '../otel-telemetry/otel-event-dispatcher.service';
import {
  diffClusterTopology,
  snapshotTopology,
  TopologyDiff,
  TopologySnapshot,
  unclaimedFailovers,
} from '../cluster/topology-diff';
import {
  ClusterMetricsService,
  ClusterSlotStatsResult,
  NODE_COMMAND_TIMEOUT_MS,
  inSlotRanges,
} from '../cluster/cluster-metrics.service';
import { ShardLoadService } from '../cluster/shard-load.service';
import { RollingIncrease } from '../common/utils/rolling-increase';
import {
  ClusterIdentityService,
  FailoverSignature,
  followerSignature,
  outageSignature,
  promotionSignature,
  recoverySightingSignature,
} from '../cluster/cluster-identity.service';
import {
  demotedWritesMessage,
  evaluateDemotedWrites,
  pruneDemotionWatch,
  recordDemotions,
  DemotedNodeObservation,
  DemotionWatch,
} from '../cluster/demoted-writes';
import {
  FreshnessTracker,
  POLL_STALE_METRIC,
  resolveStalenessMs,
  selectSeriesToRemove,
  SeriesSnapshot,
  STALENESS_POLL_MULTIPLIER,
} from './staleness';
import {
  ExportProfile,
  isExportedInProfile,
  parseExportProfile,
  resolveKeyDetailsTopN,
  resolveKeyPatternsTopN,
  resolveSlotStatsTopN,
} from './export-profile';
import { DropReason } from '../external-metrics/otlp-metrics-types';
import { ClientAnalyticsRollupService } from '../client-analytics/client-analytics-rollup.service';
import { AuditStatsCacheService } from '../audit/audit-stats-cache.service';
import {
  createWriteRejectionState,
  evaluateWriteRejection,
  type WriteRejectionState,
} from '../monitor/write-rejection';
import { isReplicaRole } from '../database/parsers/replication-info.parser';
import { ProxyShardsUnavailableError } from '../database/parsers/proxy-info.parser';

/** How long a CONFIG GET of the BGSAVE stop-writes settings stays fresh. */
const RDB_STOPS_WRITES_TTL_MS = 5 * 60_000;

/** Minimum gap between "storage refresh outran the tick" warnings per connection. */
const STORAGE_REFRESH_WARN_INTERVAL_MS = 5 * 60_000;

/**
 * Ceiling on the demoted-node read, clamped down to the poll interval when that
 * is shorter. Two INFO round trips to one node take milliseconds when the node
 * is answering at all.
 */
const DEMOTED_NODE_READ_TIMEOUT_MS = 2_000;
const TOPOLOGY_READS = 'prometheus';

// Least of the pass left for the slot-stats fan-out to start at all, or half
// the pass when that is shorter, so a short poll interval still collects.
const SLOT_STATS_MIN_BUDGET_MS = 1_000;
// Export the biggest slots and the busiest ones: a hot slot is usually a few
// heavily used keys, which a key-count ranking alone misses.
const SLOT_STATS_RANKING = ['key-count', 'cpu-usec'] as const;

const ANOMALY_SERIES: ReadonlySet<string> = new Set([
  'betterdb_anomaly_events_current',
  'betterdb_anomaly_by_severity',
  'betterdb_anomaly_by_metric',
  'betterdb_correlated_groups_by_severity',
  'betterdb_correlated_groups_by_pattern',
  'betterdb_incident_active',
]);
const SWEEP_EXCLUSIONS: ReadonlySet<string> = new Set([POLL_STALE_METRIC, ...ANOMALY_SERIES]);
const NO_EXCLUSIONS: ReadonlySet<string> = new Set();

const FANOUT_STATES = [
  ['checked', 'checked'],
  ['unreachable', 'unreachable'],
  ['auth_failed', 'authFailed'],
  ['skipped', 'skipped'],
  ['not_dialed', 'notDialed'],
] as const;

type FanoutCounts = Record<(typeof FANOUT_STATES)[number][1], number>;

/** Reasons that need no fan-out gap series: nothing is wrong. */
const FANOUT_NO_GAP: ReadonlySet<string> = new Set(['not_applicable']);

/**
 * Connection id for anomaly events, correlated groups and incidents that
 * belong to no connection. It doubles as their `connection` label value: an
 * empty value, which Prometheus treats as the label being absent, so these
 * series never collide with a connection's `host:port`.
 */
export const NO_CONNECTION_ID = '';

export interface AnomalySummaryCounts {
  bySeverity: Record<string, number>;
  byMetric: Record<string, number>;
  byPattern: Record<string, number>;
  groupsBySeverity: Record<string, number>;
  unresolvedBySeverity: Record<string, number>;
}

const ANOMALY_SEVERITIES = ['info', 'warning', 'critical'] as const;

interface IncidentCount {
  pattern: string;
  status: string;
  count: number;
}

// Per-connection state for tracking previous values and stale labels
interface ConnectionMetricState {
  previousClusterState: string | null;
  clusterRecoverySeenAt?: number;
  clusterFailureSeenAt?: number;
  previousSlotsFail: number;
  previousCrcMismatch: number | null;
  previousTopology: TopologySnapshot | null;
  demotionWatch: DemotionWatch;
  writeRejection: WriteRejectionState;
  /** Cached stop-writes-on-bgsave-error && save; null = unknown (CONFIG blocked). */
  rdbStopsWrites: { value: boolean | null; fetchedAt: number } | null;
  currentKeyspaceDbLabels: Set<string>;
  currentClusterSlotLabels: Set<string>;
  /** When each exported slot was last answered for, so a failing owner's series age out. */
  clusterSlotSeenAt: Map<string, number>;
  currentShardLabels: Map<string, string>;
  // Key-size metric labels (per-connection). Per-key and keysize-bucket label
  // tuples are stored JSON-encoded so a single set tracks the full tuple
  // (key names may contain any delimiter character).
  currentKeyPatternLabels: Set<string>;
  currentKeyDetailLabels: Set<string>;
  currentKeysizeBucketLabels: Set<string>;
  lastKeyAnalyticsRefreshAt: number;
  // Per-family success stamps. The pattern and per-key families fail
  // independently (distinct storage calls), so one family failing must not
  // expire the other's healthy series: each stamp advances only when THAT
  // family's gauges are current, and the staleness bound is enforced per
  // family in the synchronous prefix of the updater.
  lastPatternsSuccessAt: number;
  lastKeyDetailsSuccessAt: number;
  lastKeysizesSuccessAt: number;
  lastKeyAnalyticsErrorMessage: string | null;
  // Timestamp of the latest key-analytics run already exported in full. A
  // probe that returns the same timestamp with both families still fresh skips
  // the batch re-fetch, getHotKeys, and gauge rewrites (the run is unchanged).
  lastExportedRunTimestamp: number | null;
  // captured_at of the hot-key capture backing the per-key gauges last exported.
  // Hot keys are persisted in a second write with their own timestamp, which can
  // lag the pattern write within a single run, so the pattern run timestamp
  // alone is not proof the per-key gauges are current — the probe-skip confirms
  // this stamp too before skipping the per-key re-fetch.
  lastExportedKeyDetailsCapturedAt: number | null;
  lastKeysizesRefreshAt: number;
  lastKeysizesErrorMessage: string | null;
  keysizesUnavailableUntil: number;
  // Storage-based metric labels (per-connection)
  currentAclReasonLabels: Set<string>;
  currentAclUserLabels: Set<string>;
  currentClientNameLabels: Set<string>;
  currentClientUserLabels: Set<string>;
  currentSlowlogPatternLabels: Set<string>;
  currentCommandlogRequestPatternLabels: Set<string>;
  currentCommandlogReplyPatternLabels: Set<string>;
  // Vector index labels (per-connection)
  currentVectorIndexLabels: Set<string>;
  // Replication output-buffer pressure labels (per-connection)
  currentReplBufferReplicaLabels: Set<string>;
  signalReplicaLabelsByNode: Map<string, Set<string>>;
  signalNodes: Set<string>;
  signalConnLabel: string | null;
  // Commandstats labels (per-connection)
  currentCommandStatsLabels: Set<string>;
  // Inference latency labels (per-connection)
  currentInferenceBucketLabels: Set<string>;
  currentInferenceSlaBreachLabels: Set<string>;
  // Last exported CVE connection label (host:port can change on re-address)
  lastCveConnLabel: string | null;
  lastCveFingerprint: string | null;
  lastCveCheckAt: number;
  lastCveCheckedLabel: string | null;
  instanceInfoLabels: [string, string, string] | null;
}

// slowlog.threshold counts the new slow log entries of this long.
const SLOWLOG_ALERT_WINDOW_MS = 5 * 60 * 1000;

@Injectable()
export class PrometheusService extends MultiConnectionPoller implements OnModuleInit {
  protected readonly logger = new Logger(PrometheusService.name);
  private readonly registry: Registry;
  private readonly exportProfile: ExportProfile;
  private readonly slotStatsTopN: number;
  private readonly keyPatternsTopN: number;
  private readonly keyDetailsTopN: number;
  // Analytics older than this are removed from the exposition rather than
  // served as if current (3x the collector's run interval).
  private readonly keyAnalyticsStalenessMs: number;
  private readonly exportRegistry: Registry;
  private readonly pollIntervalMs: number;
  // Start time of the last scrape-triggered refresh (stamped before the pass,
  // so overlapping scrapes debounce); scrapes within pollIntervalMs of it
  // serve the poller-maintained registry instead.
  private lastScrapeRefreshAt = 0;
  private readonly stalenessMs: number;
  private readonly freshness: FreshnessTracker;
  private pollStale: Gauge;

  // Per-connection state tracking
  private perConnectionState = new Map<string, ConnectionMetricState>();
  // When the current INFO pass of each connection is abandoned by its bound.
  private passDeadlines = new Map<string, number>();
  // Seeds whose cluster-wide slot-stats fan-out is running. Their members
  // export no slot series of their own meanwhile.
  private slotStatsFanOuts = new Set<string>();
  // Metric-type and pattern labels last published per anomaly summary label.
  // Keyed by label rather than connection id, so connections that share a
  // host:port share one summary instead of overwriting each other.
  private readonly anomalySummaryLabels = new Map<
    string,
    { metrics: Set<string>; patterns: Set<string> }
  >();
  // Pattern and status pairs last published per incident label, keyed like
  // anomalySummaryLabels.
  private readonly incidentLabels = new Map<string, Set<string>>();
  // The label each connection's anomaly-detection series were last published
  // under. The freshness tracker only knows connections this service polls
  // itself; the anomaly service also covers Sentinels, so this is what lets
  // cleanupConnectionMetrics find their summary and incident series.
  private readonly anomalyLabels = new Map<string, string>();
  // Connections whose proxy shard outage is already logged, so each scrape doesn't log it again.
  private readonly shardOutages = new Set<string>();
  // The anomaly and correlated group counter series published per connection
  // label, keyed by their labels. Counters have no removal by
  // partial labels, and the label sweep only removes gauges, so this is what
  // lets cleanupConnectionMetrics drop them.
  private readonly anomalyCounterSeries = new Map<
    string,
    Map<string, { counter: Counter; labels: LabelValues<string> }>
  >();
  // The label and metric types the anomaly buffer gauges were last published under.
  private anomalyBufferLabel: string | null = null;
  private anomalyBufferMetrics = new Set<string>();

  private static readonly CVE_METRICS_REFRESH_MS = 60_000;

  // Key-size data changes once per key-analytics run (minutes), so re-reading
  // storage / INFO keysizes on every 5s tick would be pure overhead.
  private static readonly KEY_SIZE_METRICS_REFRESH_MS = 30_000;
  // Upper bound on how long bucket series survive while INFO keysizes keeps
  // failing transiently (timeout, disconnect, LOADING). Ten refresh intervals
  // (5 min) — generous against the 30s cadence, so a brief hiccup never blanks
  // the histogram, but a persistently unreachable transport cannot freeze a
  // stale distribution forever. The keysizes read has no query-window bound of
  // its own (unlike the analytics storage reads), so this is its only freeze cap.
  private static readonly KEYSIZES_STALENESS_MS = 10 * PrometheusService.KEY_SIZE_METRICS_REFRESH_MS;
  // Servers without the keysizes section reject the INFO argument; back off
  // instead of probing an unsupported server every refresh.
  private static readonly KEYSIZES_UNAVAILABLE_RECHECK_MS = 600_000;

  // Per-connection in-flight INFO-metric updates, so the background poller and a
  // /metrics scrape coalesce instead of racing on shared per-connection state.
  private updateMetricsInFlight = new Map<string, Promise<number>>();
  private healthChecksInFlight = new Map<string, Promise<void>>();
  private infoReadsInFlight = new Map<string, Promise<InfoResponse>>();
  // Per-connection in-flight storage-phase refreshes. Kept apart from the INFO
  // entry so a slow storage read can never delay the next INFO (and with it the
  // freshness stamp behind betterdb_poll_stale). Joined, never stacked.
  private storageRefreshInFlight = new Map<string, Promise<void>>();
  // Per-connection storage epoch, retired ONLY by connection removal/cleanup —
  // never by an INFO pass — so concurrent INFO passes cannot make storage
  // passes drop each other's writes.
  private storageEpochs = new Map<string, number>();
  private lastStorageRefreshWarnAt = new Map<string, number>();

  // Per-connection pass epoch. Removing a connection or abandoning a pass at
  // its bound retires the epoch, so a reply that lands afterwards is dropped
  // instead of writing metrics behind whatever replaced it.
  private connectionEpochs = new Map<string, number>();

  // ACL Audit Metrics
  private aclDeniedTotal: Gauge;
  private aclDeniedByReason: Gauge;
  private aclDeniedByUser: Gauge;

  // Client Analytics Metrics
  private clientConnectionsCurrent: Gauge;
  private clientConnectionsByName: Gauge;
  private clientConnectionsByUser: Gauge;
  private clientConnectionsPeak: Gauge;

  // Slowlog Pattern Metrics
  private slowlogPatternCount: Gauge;
  private slowlogPatternDuration: Gauge;
  private slowlogPatternPercentage: Gauge;

  // COMMANDLOG Metrics (Valkey-specific)
  private commandlogLargeRequestCount: Gauge;
  private commandlogLargeReplyCount: Gauge;
  private commandlogLargeRequestByPattern: Gauge;
  private commandlogLargeReplyByPattern: Gauge;

  private logCaptureLostEntries: Gauge;

  // Standard INFO Metrics - Server
  private uptimeInSeconds: Gauge;
  private instanceInfo: Gauge;

  // Standard INFO Metrics - Clients
  private connectedClients: Gauge;
  private blockedClients: Gauge;
  private trackingClients: Gauge;

  // Standard INFO Metrics - Memory
  private memoryUsedBytes: Gauge;
  private memoryUsedRssBytes: Gauge;
  private memoryUsedPeakBytes: Gauge;
  private memoryMaxBytes: Gauge;
  private memoryFullestShardUsedRatio: Gauge;
  private memoryFragmentationRatio: Gauge;
  private memoryFragmentationBytes: Gauge;

  // Standard INFO Metrics - Stats
  private connectionsReceivedTotal: Gauge;
  private commandsProcessedTotal: Gauge;
  private instantaneousOpsPerSec: Gauge;
  private instantaneousInputKbps: Gauge;
  private instantaneousOutputKbps: Gauge;
  private keyspaceHitsTotal: Gauge;
  private keyspaceMissesTotal: Gauge;
  private evictedKeysTotal: Gauge;
  private expiredKeysTotal: Gauge;
  private rejectedConnectionsTotal: Gauge;
  private syncFullTotal: Gauge;
  private syncPartialOkTotal: Gauge;
  private syncPartialErrTotal: Gauge;
  private netInputBytesTotal: Gauge;
  private netOutputBytesTotal: Gauge;
  private errorRepliesTotal: Gauge;
  private pubsubChannels: Gauge;
  private pubsubPatterns: Gauge;

  // Standard INFO Metrics - Replication
  private connectedSlaves: Gauge;
  private replOutputBufferRatio: Gauge;
  private replicationOffset: Gauge;
  private masterLinkUp: Gauge;
  private masterLastIoSecondsAgo: Gauge;

  // Keyspace Metrics (per db)
  private dbKeys: Gauge;
  private dbKeysExpiring: Gauge;
  private dbAvgTtlSeconds: Gauge;
  private keyspaceKeys: Gauge;
  private keyspaceKeysExpiring: Gauge;
  private rdbChangesSinceLastSave: Gauge;
  private rdbLastSaveTimestampSeconds: Gauge;
  private rdbLastBgsaveOk: Gauge;
  private aofEnabled: Gauge;
  private aofLastBgrewriteOk: Gauge;

  // Cluster Metrics
  private clusterEnabled: Gauge;
  private clusterKnownNodes: Gauge;
  private clusterSize: Gauge;
  private clusterSlotsAssigned: Gauge;
  private clusterSlotsOk: Gauge;
  private clusterSlotsFail: Gauge;
  private clusterSlotsPfail: Gauge;
  private clusterStatsMessagesCrcMismatch: Gauge;

  // Cluster Slot Metrics (Valkey 8.0+ specific)
  private clusterSlotKeys: Gauge;
  private clusterSlotCpuUsecTotal: Gauge;
  private clusterSlotNetworkBytesInTotal: Gauge;
  private clusterSlotNetworkBytesOutTotal: Gauge;
  private clusterShardCpuUsecPerSecond: Gauge;
  private clusterShardNetworkBytesInPerSecond: Gauge;
  private clusterShardNetworkBytesOutPerSecond: Gauge;
  private clusterShardCpuShare: Gauge;
  private clusterShardNetworkShare: Gauge;
  private clusterShardSlots: Gauge;

  // Key Size Metrics (from key analytics runs and INFO keysizes)
  private keyPatternMemoryBytes: Gauge;
  private keyPatternAvgMemoryBytes: Gauge;
  private keyPatternMaxMemoryBytes: Gauge;
  private keyPatternKeys: Gauge;
  private keyMemoryBytes: Gauge;
  private keyCardinality: Gauge;
  private keysizeBucketKeys: Gauge;

  // CPU Metrics
  private cpuSysSecondsTotal: Gauge;
  private cpuUserSecondsTotal: Gauge;

  // Slowlog Raw Metrics
  private slowlogLength: Gauge;
  private slowlogLastId: Gauge;

  // Vector Index Metrics
  private vectorIndexDocs: Gauge;
  private vectorIndexMemoryBytes: Gauge;
  private vectorIndexFailures: Gauge;
  private vectorIndexPercentIndexed: Gauge;

  // Commandstats Metrics
  private commandstatsCallsTotal: Gauge;
  private commandstatsLatencyUs: Gauge;

  // Inference Latency Metrics
  private inferenceBucketP50Us: Gauge;
  private inferenceBucketP95Us: Gauge;
  private inferenceBucketP99Us: Gauge;
  private inferenceUnhealthy: Gauge;
  private inferenceSlaBreach: Gauge;

  // Poll Counter Metric
  private pollsTotal: Counter;

  // Poll Duration Metric
  private pollDuration: Histogram;

  // Anomaly Detection Metrics
  private anomalyEventsTotal: Counter;
  private anomalyEventsCurrent: Gauge;
  private anomalyBySeverity: Gauge;
  private anomalyByMetric: Gauge;
  private correlatedGroupsTotal: Counter;
  private detectorConfigUpdatesTotal: Counter;
  private correlatedGroupsBySeverity: Gauge;
  private correlatedGroupsByPattern: Gauge;
  private anomalyDetectionBufferReady: Gauge;
  private anomalyDetectionBufferMean: Gauge;
  private anomalyDetectionBufferStdDev: Gauge;
  private replicationGapBytes: Gauge;
  private replicationSecondsBehind: Gauge;
  private replicationDivergenceLevel: Gauge;
  private replicationWriteRate: Gauge;
  private replicationBacklogCoverage: Gauge;
  private connectionsReceivedPerSecond: Gauge;
  private connectionChurnPerOp: Gauge;
  private retryAmplificationState: Gauge;
  private anomalyFanoutPrimaries: Gauge;
  private anomalyFanoutGap: Gauge;
  private anomalyFanoutSweep: Gauge;
  // Reason exported under betterdb_anomaly_fanout_gap, by connection label.
  private fanoutGapReasons = new Map<string, string>();
  private incidentActive: Gauge;

  // Metric Forecasting
  private metricForecastTimeToLimitSeconds: Gauge;

  // CVE Detection (storage-based, per-connection)
  private cveFindings: Gauge;
  private cveKev: Gauge;
  private cveDatasetStale: Gauge;

  private kvCacheHitRate: Gauge;
  private kvCacheChunks: Gauge;
  private kvCacheBytes: Gauge;
  private readonly kvCacheSeries = new Map<string, { label: string; models: Set<string>; rates: Set<string> }>();

  // OTLP Ingest Metrics
  private otlpPointsAccepted: Counter;
  private otlpPointsDropped: Counter;

  private readonly recentSlowlogEntries = new RollingIncrease(SLOWLOG_ALERT_WINDOW_MS);

  constructor(
    @Inject('STORAGE_CLIENT') private storage: StoragePort,
    connectionRegistry: ConnectionRegistry,
    private readonly configService: ConfigService,
    private readonly runtimeCapabilityTracker: RuntimeCapabilityTracker,
    private readonly slowLogAnalytics: SlowLogAnalyticsService,
    private readonly commandLogAnalytics: CommandLogAnalyticsService,
    @Inject(forwardRef(() => HealthService)) private readonly healthService: HealthService,
    @Optional() private readonly webhookDispatcher?: WebhookDispatcherService,
    @Optional()
    @Inject(WEBHOOK_EVENTS_PRO_SERVICE)
    private readonly webhookEventsProService?: IWebhookEventsProService,
    @Optional()
    @Inject(WEBHOOK_EVENTS_ENTERPRISE_SERVICE)
    private readonly webhookEventsEnterpriseService?: IWebhookEventsEnterpriseService,
    @Optional()
    private readonly metricForecastingService?: MetricForecastingService,
    @Optional()
    private readonly otelEvents?: OtelEventDispatcherService,
    @Optional()
    private readonly clusterMetricsService?: ClusterMetricsService,
    @Optional()
    private readonly clientAnalyticsRollup?: ClientAnalyticsRollupService,
    @Optional()
    private readonly auditStatsCache?: AuditStatsCacheService,
    @Optional()
    private readonly shardLoadService?: ShardLoadService,
    @Optional()
    private readonly clusterIdentity?: ClusterIdentityService,
  ) {
    super(connectionRegistry);
    this.pollIntervalMs = Number(
      this.configService.get<number>('PROMETHEUS_POLL_INTERVAL_MS', 5000),
    );
    const configuredStaleness = this.configService.get<number>('PROMETHEUS_STALENESS_MS');
    const requestedStaleness =
      configuredStaleness === undefined ? undefined : Number(configuredStaleness);
    this.stalenessMs = resolveStalenessMs(this.pollIntervalMs, requestedStaleness);
    if (requestedStaleness !== undefined && requestedStaleness !== this.stalenessMs) {
      this.logger.warn(
        `PROMETHEUS_STALENESS_MS=${requestedStaleness} is below the floor for a ` +
          `${this.pollIntervalMs}ms poll interval; using ${this.stalenessMs}ms instead`,
      );
    }
    this.freshness = new FreshnessTracker(this.stalenessMs);
    this.exportProfile = parseExportProfile(this.configService.get('METRICS_EXPORT_PROFILE'));
    this.slotStatsTopN = resolveSlotStatsTopN(
      this.configService.get('METRICS_SLOT_STATS_TOP_N'),
      this.exportProfile,
    );
    this.keyPatternsTopN = resolveKeyPatternsTopN(
      this.configService.get('METRICS_KEY_PATTERNS_TOP_N'),
      this.exportProfile,
    );
    this.keyDetailsTopN = resolveKeyDetailsTopN(
      this.configService.get('METRICS_KEY_DETAILS_TOP_N'),
      this.exportProfile,
    );
    // Parse exactly like the collector (parseInt with a falsy-'' fallback):
    // Number() would turn a set-but-empty env var into 0 (staleness window of
    // zero — every series removed while the collector keeps writing) and a
    // non-numeric value into NaN (falsy startTime — adapters drop the time
    // filter and stale runs export as current). Guard non-positive/NaN to the
    // collector's default rather than trusting the raw value.
    const keyAnalyticsIntervalMs = parseInt(
      String(this.configService.get('KEY_ANALYTICS_INTERVAL_MS') ?? '') || '300000',
      10,
    );
    this.keyAnalyticsStalenessMs =
      STALENESS_POLL_MULTIPLIER *
      (Number.isFinite(keyAnalyticsIntervalMs) && keyAnalyticsIntervalMs > 0
        ? keyAnalyticsIntervalMs
        : 300_000);
    this.registry = new Registry();
    this.initializeMetrics();
    this.exportRegistry = this.buildExportRegistry();
  }

  protected getIntervalMs(): number {
    return this.pollIntervalMs;
  }

  protected supportsExternalConnections(): boolean {
    return true;
  }

  protected skipUnchangedSamples(): boolean {
    return false;
  }

  protected async pollConnection(ctx: ConnectionContext): Promise<void> {
    // One tick gets one interval in total. The base class waits for every
    // connection before the next tick, so stacking a second full bound here
    // would push healthy connections past their own staleness bound.
    const deadline = Date.now() + this.pollIntervalMs;
    // A refresh already running before this tick has overrun a previous tick:
    // it is joined by the INFO pass but not waited on again, so persistently
    // slow storage cannot stretch the INFO cadence.
    const carriedOver = this.storageRefreshInFlight.get(ctx.connectionId);
    try {
      // The in-flight entry covers the INFO phase only; a concurrent scrape
      // joins it. Its completion kicks off the (separately coalesced) storage
      // refresh, which this tick then waits on within its remaining budget.
      await this.updateMetricsForConnection(ctx.connectionId);

      // Trigger health check on successful metrics update - may fire instance.up webhook if recovered
      await this.pingHealth(ctx.connectionId, deadline);
    } catch (error) {
      // Trigger health check on failure - may fire instance.down webhook
      await this.pingHealth(ctx.connectionId, deadline);
      throw error; // Re-throw so base class logs the error
    }
    // Outside the try: a slow storage phase is not a connection failure and
    // must never take the health "failure" path INFO errors take.
    await this.awaitStorageRefresh(ctx.connectionId, deadline, carriedOver);
  }

  /**
   * Wait for the connection's storage refresh up to the tick deadline. On
   * timeout the refresh keeps running and the next tick joins it.
   */
  private async awaitStorageRefresh(
    connectionId: string,
    deadline: number,
    carriedOver: Promise<void> | undefined,
  ): Promise<void> {
    const refresh = this.storageRefreshInFlight.get(connectionId);
    if (refresh === undefined || refresh === carriedOver) {
      return;
    }
    const budgetMs = deadline - Date.now();
    if (budgetMs <= 0) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      refresh.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), budgetMs);
      }),
    ]);
    clearTimeout(timer);
    if (!timedOut) {
      return;
    }
    const now = Date.now();
    const lastWarned = this.lastStorageRefreshWarnAt.get(connectionId);
    if (lastWarned === undefined || now - lastWarned >= STORAGE_REFRESH_WARN_INTERVAL_MS) {
      this.lastStorageRefreshWarnAt.set(connectionId, now);
      this.logger.warn(
        `Storage-based metrics refresh for ${connectionId} is still running at the end of the ` +
          `${this.pollIntervalMs}ms poll tick; INFO metrics are unaffected and the refresh is joined next tick`,
      );
    }
  }

  /**
   * Ping health within whatever is left of the tick's budget. With no budget
   * left the ping still runs — it is what fires instance.down for a wedged
   * node — but it is detached so it cannot extend the tick.
   */
  private pingHealth(connectionId: string, deadline: number): Promise<void> {
    const budgetMs = deadline - Date.now();
    const ping = this.readWithTimeout(
      this.startOrJoinHealthCheck(connectionId),
      budgetMs > 0 ? budgetMs : this.pollIntervalMs,
      `health check for ${connectionId}`,
    ).then(
      () => undefined,
      () => undefined,
    );
    return budgetMs > 0 ? ping : Promise.resolve();
  }

  /**
   * Coalesce health checks per connection. A timed-out ping abandons the wait
   * but not the underlying getHealth(), so without this a later tick could
   * start a second check and let the older one apply its up/down transition
   * after the newer result.
   */
  private startOrJoinHealthCheck(connectionId: string): Promise<void> {
    const existing = this.healthChecksInFlight.get(connectionId);
    if (existing !== undefined) {
      return existing;
    }
    const run: Promise<void> = this.healthService
      .getHealth(connectionId)
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.healthChecksInFlight.get(connectionId) === run) {
          this.healthChecksInFlight.delete(connectionId);
        }
      });
    this.healthChecksInFlight.set(connectionId, run);
    return run;
  }

  protected onConnectionRemoved(connectionId: string): void {
    this.recentSlowlogEntries.forget(connectionId);
    this.shardOutages.delete(connectionId);
    this.cleanupConnectionMetrics(connectionId);
    this.logger.debug(`Cleaned up metrics state for removed connection: ${connectionId}`);
  }

  private getConnectionLabel(connectionId: string): string | null {
    // The registry resolves an empty id to the default connection, which would
    // file connection-less series under that connection's label.
    if (connectionId === NO_CONNECTION_ID) {
      return NO_CONNECTION_ID;
    }
    try {
      const config = this.connectionRegistry.getConfig(connectionId);
      return config ? `${config.host}:${config.port}` : null;
    } catch {
      return null;
    }
  }

  /**
   * Label for an anomaly-detection series. Unlike getConnectionLabel it
   * resolves only connections the registry still lists, so a retired member or
   * a deleted connection cannot bring its series back after
   * cleanupConnectionMetrics removed them, and it remembers the label so that
   * cleanup can find the series of a connection this service never polled.
   */
  private getAnomalyConnectionLabel(connectionId: string): string | null {
    if (connectionId === NO_CONNECTION_ID) {
      return NO_CONNECTION_ID;
    }
    if (!this.connectionRegistry.isListed(connectionId)) {
      return null;
    }
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel !== null) {
      this.anomalyLabels.set(connectionId, connLabel);
    }
    return connLabel;
  }

  /**
   * Whether a connection the registry still lists owns the label. A connection
   * added and deleted between two polls of this service never reaches
   * cleanupConnectionMetrics, so its entry is pruned here instead of letting it
   * claim the label for every later connection on the same host:port.
   */
  private hasAnomalyLabel(connLabel: string): boolean {
    let found = false;
    for (const [connectionId, label] of this.anomalyLabels) {
      if (label !== connLabel) {
        continue;
      }
      if (this.connectionRegistry.isListed(connectionId)) {
        found = true;
      } else {
        this.anomalyLabels.delete(connectionId);
      }
    }
    return found;
  }

  /**
   * Get or create a per-connection metric state
   */
  private getConnectionState(connectionId: string): ConnectionMetricState {
    if (!this.perConnectionState.has(connectionId)) {
      // A brand-new connection has never had data, so stamp the success marks
      // to now rather than 0: at 0 the staleness prefix would treat every
      // family as already expired on the first pass and run a (harmless, empty)
      // removal before the first fetch. Stamping now defers expiry to a real
      // staleness window measured from the connection's birth.
      const now = Date.now();
      this.perConnectionState.set(connectionId, {
        previousClusterState: null,
        previousSlotsFail: 0,
        previousCrcMismatch: null,
        previousTopology: null,
        demotionWatch: new Map(),
        writeRejection: createWriteRejectionState(),
        rdbStopsWrites: null,
        currentKeyspaceDbLabels: new Set(),
        currentClusterSlotLabels: new Set(),
        clusterSlotSeenAt: new Map(),
        currentShardLabels: new Map(),
        // Key-size metric labels
        currentKeyPatternLabels: new Set(),
        currentKeyDetailLabels: new Set(),
        currentKeysizeBucketLabels: new Set(),
        lastKeyAnalyticsRefreshAt: 0,
        lastPatternsSuccessAt: now,
        lastKeyDetailsSuccessAt: now,
        lastKeysizesSuccessAt: now,
        lastKeyAnalyticsErrorMessage: null,
        lastExportedRunTimestamp: null,
        lastExportedKeyDetailsCapturedAt: null,
        lastKeysizesRefreshAt: 0,
        lastKeysizesErrorMessage: null,
        keysizesUnavailableUntil: 0,
        // Storage-based metric labels
        currentAclReasonLabels: new Set(),
        currentAclUserLabels: new Set(),
        currentClientNameLabels: new Set(),
        currentClientUserLabels: new Set(),
        currentSlowlogPatternLabels: new Set(),
        currentCommandlogRequestPatternLabels: new Set(),
        currentCommandlogReplyPatternLabels: new Set(),
        // Vector index labels
        currentVectorIndexLabels: new Set(),
        // Replication output-buffer pressure labels
        currentReplBufferReplicaLabels: new Set(),
        signalReplicaLabelsByNode: new Map(),
        signalNodes: new Set(),
        signalConnLabel: null,
        // Commandstats labels
        currentCommandStatsLabels: new Set(),
        // Inference latency labels
        currentInferenceBucketLabels: new Set(),
        currentInferenceSlaBreachLabels: new Set(),
        lastCveConnLabel: null,
        lastCveFingerprint: null,
        lastCveCheckAt: 0,
        lastCveCheckedLabel: null,
        instanceInfoLabels: null,
      });
    }
    return this.perConnectionState.get(connectionId)!;
  }

  async onModuleInit(): Promise<void> {
    collectDefaultMetrics({ register: this.exportRegistry, prefix: 'betterdb_' });
    this.logger.log(
      `Starting Prometheus metrics polling (interval: ${this.pollIntervalMs}ms, profile: ${this.exportProfile})`,
    );
    this.start();
  }

  /**
   * Create a Gauge with a connection label always included
   */
  private createGauge(name: string, help: string, additionalLabels?: string[]): Gauge {
    return new Gauge({
      name: `betterdb_${name}`,
      help,
      labelNames: ['connection', ...(additionalLabels || [])],
      registers: [this.registry],
    });
  }

  private buildExportRegistry(): Registry {
    if (this.exportProfile === 'full') {
      return this.registry;
    }
    const exported = new Registry();
    for (const metric of this.registry.getMetricsAsArray()) {
      if (isExportedInProfile(metric.name, this.exportProfile)) {
        exported.registerMetric(metric as unknown as Parameters<Registry['registerMetric']>[0]);
      }
    }
    return exported;
  }

  private initializeMetrics(): void {
    // ACL Audit (storage-based, per-connection)
    this.aclDeniedTotal = this.createGauge('acl_denied', 'Total ACL denied events captured');
    this.aclDeniedByReason = this.createGauge(
      'acl_denied_by_reason',
      'ACL denied events by reason',
      ['reason'],
    );
    this.aclDeniedByUser = this.createGauge('acl_denied_by_user', 'ACL denied events by username', [
      'username',
    ]);

    // Client Analytics (storage-based, per-connection)
    this.clientConnectionsCurrent = this.createGauge(
      'client_connections_current',
      'Current number of client connections',
    );
    this.clientConnectionsByName = this.createGauge(
      'client_connections_by_name',
      'Current connections by client name',
      ['client_name'],
    );
    this.clientConnectionsByUser = this.createGauge(
      'client_connections_by_user',
      'Current connections by ACL user',
      ['user'],
    );
    this.clientConnectionsPeak = this.createGauge(
      'client_connections_peak',
      'Peak connections in retention period',
    );

    // Slowlog Patterns (storage-based, per-connection)
    this.slowlogPatternCount = this.createGauge(
      'slowlog_pattern_count',
      'Number of slow queries per pattern',
      ['pattern'],
    );
    this.slowlogPatternDuration = this.createGauge(
      'slowlog_pattern_avg_duration_us',
      'Average duration in microseconds per pattern',
      ['pattern'],
    );
    this.slowlogPatternPercentage = this.createGauge(
      'slowlog_pattern_percentage',
      'Percentage of slow queries per pattern',
      ['pattern'],
    );

    // COMMANDLOG (Valkey 8.1+) - storage-based, per-connection
    this.commandlogLargeRequestCount = this.createGauge(
      'commandlog_large_request',
      'Total large request entries',
    );
    this.commandlogLargeReplyCount = this.createGauge(
      'commandlog_large_reply',
      'Total large reply entries',
    );
    this.commandlogLargeRequestByPattern = this.createGauge(
      'commandlog_large_request_by_pattern',
      'Large request count by command pattern',
      ['pattern'],
    );
    this.commandlogLargeReplyByPattern = this.createGauge(
      'commandlog_large_reply_by_pattern',
      'Large reply count by command pattern',
      ['pattern'],
    );

    this.logCaptureLostEntries = this.createGauge(
      'log_capture_lost_entries_total',
      'Slow log and command log entries BetterDB never read, dropped by the server or outside the newest 128 a poll reads, since BetterDB started',
      ['log'],
    );

    // Standard INFO - Server (per connection)
    this.uptimeInSeconds = this.createGauge('uptime_in_seconds', 'Server uptime in seconds');
    this.instanceInfo = this.createGauge('instance_info', 'Instance information (always 1)', [
      'version',
      'role',
      'os',
    ]);

    // Standard INFO - Clients (per connection)
    this.connectedClients = this.createGauge('connected_clients', 'Number of client connections');
    this.blockedClients = this.createGauge(
      'blocked_clients',
      'Clients blocked on BLPOP, BRPOP, etc',
    );
    this.trackingClients = this.createGauge(
      'tracking_clients',
      'Clients being tracked for client-side caching',
    );

    // Standard INFO - Memory (per connection)
    this.memoryUsedBytes = this.createGauge('memory_used_bytes', 'Total allocated memory in bytes');
    this.memoryUsedRssBytes = this.createGauge(
      'memory_used_rss_bytes',
      'RSS memory usage in bytes',
    );
    this.memoryUsedPeakBytes = this.createGauge(
      'memory_used_peak_bytes',
      'Peak memory usage in bytes',
    );
    this.memoryMaxBytes = this.createGauge(
      'memory_max_bytes',
      'Maximum memory limit in bytes (0 if unlimited)',
    );
    this.memoryFullestShardUsedRatio = this.createGauge(
      'memory_fullest_shard_used_ratio',
      'valkey-proxy only: used_memory over maxmemory of the fullest shard that has a limit (0-1)',
    );
    this.memoryFragmentationRatio = this.createGauge(
      'memory_fragmentation_ratio',
      'Memory fragmentation ratio',
    );
    this.memoryFragmentationBytes = this.createGauge(
      'memory_fragmentation_bytes',
      'Memory fragmentation in bytes',
    );

    // Standard INFO - Stats (per connection)
    this.connectionsReceivedTotal = this.createGauge(
      'connections_received_total',
      'Total connections received',
    );
    this.commandsProcessedTotal = this.createGauge(
      'commands_processed_total',
      'Total commands processed',
    );
    this.instantaneousOpsPerSec = this.createGauge(
      'instantaneous_ops_per_sec',
      'Current operations per second',
    );
    this.instantaneousInputKbps = this.createGauge(
      'instantaneous_input_kbps',
      'Current input kilobytes per second',
    );
    this.instantaneousOutputKbps = this.createGauge(
      'instantaneous_output_kbps',
      'Current output kilobytes per second',
    );
    this.keyspaceHitsTotal = this.createGauge('keyspace_hits_total', 'Total keyspace hits');
    this.keyspaceMissesTotal = this.createGauge('keyspace_misses_total', 'Total keyspace misses');
    this.evictedKeysTotal = this.createGauge('evicted_keys_total', 'Total evicted keys');
    this.expiredKeysTotal = this.createGauge('expired_keys_total', 'Total expired keys');
    this.rejectedConnectionsTotal = this.createGauge(
      'rejected_connections_total',
      'Connections rejected because maxclients was reached',
    );
    this.syncFullTotal = this.createGauge(
      'sync_full_total',
      'Full resynchronizations this node has served to replicas',
    );
    this.syncPartialOkTotal = this.createGauge(
      'sync_partial_ok_total',
      'Partial resynchronization requests this node accepted',
    );
    this.syncPartialErrTotal = this.createGauge(
      'sync_partial_err_total',
      'Partial resynchronization requests this node denied (each forces a full sync)',
    );
    this.netInputBytesTotal = this.createGauge(
      'net_input_bytes_total',
      'Total bytes read from the network',
    );
    this.netOutputBytesTotal = this.createGauge(
      'net_output_bytes_total',
      'Total bytes written to the network',
    );
    this.errorRepliesTotal = this.createGauge(
      'error_replies_total',
      'Total error replies sent to clients (Redis 6.2+ / Valkey)',
    );
    this.pubsubChannels = this.createGauge('pubsub_channels', 'Number of pub/sub channels');
    this.pubsubPatterns = this.createGauge('pubsub_patterns', 'Number of pub/sub patterns');

    // Standard INFO - Replication (per connection)
    this.connectedSlaves = this.createGauge('connected_slaves', 'Number of connected replicas');
    this.replOutputBufferRatio = this.createGauge(
      'repl_output_buffer_ratio',
      'Replica output buffer size as a fraction of the client-output-buffer-limit slave hard limit',
      ['replica'],
    );
    this.replicationOffset = this.createGauge('replication_offset', 'Replication offset');
    this.masterLinkUp = this.createGauge(
      'master_link_up',
      '1 if link to master is up (replica only)',
    );
    this.masterLastIoSecondsAgo = this.createGauge(
      'master_last_io_seconds_ago',
      'Seconds since last I/O with master (replica only)',
    );

    // Keyspace Metrics (per connection, per database)
    this.dbKeys = this.createGauge('db_keys', 'Total keys in database', ['db']);
    this.dbKeysExpiring = this.createGauge('db_keys_expiring', 'Keys with expiration in database', [
      'db',
    ]);
    this.dbAvgTtlSeconds = this.createGauge('db_avg_ttl_seconds', 'Average TTL in seconds', ['db']);
    this.keyspaceKeys = this.createGauge('keyspace_keys', 'Total keys across all databases');
    this.keyspaceKeysExpiring = this.createGauge(
      'keyspace_keys_expiring',
      'Keys with an expiration across all databases',
    );
    this.rdbChangesSinceLastSave = this.createGauge(
      'rdb_changes_since_last_save',
      'Writes since the last RDB save',
    );
    this.rdbLastSaveTimestampSeconds = this.createGauge(
      'rdb_last_save_timestamp_seconds',
      'Unix time of the last successful RDB save',
    );
    this.rdbLastBgsaveOk = this.createGauge(
      'rdb_last_bgsave_ok',
      '1 if the last RDB background save succeeded',
    );
    this.aofEnabled = this.createGauge('aof_enabled', '1 if AOF persistence is enabled');
    this.aofLastBgrewriteOk = this.createGauge(
      'aof_last_bgrewrite_ok',
      '1 if the last AOF rewrite succeeded',
    );

    // Cluster Metrics (per connection)
    this.clusterEnabled = this.createGauge('cluster_enabled', '1 if cluster mode is enabled');
    this.clusterKnownNodes = this.createGauge(
      'cluster_known_nodes',
      'Number of known cluster nodes',
    );
    this.clusterSize = this.createGauge('cluster_size', 'Number of master nodes in cluster');
    this.clusterSlotsAssigned = this.createGauge(
      'cluster_slots_assigned',
      'Number of assigned slots',
    );
    this.clusterSlotsOk = this.createGauge('cluster_slots_ok', 'Number of slots in OK state');
    this.clusterSlotsFail = this.createGauge('cluster_slots_fail', 'Number of slots in FAIL state');
    this.clusterSlotsPfail = this.createGauge(
      'cluster_slots_pfail',
      'Number of slots in PFAIL state',
    );
    this.clusterStatsMessagesCrcMismatch = this.createGauge(
      'cluster_stats_messages_crc_mismatch',
      'Cluster bus messages rejected by the CRC integrity check (valkey#4201); any increase means on-wire corruption',
    );

    // Cluster Slot Metrics (Valkey 8.0+) - per connection, per slot
    this.clusterSlotKeys = this.createGauge('cluster_slot_keys', 'Keys in cluster slot', ['slot']);
    // The usage counters are cumulative on the owning node and only exist
    // with cluster-slot-stats-enabled; rate() them to find a hot slot.
    this.clusterSlotCpuUsecTotal = this.createGauge(
      'cluster_slot_cpu_usec_total',
      'CPU time spent on the cluster slot in microseconds (requires cluster-slot-stats-enabled)',
      ['slot'],
    );
    this.clusterSlotNetworkBytesInTotal = this.createGauge(
      'cluster_slot_network_bytes_in_total',
      'Bytes received for the cluster slot (requires cluster-slot-stats-enabled)',
      ['slot'],
    );
    this.clusterSlotNetworkBytesOutTotal = this.createGauge(
      'cluster_slot_network_bytes_out_total',
      'Bytes sent for the cluster slot (requires cluster-slot-stats-enabled)',
      ['slot'],
    );

    const shardLabels = ['node', 'node_id'];
    this.clusterShardCpuUsecPerSecond = this.createGauge(
      'cluster_shard_cpu_usec_per_second',
      'Smoothed CPU microseconds per second spent on the slots of the shard (requires cluster-slot-stats-enabled)',
      shardLabels,
    );
    this.clusterShardNetworkBytesInPerSecond = this.createGauge(
      'cluster_shard_network_bytes_in_per_second',
      'Smoothed bytes per second received for the slots of the shard (requires cluster-slot-stats-enabled)',
      shardLabels,
    );
    this.clusterShardNetworkBytesOutPerSecond = this.createGauge(
      'cluster_shard_network_bytes_out_per_second',
      'Smoothed bytes per second sent for the slots of the shard, to clients and once per replica for replication (requires cluster-slot-stats-enabled)',
      shardLabels,
    );
    this.clusterShardCpuShare = this.createGauge(
      'cluster_shard_cpu_share',
      'Share of the cluster-wide per-slot CPU rate that the shard takes, from 0 to 1, held at its last value while slot counters settle',
      shardLabels,
    );
    this.clusterShardNetworkShare = this.createGauge(
      'cluster_shard_network_share',
      'Share of the cluster-wide per-slot network rate, in plus out, that the shard takes, from 0 to 1. Bytes out count replication once per replica, so this is not client load alone',
      shardLabels,
    );
    this.clusterShardSlots = this.createGauge(
      'cluster_shard_slots',
      'Slots the shard owns, as counted for its load',
      shardLabels,
    );

    // Key Size Metrics (per connection). Pattern/per-key series come from the
    // latest persisted key analytics run (Pro feature, default every 5m) and
    // are removed when no fresh run exists; bucket series come from
    // INFO keysizes (Redis 8.0+; no Valkey version emits it) and are per node.
    // Every pattern/per-key family carries a `db` label: the collector stores
    // and ranks per logical database, so the same pattern or key name can occur
    // in more than one database. Without the label those rows would collide on
    // one series and overwrite each other (last write wins). Matches the `db`
    // dimension already carried by keysize_bucket_keys below.
    this.keyPatternMemoryBytes = this.createGauge(
      'key_pattern_memory_bytes',
      'Estimated total memory of keys matching pattern in a logical database, extrapolated from the sampled keys of the latest key analytics run (top (pattern, db) series by memory, bounded by METRICS_KEY_PATTERNS_TOP_N)',
      ['pattern', 'db'],
    );
    this.keyPatternAvgMemoryBytes = this.createGauge(
      'key_pattern_avg_memory_bytes',
      'Average per-key memory of keys matching pattern in a logical database, from the latest key analytics run',
      ['pattern', 'db'],
    );
    this.keyPatternMaxMemoryBytes = this.createGauge(
      'key_pattern_max_memory_bytes',
      'Largest single-key memory of keys matching pattern in a logical database, from the latest key analytics run',
      ['pattern', 'db'],
    );
    this.keyPatternKeys = this.createGauge(
      'key_pattern_keys',
      'Estimated keys matching pattern in a logical database, from the latest key analytics run',
      ['pattern', 'db'],
    );
    this.keyMemoryBytes = this.createGauge(
      'key_memory_bytes',
      "Memory of a single tracked key, from the latest key analytics run (the collector's tracked keys ranked by memory, bounded by METRICS_KEY_DETAILS_TOP_N; a huge-by-memory key the collector did not track may be absent)",
      ['key', 'type', 'db'],
    );
    this.keyCardinality = this.createGauge(
      'key_cardinality',
      "Elements in a tracked collection key, or byte length for strings (the collector's tracked keys ranked by memory, bounded by METRICS_KEY_DETAILS_TOP_N)",
      ['key', 'type', 'db'],
    );
    this.keysizeBucketKeys = this.createGauge(
      'keysize_bucket_keys',
      'Keys per INFO keysizes bucket (server-maintained log2 histogram, Redis 8.0+); metric="sizes" buckets byte length, "items" buckets element count',
      ['db', 'type', 'metric', 'bucket'],
    );

    // CPU Metrics (per connection)
    this.cpuSysSecondsTotal = this.createGauge(
      'cpu_sys_seconds_total',
      'System CPU consumed by the server',
    );
    this.cpuUserSecondsTotal = this.createGauge(
      'cpu_user_seconds_total',
      'User CPU consumed by the server',
    );

    // Slowlog Raw Metrics (per connection)
    this.slowlogLength = this.createGauge('slowlog_length', 'Current slowlog length');
    this.slowlogLastId = this.createGauge('slowlog_last_id', 'ID of last slowlog entry');

    // Vector Index Metrics (per connection, per index)
    this.vectorIndexDocs = this.createGauge(
      'vector_index_docs',
      'Current document count for a vector index',
      ['index'],
    );
    this.vectorIndexMemoryBytes = this.createGauge(
      'vector_index_memory_bytes',
      'Current memory usage for a vector index in bytes',
      ['index'],
    );
    this.vectorIndexFailures = this.createGauge(
      'vector_index_indexing_failures',
      'Cumulative hash_indexing_failures for a vector index',
      ['index'],
    );
    this.vectorIndexPercentIndexed = this.createGauge(
      'vector_index_percent_indexed',
      'Percent of documents indexed (0-100)',
      ['index'],
    );

    // Commandstats Metrics (per connection, per command)
    this.commandstatsCallsTotal = this.createGauge(
      'commandstats_calls_total',
      'Cumulative number of times a command has been executed (INFO commandstats.calls)',
      ['command'],
    );
    this.commandstatsLatencyUs = this.createGauge(
      'commandstats_latency_us',
      'Average command latency in microseconds (INFO commandstats.usec_per_call)',
      ['command'],
    );

    // Inference Latency Metrics (per connection, per bucket / per index)
    this.inferenceBucketP50Us = this.createGauge(
      'inference_bucket_p50_us',
      'p50 latency in microseconds for an inference bucket (FT.SEARCH:<index> | read | write)',
      ['bucket'],
    );
    this.inferenceBucketP95Us = this.createGauge(
      'inference_bucket_p95_us',
      'p95 latency in microseconds for an inference bucket',
      ['bucket'],
    );
    this.inferenceBucketP99Us = this.createGauge(
      'inference_bucket_p99_us',
      'p99 latency in microseconds for an inference bucket',
      ['bucket'],
    );
    this.inferenceUnhealthy = this.createGauge(
      'inference_unhealthy',
      'Whether an inference bucket is unhealthy (p50 > 10ms for FT.SEARCH buckets): 1 unhealthy, 0 healthy',
      ['bucket'],
    );
    this.inferenceSlaBreach = this.createGauge(
      'inference_sla_breach',
      'Whether the per-index p99 SLA is currently breached: 1 breached, 0 ok',
      ['index'],
    );

    // Poll Counter Metric (per connection)
    this.pollsTotal = new Counter({
      name: 'betterdb_polls_total',
      help: 'Total number of poll cycles completed',
      labelNames: ['connection'],
      registers: [this.registry],
    });
    this.pollStale = this.createGauge(
      'poll_stale',
      'Whether the connection has had no successful poll within the staleness bound: 1 stale, 0 fresh',
    );

    // Poll Duration Metric (per connection)
    this.pollDuration = new Histogram({
      name: 'betterdb_poll_duration_seconds',
      help: 'Duration of poll cycles in seconds',
      labelNames: ['connection', 'service'],
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });

    // Anomaly detection (per connection)
    this.anomalyEventsTotal = new Counter({
      name: 'betterdb_anomaly_events_total',
      help: 'Total anomaly events detected',
      labelNames: ['connection', 'severity', 'metric_type', 'anomaly_type'],
      registers: [this.registry],
    });
    this.correlatedGroupsTotal = new Counter({
      name: 'betterdb_correlated_groups_total',
      help: 'Total correlated anomaly groups',
      labelNames: ['connection', 'pattern', 'severity'],
      registers: [this.registry],
    });
    this.detectorConfigUpdatesTotal = new Counter({
      name: 'betterdb_detector_config_updates_total',
      help: 'Successful anomaly detector threshold config updates',
      registers: [this.registry],
    });
    this.anomalyEventsCurrent = this.createGauge('anomaly_events_current', 'Unresolved anomalies', [
      'severity',
    ]);
    this.anomalyBySeverity = this.createGauge(
      'anomaly_by_severity',
      'Anomalies in last hour by severity',
      ['severity'],
    );
    this.anomalyByMetric = this.createGauge(
      'anomaly_by_metric',
      'Anomalies in last hour by metric',
      ['metric_type'],
    );
    this.correlatedGroupsBySeverity = this.createGauge(
      'correlated_groups_by_severity',
      'Groups in last hour by severity',
      ['severity'],
    );
    this.correlatedGroupsByPattern = this.createGauge(
      'correlated_groups_by_pattern',
      'Groups in last hour by pattern',
      ['pattern'],
    );
    this.anomalyDetectionBufferReady = this.createGauge(
      'anomaly_buffer_ready',
      'Buffer ready state (1=ready, 0=warming)',
      ['metric_type'],
    );
    this.anomalyDetectionBufferMean = this.createGauge(
      'anomaly_buffer_mean',
      'Rolling mean for anomaly detection',
      ['metric_type'],
    );
    this.anomalyDetectionBufferStdDev = this.createGauge(
      'anomaly_buffer_stddev',
      'Rolling stddev for anomaly detection',
      ['metric_type'],
    );

    this.replicationGapBytes = this.createGauge(
      'replication_gap_bytes',
      'Replica offset gap behind its primary in the latest closed divergence window',
      ['node', 'replica'],
    );
    this.replicationSecondsBehind = this.createGauge(
      'replication_seconds_behind',
      'Estimated seconds the replica trails its primary in the latest closed divergence window',
      ['node', 'replica'],
    );
    this.replicationDivergenceLevel = this.createGauge(
      'replication_divergence_level',
      'Replication divergence level per replica: 0 none, 1 warning, 2 critical',
      ['node', 'replica'],
    );
    this.replicationWriteRate = this.createGauge(
      'replication_write_rate_bytes_per_second',
      'Smoothed replication stream write rate of the primary in bytes per second',
      ['node'],
    );
    this.replicationBacklogCoverage = this.createGauge(
      'replication_backlog_coverage_seconds',
      'Seconds of writes the replication backlog holds at the current write rate',
      ['node'],
    );
    this.connectionsReceivedPerSecond = this.createGauge(
      'connections_received_per_second',
      'New client connections accepted per second',
      ['node'],
    );
    this.connectionChurnPerOp = this.createGauge(
      'connection_churn_per_op',
      'New client connections per command processed',
      ['node'],
    );
    this.retryAmplificationState = this.createGauge(
      'retry_amplification_state',
      'Retry amplification classification: 0 none, 1 candidate, 2 amplifying',
      ['node'],
    );
    this.anomalyFanoutPrimaries = this.createGauge(
      'anomaly_fanout_primaries',
      'Primaries the anomaly fan-out checked, could not reach, was refused by, has not read yet, or does not dial, in the latest cycle',
      ['state'],
    );
    this.anomalyFanoutSweep = this.createGauge(
      'anomaly_fanout_sweep_seconds',
      'Seconds the anomaly fan-out of a connection takes to read every primary once',
    );
    this.anomalyFanoutGap = this.createGauge(
      'anomaly_fanout_gap',
      'Why the anomaly fan-out of a cluster or Sentinel connection dialed no primary in the latest cycle (1 for the current reason)',
      ['reason'],
    );
    this.incidentActive = this.createGauge(
      'incident_active',
      'Open incidents per connection, by matched pattern and recovery status',
      ['pattern', 'status'],
    );

    // Metric Forecasting
    this.metricForecastTimeToLimitSeconds = this.createGauge(
      'metric_forecast_time_to_limit_seconds',
      'Projected seconds until metric reaches configured ceiling.',
      ['metric_kind'],
    );

    // CVE Detection (storage-based, per-connection)
    this.cveFindings = this.createGauge(
      'cve_findings',
      'Current CVE findings by severity from the latest scan',
      ['severity'],
    );
    this.cveKev = this.createGauge(
      'cve_kev',
      'Current KEV-exploited CVE findings from the latest scan',
    );
    this.cveDatasetStale = this.createGauge(
      'cve_dataset_stale',
      'Whether the CVE scan is partial or sources are missing: 1 stale, 0 ok',
    );

    this.kvCacheHitRate = this.createGauge(
      'kv_cache_hit_rate',
      'LMCache token hit rate over the last 15 minutes',
      ['connection_id', 'engine', 'model'],
    );
    this.kvCacheChunks = this.createGauge('kv_cache_chunks', 'Estimated LMCache chunks stored', [
      'connection_id',
      'model',
    ]);
    this.kvCacheBytes = this.createGauge('kv_cache_bytes', 'Estimated bytes held by LMCache keys', [
      'connection_id',
      'model',
    ]);

    // OTLP Ingest Metrics
    this.otlpPointsAccepted = new Counter({
      name: 'betterdb_otlp_metric_points_accepted_total',
      help: 'OTLP metric data points accepted into external connections',
      registers: [this.registry],
    });
    this.otlpPointsDropped = new Counter({
      name: 'betterdb_otlp_metric_points_dropped_total',
      help: 'OTLP metric data points dropped, by reason',
      labelNames: ['reason'],
      registers: [this.registry],
    });
  }

  recordOtlpIngest(accepted: number, droppedByReason: Partial<Record<DropReason, number>>): void {
    if (accepted > 0) this.otlpPointsAccepted.inc(accepted);
    for (const [reason, count] of Object.entries(droppedByReason)) {
      if (count && count > 0) this.otlpPointsDropped.inc({ reason }, count);
    }
  }

  /**
   * Update metrics for ALL registered connections (used by /metrics endpoint).
   */
  async updateMetrics(): Promise<void> {
    // The background poller already refreshes INFO-based metrics every
    // pollIntervalMs, so a scrape arriving sooner than that gains nothing
    // from another full backend pass — without this gate, every additional
    // scraper (the endpoint supports published scrape credentials) multiplies
    // live Valkey/Postgres load for data at most pollIntervalMs fresher.
    const now = Date.now();
    if (now - this.lastScrapeRefreshAt < this.pollIntervalMs) {
      return;
    }
    this.lastScrapeRefreshAt = now;

    const connections = this.connectionRegistry.list();
    const connectedConnections = connections.filter((c) => c.isConnected && !this.isSentinelConnection(c.id));

    // Refresh INFO-based metrics for all connections; the scrape awaits only
    // the INFO phase and serves whatever storage-fed gauges the registry holds.
    // Connections refresh concurrently so a wedged node costs the pass one
    // bounded read instead of one per connection.
    await Promise.allSettled(
      connectedConnections.map(async (conn) => {
        try {
          // A poll already in flight for this connection is joined rather
          // than duplicated.
          await this.updateMetricsForConnection(conn.id);
        } catch (error) {
          this.logger.warn(
            `Failed to update metrics for connection ${conn.name}: ${error instanceof Error ? error.message : 'Unknown'}`,
          );
        }
      }),
    );
  }

  /**
   * Update storage-based metrics for a specific connection
   */
  private async updateStorageBasedMetricsForConnection(
    connectionId: string,
    epoch: number = this.currentStorageEpoch(connectionId),
  ): Promise<void> {
    if (this.isStorageSuperseded(connectionId, epoch)) {
      return;
    }
    if (this.freshness.isStale(connectionId, Date.now())) {
      return;
    }

    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);

    // Besides the storage epoch, every step re-checks that the per-connection
    // state object and label are still the ones this pass started with (the
    // same identity checks updateCveMetrics applies), so a pass that outlives
    // a removal + re-add cannot write into the replacement's state.
    const stillOwned = (): boolean =>
      !this.isStorageSuperseded(connectionId, epoch) &&
      this.perConnectionState.get(connectionId) === state &&
      this.getConnectionLabel(connectionId) === connLabel;

    if (this.isExternalConnection(connectionId)) {
      this.removeLiveAnalyticsSeries(connLabel, state);
    } else {
      await this.updateAclMetrics(connectionId, connLabel, state, epoch);
      if (!stillOwned()) return;
      await this.updateClientMetrics(connectionId, connLabel, state, epoch);
      if (!stillOwned()) return;
      await this.updateKeyAnalyticsMetrics(connectionId, connLabel, state, epoch);
      if (!stillOwned()) return;
    }
    await this.updateSlowlogMetrics(connectionId, connLabel, state);
    if (!stillOwned()) return;
    await this.updateCommandlogMetrics(connectionId, connLabel, state);
    if (!stillOwned()) return;
    await this.updateMetricForecastMetrics(connectionId, connLabel, epoch);
    if (!stillOwned()) return;
    await this.updateCveMetrics(connectionId, connLabel);
  }

  private isExternalConnection(connectionId: string): boolean {
    return this.connectionRegistry.getConfig(connectionId)?.connectionType === 'external';
  }

  private removeLiveAnalyticsSeries(connLabel: string, state: ConnectionMetricState): void {
    this.aclDeniedTotal.remove(connLabel);
    for (const reason of state.currentAclReasonLabels) {
      this.aclDeniedByReason.remove(connLabel, reason);
    }
    for (const user of state.currentAclUserLabels) {
      this.aclDeniedByUser.remove(connLabel, user);
    }
    this.clientConnectionsCurrent.remove(connLabel);
    this.clientConnectionsPeak.remove(connLabel);
    for (const name of state.currentClientNameLabels) {
      this.clientConnectionsByName.remove(connLabel, name);
    }
    for (const user of state.currentClientUserLabels) {
      this.clientConnectionsByUser.remove(connLabel, user);
    }
    this.removeKeyAnalyticsSeries(connLabel, state);
    this.removeKeysizeBucketSeries(connLabel, state);
    state.currentAclReasonLabels = new Set();
    state.currentAclUserLabels = new Set();
    state.currentClientNameLabels = new Set();
    state.currentClientUserLabels = new Set();
  }

  private async updateCveMetrics(connectionId: string, connLabel: string): Promise<void> {
    const state = this.getConnectionState(connectionId);
    const now = Date.now();
    if (isCveEnabled() === false) {
      if (state.lastCveConnLabel) {
        this.removeCveSeries(state.lastCveConnLabel);
        state.lastCveConnLabel = null;
      } else {
        this.removeCveSeries(connLabel);
      }
      state.lastCveFingerprint = null;
      state.lastCveCheckAt = 0;
      state.lastCveCheckedLabel = null;
      return;
    }
    // Re-addressing a connection orphans the old host:port series: drop it
    // before exporting under the new label.
    if (state.lastCveConnLabel && state.lastCveConnLabel !== connLabel) {
      this.removeCveSeries(state.lastCveConnLabel);
      state.lastCveConnLabel = null;
      state.lastCveFingerprint = null;
      state.lastCveCheckAt = 0;
    }
    if (
      state.lastCveCheckedLabel === connLabel &&
      now - state.lastCveCheckAt < PrometheusService.CVE_METRICS_REFRESH_MS
    ) {
      return;
    }
    state.lastCveCheckAt = now;
    state.lastCveCheckedLabel = connLabel;
    try {
      const scan = await this.storage.getCveScanResult(connectionId);

      if (this.perConnectionState.get(connectionId) !== state) {
        return;
      }
      if (this.getConnectionLabel(connectionId) !== connLabel) {
        return;
      }
      if (!scan) {
        // No scan yet: drop any previously exported series so a deleted or
        // never-scanned connection does not page forever on stale values.
        if (state.lastCveConnLabel) {
          this.removeCveSeries(state.lastCveConnLabel);
          state.lastCveConnLabel = null;
        } else {
          this.removeCveSeries(connLabel);
        }
        state.lastCveFingerprint = null;
        return;
      }
      if (
        state.lastCveFingerprint === scan.fingerprint &&
        state.lastCveConnLabel === connLabel
      ) {
        return;
      }
      const totals = { critical: 0, high: 0, medium: 0, low: 0 };
      let kev = 0;
      for (const node of scan.nodes) {
        totals.critical += node.severityCounts.critical;
        totals.high += node.severityCounts.high;
        totals.medium += node.severityCounts.medium;
        totals.low += node.severityCounts.low;
        for (const finding of node.findings) {
          if (finding.advisory.knownExploited === true) {
            kev += 1;
          }
        }
      }
      for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
        this.cveFindings.labels(connLabel, severity).set(totals[severity]);
      }
      this.cveKev.labels(connLabel).set(kev);
      const missingSources = scan.missingSources?.length ?? 0;
      this.cveDatasetStale
        .labels(connLabel)
        .set(scan.partial || missingSources > 0 ? 1 : 0);
      state.lastCveConnLabel = connLabel;
      state.lastCveFingerprint = scan.fingerprint;
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.debug(`CVE metrics scrape skipped for ${connectionId}: ${reason}`);
    }
  }

  /**
   * Drop all CVE gauge children for a connection label so removed or
   * re-addressed connections stop exporting (and alerting on) stale values.
   */
  private removeCveSeries(connLabel: string): void {
    try {
      for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
        this.cveFindings.remove(connLabel, severity);
      }
      this.cveKev.remove(connLabel);
      this.cveDatasetStale.remove(connLabel);
    } catch {
      // Best effort: a missing child must never fail a scrape.
    }
  }

  setKvCacheFootprint(connectionId: string, perModel: KvCacheModelFootprint[]): void {
    const series = this.kvCacheSeriesFor(connectionId);
    if (!series) return;
    const totals = new Map<string, { chunks: number; bytes: number | null }>();
    for (const entry of perModel) {
      const total = totals.get(entry.model) ?? { chunks: 0, bytes: 0 };
      total.chunks += entry.chunksEst;
      total.bytes = total.bytes === null || entry.bytesEst === null ? null : total.bytes + entry.bytesEst;
      totals.set(entry.model, total);
    }
    for (const model of series.models) {
      if (!totals.has(model)) {
        this.kvCacheChunks.remove(series.label, connectionId, model);
        this.kvCacheBytes.remove(series.label, connectionId, model);
      }
    }
    for (const [model, total] of totals) {
      this.kvCacheChunks.labels(series.label, connectionId, model).set(total.chunks);
      if (total.bytes === null) this.kvCacheBytes.remove(series.label, connectionId, model);
      else this.kvCacheBytes.labels(series.label, connectionId, model).set(total.bytes);
    }
    series.models = new Set(totals.keys());
  }

  setKvCacheHitRates(
    connectionId: string,
    rates: Array<{ engine: string; model: string; hitRate: number }>,
  ): void {
    const series = this.kvCacheSeriesFor(connectionId);
    if (!series) return;
    const next = new Set(rates.map((rate) => `${rate.engine}\u0000${rate.model}`));
    for (const key of series.rates) {
      if (!next.has(key)) {
        const [engine, model] = key.split('\u0000');
        this.kvCacheHitRate.remove(series.label, connectionId, engine, model);
      }
    }
    for (const rate of rates) {
      this.kvCacheHitRate.labels(series.label, connectionId, rate.engine, rate.model).set(rate.hitRate);
    }
    series.rates = next;
  }

  clearAllKvCache(): void {
    for (const connectionId of [...this.kvCacheSeries.keys()]) this.clearKvCache(connectionId);
  }

  clearKvCache(connectionId: string): void {
    const series = this.kvCacheSeries.get(connectionId);
    if (!series) return;
    this.kvCacheSeries.delete(connectionId);
    for (const model of series.models) {
      this.kvCacheChunks.remove(series.label, connectionId, model);
      this.kvCacheBytes.remove(series.label, connectionId, model);
    }
    for (const key of series.rates) {
      const [engine, model] = key.split('\u0000');
      this.kvCacheHitRate.remove(series.label, connectionId, engine, model);
    }
  }

  private kvCacheSeriesFor(
    connectionId: string,
  ): { label: string; models: Set<string>; rates: Set<string> } | null {
    const label = this.getConnectionLabel(connectionId);
    if (label === null) return null;
    const existing = this.kvCacheSeries.get(connectionId);
    if (existing && existing.label !== label) {
      this.clearKvCache(connectionId);
    }
    let series = this.kvCacheSeries.get(connectionId);
    if (!series) {
      series = { label, models: new Set(), rates: new Set() };
      this.kvCacheSeries.set(connectionId, series);
    }
    return series;
  }

  private async updateMetricForecastMetrics(
    connectionId: string,
    connLabel: string,
    epoch: number = this.currentStorageEpoch(connectionId),
  ): Promise<void> {
    if (!this.metricForecastingService) return;

    // Only export metrics for metric kinds that already have settings configured.
    // Avoids auto-provisioning settings rows as a side effect of Prometheus scraping.
    for (const metricKind of ALL_METRIC_KINDS) {
      try {
        const settings = await this.storage.getMetricForecastSettings(connectionId, metricKind);
        if (this.isStorageSuperseded(connectionId, epoch)) {
          return;
        }
        if (!settings || !settings.enabled) {
          this.metricForecastTimeToLimitSeconds.remove(connLabel, metricKind);
          continue;
        }

        const forecast = await this.metricForecastingService.getForecast(connectionId, metricKind);
        if (this.isStorageSuperseded(connectionId, epoch)) {
          return;
        }
        if (forecast.ceiling === null || !forecast.enabled) {
          this.metricForecastTimeToLimitSeconds.remove(connLabel, metricKind);
          continue;
        }

        if (!forecast.insufficientData) {
          if (forecast.timeToLimitMs !== null) {
            this.metricForecastTimeToLimitSeconds
              .labels(connLabel, metricKind)
              .set(forecast.timeToLimitMs / 1000);
          } else {
            // Stable/falling — remove label to avoid stale or sentinel values in Prometheus
            this.metricForecastTimeToLimitSeconds.remove(connLabel, metricKind);
          }
        }
      } catch (err) {
        this.logger.debug(
          `Metric forecast scrape skipped for ${connectionId}:${metricKind}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Run — and coalesce — the INFO phase of a metrics pass for ONE connection,
   * then start (without awaiting) the connection's storage refresh.
   *
   * Two independent entry points reach here — the background poller
   * (pollConnection) and the /metrics scrape (updateMetrics). Coalescing the
   * INFO phase onto one promise closes the concurrent-INFO race: a poll and a
   * scrape running getClusterInfo() at once, where an older response
   * completing last would move state.previousCrcMismatch backward and re-emit
   * the same cluster.bus.corruption delta on the next poll.
   *
   * The storage phase runs outside this entry, under its own coalesced
   * in-flight promise (startStorageRefresh) and its own epoch that only
   * connection removal retires. That closes the mid-storage-retirement race
   * (a new INFO pass retiring a running storage pass's epoch so that passes
   * drop each other's writes forever) without letting a slow storage read hold
   * the INFO entry: the next INFO can always start on time, so the freshness
   * stamp — and betterdb_poll_stale — depends on INFO replies alone.
   */
  private updateMetricsForConnection(connectionId: string): Promise<number> {
    const existing = this.updateMetricsInFlight.get(connectionId);
    if (existing !== undefined) {
      return existing;
    }
    // Starting a pass retires the previous epoch, so a reply that arrives after
    // this pass is abandoned cannot write metrics behind a newer pass.
    this.retireEpoch(connectionId);
    const epoch = this.currentEpoch(connectionId);
    // Captured now: a removal during the INFO phase must stop this pass from
    // starting storage work for the (possibly re-added) connection.
    const storageEpoch = this.currentStorageEpoch(connectionId);
    this.passDeadlines.set(connectionId, Date.now() + this.pollIntervalMs);
    const run: Promise<number> = (async () => {
      // A hung INFO releases the in-flight entry when the bound expires
      // (otherwise the entry would outlive every later pass and no connection
      // would ever be re-read).
      await this.readWithTimeout(
        this.runUpdateMetricsForConnection(connectionId, epoch),
        this.pollIntervalMs,
        `INFO update for ${connectionId}`,
      );
      if (!this.isStorageSuperseded(connectionId, storageEpoch)) {
        void this.startStorageRefresh(connectionId);
      }
      return epoch;
    })().finally(() => {
      // Compare-and-delete: only clear the entry if it is still ours. If the
      // connection was removed (cleanupConnectionMetrics) or re-added with a
      // fresh in-flight update while this one ran, we must not evict that
      // newer entry.
      if (this.updateMetricsInFlight.get(connectionId) === run) {
        this.updateMetricsInFlight.delete(connectionId);
      }
    });
    this.updateMetricsInFlight.set(connectionId, run);
    return run;
  }

  /**
   * Start the storage-based metrics refresh for a connection, or join the one
   * already running (refreshes never stack). The returned promise never
   * rejects.
   */
  private startStorageRefresh(connectionId: string): Promise<void> {
    const existing = this.storageRefreshInFlight.get(connectionId);
    if (existing !== undefined) {
      return existing;
    }
    const storageEpoch = this.currentStorageEpoch(connectionId);
    const run: Promise<void> = (async () => {
      try {
        await this.updateStorageBasedMetricsForConnection(connectionId, storageEpoch);
      } catch (error) {
        this.logger.warn(
          `Storage-based metrics refresh failed for ${connectionId}: ${error instanceof Error ? error.message : error}`,
        );
      }
    })().finally(() => {
      if (this.storageRefreshInFlight.get(connectionId) === run) {
        this.storageRefreshInFlight.delete(connectionId);
      }
    });
    this.storageRefreshInFlight.set(connectionId, run);
    return run;
  }

  /** Test hook: wait for every storage refresh currently in flight to settle. */
  async flushStorageRefreshes(): Promise<void> {
    await Promise.allSettled([...this.storageRefreshInFlight.values()]);
  }

  private readInfo(connectionId: string, client: DatabasePort): Promise<InfoResponse> {
    const outstanding = this.infoReadsInFlight.get(connectionId);
    if (outstanding !== undefined) {
      return outstanding;
    }
    const read = client.getInfoParsed();
    const release = (): void => {
      if (this.infoReadsInFlight.get(connectionId) === read) {
        this.infoReadsInFlight.delete(connectionId);
      }
    };
    read.then(release, release);
    this.infoReadsInFlight.set(connectionId, read);
    return read;
  }

  private currentEpoch(connectionId: string): number {
    return this.connectionEpochs.get(connectionId) ?? 0;
  }

  private retireEpoch(connectionId: string): void {
    this.connectionEpochs.set(connectionId, this.currentEpoch(connectionId) + 1);
  }

  private claimFailover(
    connectionId: string,
    signature: FailoverSignature,
    stateChangedAt?: number,
  ): boolean {
    const identity = this.clusterIdentity;
    if (!identity) return true;
    return identity.claimFailover(
      identity.clusterKeyOf(connectionId),
      signature,
      Date.now(),
      stateChangedAt,
    );
  }

  private isSuperseded(connectionId: string, epoch: number): boolean {
    return this.currentEpoch(connectionId) !== epoch;
  }

  private currentStorageEpoch(connectionId: string): number {
    return this.storageEpochs.get(connectionId) ?? 0;
  }

  private retireStorageEpoch(connectionId: string): void {
    this.storageEpochs.set(connectionId, this.currentStorageEpoch(connectionId) + 1);
  }

  private isStorageSuperseded(connectionId: string, epoch: number): boolean {
    return this.currentStorageEpoch(connectionId) !== epoch;
  }

  private async runUpdateMetricsForConnection(
    connectionId: string,
    epoch: number = this.currentEpoch(connectionId),
  ): Promise<void> {
    const client = this.connectionRegistry.get(connectionId);
    if (!client) {
      this.logger.warn(`No client for connection ${connectionId}, skipping metrics`);
      return;
    }

    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    const config = this.connectionRegistry.getConfig(connectionId);
    const external = this.isExternalConnection(connectionId);
    const absentAsZero = !external;
    const previousLabel = this.freshness.observe(connectionId, connLabel, Date.now());
    if (previousLabel !== undefined) {
      this.releaseLabel(previousLabel);
    }

    try {
      const info = await this.readInfo(connectionId, client);
      if (this.shardOutages.delete(connectionId)) {
        this.logger.log(`INFO-based metrics for ${connLabel} are read again`);
      }
      if (!external && info.persistence?.rdb_last_bgsave_status === 'err') {
        await this.refreshRdbStopsWrites(client, state);
      }
      // A reply is evidence the connection is alive even when this pass no
      // longer owns the metrics, and markFresh only updates a connection the
      // tracker still knows under this same label — so a removed one stays
      // removed and an ID reused for another host keeps its own label.
      this.freshness.markFresh(connectionId, connLabel, Date.now());
      // The connection may have been removed, or this pass superseded by a
      // newer one, while the read was outstanding. Writing now would recreate
      // series cleanup has already dropped and move shared per-connection
      // state behind a newer pass.
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }

      this.updateServerMetrics(info, connLabel, state, absentAsZero);
      this.updateClientInfoMetrics(info, connLabel, connectionId, config, absentAsZero);
      this.updateMemoryMetrics(info, connLabel, connectionId, config, absentAsZero);
      this.updateStatsMetrics(info, connLabel, absentAsZero);
      this.updateCpuMetrics(info, connLabel, absentAsZero);
      this.updatePersistenceMetrics(info, connLabel, absentAsZero);
      if (!external) {
        this.dispatchWriteRejection(info, state, connectionId, config);
      }
      this.updateReplicationMetrics(info, connLabel, connectionId, config, absentAsZero);
      this.updateKeyspaceMetricsFromInfo(info, connLabel, state, absentAsZero);
      if (external) {
        return;
      }
      await this.updateClusterMetricsFromInfo(
        client,
        info,
        connLabel,
        connectionId,
        state,
        config,
        epoch,
      );
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }
      await this.updateSlowlogRawMetrics(connLabel, connectionId, config, epoch);
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }
      await this.updateKeySizeDistributionMetrics(client, connLabel, connectionId, state, epoch);
    } catch (error) {
      if (error instanceof ProxyShardsUnavailableError) {
        // A shard that is down fails every scrape: logged once, and when it answers again.
        if (this.shardOutages.has(connectionId)) {
          this.logger.debug(`Skipped INFO-based metrics for ${connLabel} again: ${error.message}`);
        } else {
          this.shardOutages.add(connectionId);
          this.logger.warn(`Skipped INFO-based metrics for ${connLabel}: ${error.message}`);
        }
      } else {
        this.logger.error(`Failed to update INFO-based metrics for ${connLabel}`, error);
      }
    }
  }

  private updateServerMetrics(
    info: InfoResponse,
    connLabel: string,
    state: ConnectionMetricState,
    absentAsZero: boolean,
  ): void {
    if (!info.server) {
      if (!absentAsZero) {
        this.uptimeInSeconds.remove(connLabel);
        this.removeInstanceInfo(connLabel, state);
      }
      return;
    }

    this.setInfoGauge(this.uptimeInSeconds, connLabel, info.server.uptime_in_seconds, absentAsZero);

    const rawVersion = info.server.valkey_version || info.server.redis_version;
    const rawRole = info.replication?.role;
    const rawOs = info.server.os;
    if (!rawVersion && !rawRole && !rawOs) {
      this.removeInstanceInfo(connLabel, state);
      return;
    }

    const version = rawVersion || 'unknown';
    const role = rawRole || 'unknown';
    const os = rawOs || 'unknown';
    const previous = state.instanceInfoLabels;
    if (previous && (previous[0] !== version || previous[1] !== role || previous[2] !== os)) {
      this.instanceInfo.remove(connLabel, ...previous);
    }
    state.instanceInfoLabels = [version, role, os];
    this.instanceInfo.labels(connLabel, version, role, os).set(1);
  }

  private removeInstanceInfo(connLabel: string, state: ConnectionMetricState): void {
    if (state.instanceInfoLabels) {
      this.instanceInfo.remove(connLabel, ...state.instanceInfoLabels);
      state.instanceInfoLabels = null;
    }
  }

  private readInfoNumber(
    raw: string | undefined,
    absentAsZero: boolean,
    parse: (raw: string) => number = parseInt,
  ): number | null {
    const value = raw === undefined ? NaN : parse(raw);
    if (Number.isNaN(value)) {
      return absentAsZero ? 0 : null;
    }
    return value;
  }

  private setOrRemove(gauge: Gauge, connLabel: string, value: number | null): void {
    if (value === null) {
      gauge.remove(connLabel);
      return;
    }
    gauge.labels(connLabel).set(value);
  }

  private setInfoGauge(
    gauge: Gauge,
    connLabel: string,
    raw: string | undefined,
    absentAsZero: boolean,
    parse: (raw: string) => number = parseInt,
  ): void {
    this.setOrRemove(gauge, connLabel, this.readInfoNumber(raw, absentAsZero, parse));
  }

  private setInfoFlag(
    gauge: Gauge,
    connLabel: string,
    raw: string | undefined,
    expected: string,
    absentAsZero: boolean,
  ): void {
    if (raw === undefined && !absentAsZero) {
      gauge.remove(connLabel);
      return;
    }
    gauge.labels(connLabel).set(raw === expected ? 1 : 0);
  }

  private setPresentInfoGauge(
    gauge: Gauge,
    connLabel: string,
    raw: string | undefined,
    absentAsZero: boolean,
  ): void {
    if (raw) {
      gauge.labels(connLabel).set(parseInt(raw) || 0);
    } else if (!absentAsZero) {
      gauge.remove(connLabel);
    }
  }

  private infoSection<T>(section: T | undefined, absentAsZero: boolean): Partial<T> | undefined {
    return section ?? (absentAsZero ? undefined : {});
  }

  private updateClientInfoMetrics(
    info: InfoResponse,
    connLabel: string,
    connectionId: string,
    _config: { host: string; port: number } | null,
    absentAsZero: boolean,
  ): void {
    const clients = this.infoSection(info.clients, absentAsZero);
    if (!clients) return;

    const connectedClients = this.readInfoNumber(clients.connected_clients, absentAsZero);
    const maxClients = absentAsZero
      ? parseInt(clients.maxclients ?? '') || 10000
      : this.readInfoNumber(clients.maxclients, false);

    this.setOrRemove(this.connectedClients, connLabel, connectedClients);
    this.setInfoGauge(this.blockedClients, connLabel, clients.blocked_clients, absentAsZero);
    this.setPresentInfoGauge(
      this.trackingClients,
      connLabel,
      clients.tracking_clients,
      absentAsZero,
    );

    // Webhook dispatch for connection.critical
    if (
      this.webhookDispatcher &&
      connectedClients !== null &&
      maxClients !== null &&
      maxClients > 0
    ) {
      const usedPercent = (connectedClients / maxClients) * 100;
      this.webhookDispatcher
        .dispatchThresholdAlertPerWebhook(
          WebhookEventType.CONNECTION_CRITICAL,
          'connection_critical',
          usedPercent,
          'connectionCriticalPercent',
          true,
          {
            currentConnections: connectedClients,
            maxConnections: maxClients,
            usedPercent: parseFloat(usedPercent.toFixed(2)),
            message: `Connection usage critical: ${usedPercent.toFixed(1)}% (${connectedClients} / ${maxClients})`,
          },
          connectionId,
        )
        .catch((err) => {
          this.logger.error('Failed to dispatch connection.critical webhook', err);
        });
    }
  }

  // valkey-proxy: the fullest shard with a limit, from the fields the INFO fold adds; null otherwise.
  private fullestProxyShard(
    memory: Partial<MemoryInfo>,
  ): { addr: string; used: number; max: number } | null {
    const fields = memory as Record<string, string | undefined>;
    const used = Number(fields.proxy_fullest_shard_used_memory);
    const max = Number(fields.proxy_fullest_shard_maxmemory);
    const addr = fields.proxy_fullest_shard_addr;
    if (!addr || !Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return null;
    return { addr, used, max };
  }

  private updateMemoryMetrics(
    info: InfoResponse,
    connLabel: string,
    connectionId: string,
    config: { host: string; port: number } | null,
    absentAsZero: boolean,
  ): void {
    const memory = this.infoSection(info.memory, absentAsZero);
    if (!memory) return;

    const memoryUsed = this.readInfoNumber(memory.used_memory, absentAsZero);
    const maxMemory = this.readInfoNumber(memory.maxmemory, absentAsZero);
    const maxmemoryPolicy = memory.maxmemory_policy || (absentAsZero ? 'noeviction' : undefined);

    this.setOrRemove(this.memoryUsedBytes, connLabel, memoryUsed);
    this.setInfoGauge(this.memoryUsedRssBytes, connLabel, memory.used_memory_rss, absentAsZero);
    this.setInfoGauge(this.memoryUsedPeakBytes, connLabel, memory.used_memory_peak, absentAsZero);
    this.setOrRemove(this.memoryMaxBytes, connLabel, maxMemory);
    this.setInfoGauge(
      this.memoryFragmentationRatio,
      connLabel,
      memory.mem_fragmentation_ratio,
      absentAsZero,
      parseFloat,
    );
    this.setInfoGauge(
      this.memoryFragmentationBytes,
      connLabel,
      memory.mem_fragmentation_bytes,
      absentAsZero,
    );

    const fullest = this.fullestProxyShard(memory);
    this.setOrRemove(
      this.memoryFullestShardUsedRatio,
      connLabel,
      fullest ? fullest.used / fullest.max : null,
    );

    // Through valkey-proxy the totals average the shards, so the fullest shard is judged.
    const alertUsed = fullest?.used ?? memoryUsed;
    const alertMax = fullest?.max ?? maxMemory;
    if (this.webhookDispatcher && alertUsed !== null && alertMax !== null && alertMax > 0) {
      const usedPercent = (alertUsed / alertMax) * 100;
      const where = fullest ? ` on shard ${fullest.addr}` : '';

      this.webhookDispatcher
        .dispatchThresholdAlertPerWebhook(
          WebhookEventType.MEMORY_CRITICAL,
          'memory_critical',
          usedPercent,
          'memoryCriticalPercent',
          true,
          {
            usedBytes: alertUsed,
            maxBytes: alertMax,
            usedPercent: parseFloat(usedPercent.toFixed(2)),
            usedMemoryHuman: this.formatBytes(alertUsed),
            maxMemoryHuman: this.formatBytes(alertMax),
            ...(fullest ? { shard: fullest.addr } : {}),
            message: `Memory usage critical${where}: ${usedPercent.toFixed(1)}% (${this.formatBytes(alertUsed)} / ${this.formatBytes(alertMax)})`,
          },
          connectionId,
        )
        .catch((err) => {
          this.logger.error('Failed to dispatch memory.critical webhook', err);
        });

      // Compliance alert for enterprise tier. OTLP mirrors the webhook's edge
      // semantics: dispatchComplianceAlert resolves true only when the alert
      // edge fired (hysteresis) and the license tier allows it.
      // Evaluated on every poll (not only above 80%) so each webhook's
      // complianceMemoryPercent decides, and recovery re-arms the alert.
      if (maxmemoryPolicy === 'noeviction' && this.webhookEventsEnterpriseService) {
        this.webhookEventsEnterpriseService
          .dispatchComplianceAlert({
            complianceType: 'data_retention',
            severity: 'high',
            memoryUsedPercent: usedPercent,
            maxmemoryPolicy,
            message: `Compliance alert: Memory at ${usedPercent.toFixed(1)}% with 'noeviction' policy may cause data loss and violate retention policies`,
            timestamp: Date.now(),
            instance: { host: config?.host || 'localhost', port: config?.port || 6379 },
            connectionId,
          })
          .then((fired) => {
            if (fired) {
              this.otelEvents?.dispatch(
                WebhookEventType.COMPLIANCE_ALERT,
                { memoryUsedPercent: usedPercent, maxmemoryPolicy, severity: 'high' },
                connectionId,
              );
            }
          })
          .catch((err) => {
            this.logger.error('Failed to dispatch compliance.alert webhook', err);
          });
      }
    }
  }

  private updateStatsMetrics(info: InfoResponse, connLabel: string, absentAsZero: boolean): void {
    const stats = this.infoSection(info.stats, absentAsZero);
    if (!stats) return;

    const set = (gauge: Gauge, raw: string | undefined, parse?: (raw: string) => number) =>
      this.setInfoGauge(gauge, connLabel, raw, absentAsZero, parse);
    set(this.connectionsReceivedTotal, stats.total_connections_received);
    set(this.commandsProcessedTotal, stats.total_commands_processed);
    set(this.instantaneousOpsPerSec, stats.instantaneous_ops_per_sec);
    set(this.instantaneousInputKbps, stats.instantaneous_input_kbps, parseFloat);
    set(this.instantaneousOutputKbps, stats.instantaneous_output_kbps, parseFloat);
    set(this.keyspaceHitsTotal, stats.keyspace_hits);
    set(this.keyspaceMissesTotal, stats.keyspace_misses);
    set(this.evictedKeysTotal, stats.evicted_keys);
    set(this.expiredKeysTotal, stats.expired_keys);
    set(this.rejectedConnectionsTotal, stats.rejected_connections);
    set(this.syncFullTotal, stats.sync_full);
    set(this.syncPartialOkTotal, stats.sync_partial_ok);
    set(this.syncPartialErrTotal, stats.sync_partial_err);
    set(this.netInputBytesTotal, stats.total_net_input_bytes);
    set(this.netOutputBytesTotal, stats.total_net_output_bytes);
    set(this.pubsubChannels, stats.pubsub_channels);
    set(this.pubsubPatterns, stats.pubsub_patterns);
    // total_error_replies only exists on Redis 6.2+ and Valkey. An older server
    // omits it, and reporting 0 there would read as "no errors" rather than
    // "not reported", so it is removed when absent even for live connections.
    this.setOrRemove(
      this.errorRepliesTotal,
      connLabel,
      this.readInfoNumber(stats.total_error_replies, false),
    );
  }

  private updateCpuMetrics(info: InfoResponse, connLabel: string, absentAsZero: boolean): void {
    const cpu = this.infoSection(info.cpu, absentAsZero);
    if (!cpu) return;

    this.setInfoGauge(
      this.cpuSysSecondsTotal,
      connLabel,
      cpu.used_cpu_sys,
      absentAsZero,
      parseFloat,
    );
    this.setInfoGauge(
      this.cpuUserSecondsTotal,
      connLabel,
      cpu.used_cpu_user,
      absentAsZero,
      parseFloat,
    );
  }

  /**
   * writes.rejected / writes.recovered: the server refusing writes (MISCONF,
   * OOM, READONLY, NOREPLICAS) moves no memory, CPU or latency signal, so it is
   * read from the persistence status and errorstats deltas already in INFO.
   */
  private dispatchWriteRejection(
    info: InfoResponse,
    state: ConnectionMetricState,
    connectionId: string,
    config: { host: string; port: number } | null,
  ): void {
    const result = evaluateWriteRejection(state.writeRejection, {
      persistence: info.persistence,
      errorstats: info.errorstats,
      role: info.replication?.role,
      usedMemory: parseMemoryField(info.memory?.used_memory),
      maxMemory: parseMemoryField(info.memory?.maxmemory),
      memNotCountedForEvict: parseMemoryField(info.memory?.mem_not_counted_for_evict),
      rdbStopsWrites: state.rdbStopsWrites?.value ?? null,
      now: Date.now(),
    });
    if (result.transition === null) return;

    // An escalation re-sends writes.rejected, flagged, rather than a new event type.
    const escalated = result.transition === 'escalated';
    const rejected = result.transition === 'rejected' || escalated;
    const eventType = rejected
      ? WebhookEventType.WRITES_REJECTED
      : WebhookEventType.WRITES_RECOVERED;
    const attributes = {
      causes: result.causes,
      severity: result.severity,
      rejectedSinceLastPoll: result.rejectedSinceLastPoll,
      ...(result.rejectingForMs === null ? {} : { rejectingForMs: result.rejectingForMs }),
      ...(escalated ? { escalated: true } : {}),
    };
    const message = rejected
      ? `Writes are being rejected (${result.causes.join(', ')})${result.severity === 'critical' ? ' and clients are receiving errors' : ''}`
      : `Writes accepted again after ${Math.round((result.rejectingForMs ?? 0) / 1000)}s`;

    if (rejected) {
      this.logger.error(`${message} on ${connectionId}`);
    } else {
      this.logger.log(`${message} on ${connectionId}`);
    }

    // OTLP attributes must be flat scalars; arrays and objects are dropped.
    const otelAttributes: Record<string, string | number | boolean> = {
      causes: result.causes.join(','),
      severity: result.severity,
      ...(result.rejectingForMs === null ? {} : { rejectingForMs: result.rejectingForMs }),
      ...(escalated ? { escalated: true } : {}),
    };
    for (const [code, count] of Object.entries(result.rejectedSinceLastPoll)) {
      otelAttributes[`rejected.${code}`] = count;
    }

    try {
      this.otelEvents?.dispatch(eventType, otelAttributes, connectionId);
    } catch (err) {
      this.logger.error(`Failed to dispatch ${eventType} OTLP event`, err);
    }
    this.webhookDispatcher
      ?.dispatchEvent(
        eventType,
        {
          ...attributes,
          message,
          timestamp: Date.now(),
          instance: { host: config?.host || 'localhost', port: config?.port || 6379 },
        },
        connectionId,
      )
      .catch((err) => {
        this.logger.error(`Failed to dispatch ${eventType} webhook`, err);
      });
  }

  /**
   * A failed BGSAVE refuses writes only with stop-writes-on-bgsave-error yes
   * and save points configured. Managed services often block CONFIG, so a
   * failure caches null (unknown) and never fails the poll.
   */
  private async refreshRdbStopsWrites(
    client: DatabasePort,
    state: ConnectionMetricState,
  ): Promise<void> {
    const now = Date.now();
    if (state.rdbStopsWrites && now - state.rdbStopsWrites.fetchedAt < RDB_STOPS_WRITES_TTL_MS) {
      return;
    }
    let value: boolean | null;
    try {
      // Bounded so a hung CONFIG reply can't stall the poll pass; a timeout
      // lands in the catch and is cached as unknown like any other failure.
      const [stop, save] = await this.readWithTimeout(
        Promise.all([
          client.getConfigValue('stop-writes-on-bgsave-error'),
          client.getConfigValue('save'),
        ]),
        Math.min(this.pollIntervalMs, DEMOTED_NODE_READ_TIMEOUT_MS),
        'stop-writes CONFIG GET',
      );
      value = stop === null ? null : stop === 'yes' && (save ?? '').trim() !== '';
    } catch {
      value = null;
    }
    state.rdbStopsWrites = { value, fetchedAt: now };
  }

  private updatePersistenceMetrics(
    info: InfoResponse,
    connLabel: string,
    absentAsZero: boolean,
  ): void {
    const persistence = this.infoSection(info.persistence, absentAsZero);
    if (!persistence) return;

    this.setInfoGauge(
      this.rdbChangesSinceLastSave,
      connLabel,
      persistence.rdb_changes_since_last_save,
      absentAsZero,
    );
    this.setInfoGauge(
      this.rdbLastSaveTimestampSeconds,
      connLabel,
      persistence.rdb_last_save_time,
      absentAsZero,
    );
    this.setInfoFlag(
      this.rdbLastBgsaveOk,
      connLabel,
      persistence.rdb_last_bgsave_status,
      'ok',
      // Absent is unknown, not failed: recording 0 would fire BetterDBPersistenceFailing.
      false,
    );
    this.setInfoFlag(this.aofEnabled, connLabel, persistence.aof_enabled, '1', absentAsZero);
    this.setInfoFlag(
      this.aofLastBgrewriteOk,
      connLabel,
      persistence.aof_last_bgrewrite_status,
      'ok',
      absentAsZero,
    );
  }

  private updateReplicationMetrics(
    info: InfoResponse,
    connLabel: string,
    connectionId: string,
    config: { host: string; port: number } | null,
    absentAsZero: boolean,
  ): void {
    const replication = info.replication;
    const role = replication?.role;
    const isReplica = isReplicaRole(role);
    this.webhookEventsProService?.observeReplication(
      connectionId,
      replication as Record<string, string | undefined> | undefined,
      { host: config?.host || 'localhost', port: config?.port || 6379 },
    );

    if (replication === undefined || role === undefined) {
      this.masterLinkUp.remove(connLabel);
      this.masterLastIoSecondsAgo.remove(connLabel);
      this.setPresentInfoGauge(this.connectedSlaves, connLabel, replication?.connected_slaves, false);
      this.setPresentInfoGauge(
        this.replicationOffset,
        connLabel,
        replication?.master_repl_offset,
        absentAsZero,
      );
      return;
    }

    if (role !== 'master' && !isReplica) {
      this.webhookEventsProService?.clearReplicationLag(connectionId);
      this.clearRoleSpecificReplicationSeries(connLabel);
      if (!absentAsZero) {
        this.replicationOffset.remove(connLabel);
      }
      return;
    }

    if (role === 'master') {
      this.webhookEventsProService?.clearReplicationLag(connectionId);
      this.masterLinkUp.remove(connLabel);
      this.masterLastIoSecondsAgo.remove(connLabel);
      this.setInfoGauge(
        this.connectedSlaves,
        connLabel,
        replication.connected_slaves,
        absentAsZero,
      );
      this.setPresentInfoGauge(
        this.replicationOffset,
        connLabel,
        replication.master_repl_offset,
        absentAsZero,
      );
    } else {
      this.connectedSlaves.remove(connLabel);
      const masterLinkStatus = replication.master_link_status;
      this.setInfoFlag(this.masterLinkUp, connLabel, masterLinkStatus, 'up', absentAsZero);

      const lastIoSecondsAgo = this.readInfoNumber(
        replication.master_last_io_seconds_ago,
        absentAsZero,
      );
      this.setPresentInfoGauge(
        this.masterLastIoSecondsAgo,
        connLabel,
        replication.master_last_io_seconds_ago,
        absentAsZero,
      );

      this.setPresentInfoGauge(
        this.replicationOffset,
        connLabel,
        replication.slave_repl_offset,
        absentAsZero,
      );

      // Webhook dispatch for replication.lag
      if (this.webhookEventsProService && masterLinkStatus === 'up' && lastIoSecondsAgo !== null) {
        this.webhookEventsProService
          .dispatchReplicationLag({
            lagSeconds: lastIoSecondsAgo,
            threshold: 10,
            masterLinkStatus,
            timestamp: Date.now(),
            instance: { host: config?.host || 'localhost', port: config?.port || 6379 },
            connectionId,
          })
          .catch((err) => {
            this.logger.error('Failed to dispatch replication.lag webhook', err);
          });
      } else if (masterLinkStatus !== undefined && masterLinkStatus !== 'up') {
        this.webhookEventsProService?.clearReplicationLag(connectionId);
      }
    }
  }

  private clearRoleSpecificReplicationSeries(connLabel: string): void {
    this.connectedSlaves.remove(connLabel);
    this.masterLinkUp.remove(connLabel);
    this.masterLastIoSecondsAgo.remove(connLabel);
  }

  private updateKeyspaceMetricsFromInfo(
    info: InfoResponse,
    connLabel: string,
    state: ConnectionMetricState,
    absentAsZero: boolean,
  ): void {
    const keyspace = this.infoSection(info.keyspace, absentAsZero);
    if (!keyspace) return;

    const newDbLabels = new Set<string>();
    let totalKeys = 0;
    let totalExpiring = 0;
    let sawExpires = false;

    for (const [dbKey, dbInfo] of Object.entries(keyspace as Record<string, unknown>)) {
      // parseInfoToTyped emits typed objects for db* entries; anything still
      // a string is a non-db or unparseable line.
      if (!dbInfo || typeof dbInfo !== 'object') continue;
      // Emit the bare logical-database index ("0", "1", ...) rather than the raw
      // INFO keyspace key ("db0"), so the `db` label matches the key-analytics
      // and keysize-bucket families and a PromQL join on `db` across all of them
      // matches.
      const db = dbKey.replace(/^db/, '');
      newDbLabels.add(db);

      const parsedInfo = dbInfo as { keys: number; expires?: number; avg_ttl?: number };
      this.dbKeys.labels(connLabel, db).set(parsedInfo.keys || 0);
      if (absentAsZero || parsedInfo.expires !== undefined) {
        this.dbKeysExpiring.labels(connLabel, db).set(parsedInfo.expires || 0);
        sawExpires = true;
      } else {
        this.dbKeysExpiring.remove(connLabel, db);
      }
      if (absentAsZero || parsedInfo.avg_ttl !== undefined) {
        this.dbAvgTtlSeconds.labels(connLabel, db).set((parsedInfo.avg_ttl || 0) / 1000);
      } else {
        this.dbAvgTtlSeconds.remove(connLabel, db);
      }
      totalKeys += parsedInfo.keys || 0;
      totalExpiring += parsedInfo.expires || 0;
    }

    const hasTotals = absentAsZero || newDbLabels.size > 0;
    this.setOrRemove(this.keyspaceKeys, connLabel, hasTotals ? totalKeys : null);
    this.setOrRemove(
      this.keyspaceKeysExpiring,
      connLabel,
      absentAsZero ? totalExpiring : sawExpires ? totalExpiring : null,
    );

    // Remove stale db labels for this connection
    for (const staleDb of state.currentKeyspaceDbLabels) {
      if (!newDbLabels.has(staleDb)) {
        if (absentAsZero) {
          this.dbKeys.labels(connLabel, staleDb).set(0);
          this.dbKeysExpiring.labels(connLabel, staleDb).set(0);
          this.dbAvgTtlSeconds.labels(connLabel, staleDb).set(0);
        } else {
          this.dbKeys.remove(connLabel, staleDb);
          this.dbKeysExpiring.remove(connLabel, staleDb);
          this.dbAvgTtlSeconds.remove(connLabel, staleDb);
        }
      }
    }

    state.currentKeyspaceDbLabels = newDbLabels;
  }

  private async updateClusterMetricsFromInfo(
    client: DatabasePort,
    info: InfoResponse,
    connLabel: string,
    connectionId: string,
    state: ConnectionMetricState,
    config: { host: string; port: number } | null,
    epoch: number = this.currentEpoch(connectionId),
  ): Promise<void> {
    const clusterEnabled = info.cluster?.cluster_enabled === '1';
    this.clusterEnabled.labels(connLabel).set(clusterEnabled ? 1 : 0);

    if (!clusterEnabled) {
      this.clusterIdentity?.forget(connectionId);
      this.clearSlotSeries(connectionId, connLabel, state);
      return;
    }

    if (!this.runtimeCapabilityTracker.isAvailable(connectionId, 'canClusterInfo')) {
      this.clearSlotSeries(connectionId, connLabel, state);
      return;
    }

    try {
      const clusterInfo = await client.getClusterInfo();
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }

      const clusterState = clusterInfo.cluster_state;
      const slotsFail = parseInt(clusterInfo.cluster_slots_fail) || 0;

      if (clusterInfo.cluster_known_nodes) {
        this.clusterKnownNodes
          .labels(connLabel)
          .set(parseInt(clusterInfo.cluster_known_nodes) || 0);
      }
      if (clusterInfo.cluster_size) {
        this.clusterSize.labels(connLabel).set(parseInt(clusterInfo.cluster_size) || 0);
      }
      if (clusterInfo.cluster_slots_assigned) {
        this.clusterSlotsAssigned
          .labels(connLabel)
          .set(parseInt(clusterInfo.cluster_slots_assigned) || 0);
      }
      if (clusterInfo.cluster_slots_ok) {
        this.clusterSlotsOk.labels(connLabel).set(parseInt(clusterInfo.cluster_slots_ok) || 0);
      }
      if (clusterInfo.cluster_slots_fail) {
        this.clusterSlotsFail.labels(connLabel).set(slotsFail);
      }
      if (clusterInfo.cluster_slots_pfail) {
        this.clusterSlotsPfail
          .labels(connLabel)
          .set(parseInt(clusterInfo.cluster_slots_pfail) || 0);
      }

      // Cluster-bus CRC integrity (valkey#4201). The field is only present on
      // builds shipping the check with `cluster-crc-enabled` on; a "0" value is
      // still truthy, so an absent field (undefined) is the only skipped case.
      const crcRaw = clusterInfo.cluster_stats_messages_crc_mismatch;
      if (!crcRaw) {
        // Field gone (check disabled or counter no longer reported). Drop the
        // baseline so a later re-appearance re-seeds from its first value rather
        // than diffing against a stale pre-gap baseline and firing a false delta,
        // and remove the gauge child so Prometheus stops exporting the last value
        // as if it were current.
        state.previousCrcMismatch = null;
        this.clusterStatsMessagesCrcMismatch.remove(connLabel);
      }
      if (crcRaw) {
        const crcMismatch = parseInt(crcRaw) || 0;
        this.clusterStatsMessagesCrcMismatch.labels(connLabel).set(crcMismatch);

        // Any increase means the bus rejected a corrupted gossip/message (bit
        // flip, bad NIC/switch). A single bogus configEpoch can permanently
        // scramble slot ownership (valkey#4201/#4092), so we surface any nonzero
        // delta rather than a threshold. The first observation seeds the baseline
        // so a pre-existing counter value does not fire on startup.
        // Advance the baseline before any await so an overlapping poll cannot read
        // the old value and re-dispatch the same delta.
        const previousCrcMismatch = state.previousCrcMismatch;
        state.previousCrcMismatch = crcMismatch;

        if (previousCrcMismatch !== null && crcMismatch > previousCrcMismatch) {
          const crcMismatchDelta = crcMismatch - previousCrcMismatch;
          const knownNodes = parseInt(clusterInfo.cluster_known_nodes) || 0;

          // OTLP mirror is decoupled from the Pro webhook gate (parity with
          // cluster.failover), so an OTLP-only deployment still sees corruption.
          try {
            this.otelEvents?.dispatch(
              WebhookEventType.CLUSTER_BUS_CORRUPTION,
              { crcMismatchTotal: crcMismatch, crcMismatchDelta, knownNodes },
              connectionId,
            );
          } catch (err) {
            this.logger.error('Failed to dispatch cluster.bus.corruption OTLP event', err);
          }

          if (this.webhookEventsProService) {
            try {
              await this.webhookEventsProService.dispatchClusterBusCorruption({
                crcMismatchTotal: crcMismatch,
                crcMismatchDelta,
                knownNodes,
                timestamp: Date.now(),
                instance: { host: config?.host || 'localhost', port: config?.port || 6379 },
                connectionId,
              });
            } catch (err) {
              this.logger.error('Failed to dispatch cluster.bus.corruption webhook', err);
            }
          }
        }
      }

      // cluster.failover: detect the edge, mirror to OTLP, and advance the
      // tracked state independent of webhook wiring, so an OTLP-only deployment
      // (no Pro webhook service) still sees failover — parity with the
      // instance.down / instance.up availability edges. Only the webhook dispatch
      // itself is gated on the Pro service being present.
      const previousClusterState = state.previousClusterState;
      const stateChanged = previousClusterState === 'ok' && clusterState === 'fail';
      const newSlotFailures = state.previousSlotsFail < slotsFail && slotsFail > 0;

      // Both edges above read CLUSTER INFO, so they only see a cluster-wide
      // outage. A clean master-replica failover leaves cluster_state:ok with no
      // failed slots and produces nothing — and that is the common case under
      // load and during rolling upgrades (valkey#4340). Diff the topology too.
      let topology: TopologySnapshot | null = null;
      let topologyDiff: TopologyDiff | null = null;
      const hasTurn =
        this.clusterIdentity?.takeTopologyRead(connectionId, TOPOLOGY_READS, Date.now()) ?? true;
      try {
        if (hasTurn || state.previousTopology === null) {
          const nodes = await client.getClusterNodes();
          if (this.isSuperseded(connectionId, epoch)) {
            return;
          }
          this.clusterIdentity?.observe(connectionId, nodes);
          topology = snapshotTopology(nodes);
          topologyDiff = diffClusterTopology(state.previousTopology, topology);
        }
      } catch (err) {
        // CLUSTER NODES can be denied or fail independently of CLUSTER INFO.
        // Losing the topology signal must not take metric scraping down with
        // it, and must not reset the baseline — keeping the last good snapshot
        // means the next successful read still sees the change.
        this.logger.debug(
          `CLUSTER NODES failed for ${connectionId}: ${err instanceof Error ? err.message : err}`,
        );
      }

      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }

      // One dispatch per poll no matter how many signals fired: a real outage
      // trips the CLUSTER INFO edges and churns the topology at the same time,
      // and two events for one failover would double-page.
      const reasons: string[] = [];
      if (
        (stateChanged || newSlotFailures) &&
        this.claimFailover(connectionId, outageSignature(), state.clusterRecoverySeenAt)
      ) {
        if (stateChanged) reasons.push('cluster_state');
        if (newSlotFailures) reasons.push('slot_failures');
      }
      const unreported =
        topology !== null && topologyDiff !== null
          ? unclaimedFailovers(topologyDiff, topology, (primaryId, configEpoch, promoted) =>
              this.claimFailover(
                connectionId,
                promoted
                  ? promotionSignature(primaryId, configEpoch)
                  : followerSignature(primaryId, configEpoch),
              ),
            )
          : null;
      const changedNodes = unreported?.changedNodes ?? [];
      reasons.push(...(unreported?.reasons ?? []));

      // Advance the baseline before the dispatches, the way the CRC edge does:
      // a pass abandoned at its bound mid-dispatch has already emitted the
      // event, and leaving the edge uncommitted would page again next poll.
      if (previousClusterState === 'fail' && clusterState === 'ok') {
        this.claimFailover(connectionId, recoverySightingSignature(), state.clusterFailureSeenAt);
        state.clusterRecoverySeenAt = Date.now();
      }
      if (stateChanged) {
        state.clusterFailureSeenAt = Date.now();
      }
      state.previousClusterState = clusterState;
      state.previousSlotsFail = slotsFail;
      if (topology !== null) {
        state.previousTopology = topology;
      }
      const demotionCheckedAt = Date.now();
      if (topologyDiff !== null) {
        recordDemotions(state.demotionWatch, topologyDiff, demotionCheckedAt);
      }
      pruneDemotionWatch(state.demotionWatch, topology, demotionCheckedAt);

      if (reasons.length > 0) {
        const filedUnder = this.clusterIdentity?.eventConnectionOf(connectionId) ?? connectionId;
        const filedConfig =
          filedUnder === connectionId ? config : this.connectionRegistry.getConfig(filedUnder);
        const instance = {
          host: filedConfig?.host || 'localhost',
          port: filedConfig?.port || 6379,
        };
        // OTLP mirror is decoupled from the Pro webhook gate (the dispatcher
        // no-ops unless OTEL_* is set).
        try {
          // Serialized, not passed raw: buildEventAttributes keeps scalars only,
          // so an array lands as nothing at all and the event arrives saying
          // `ok` with no reason — the exact gap `reasons` exists to close.
          this.otelEvents?.dispatch(
            WebhookEventType.CLUSTER_FAILOVER,
            {
              clusterState,
              slotsFailed: slotsFail,
              knownNodes: parseInt(clusterInfo.cluster_known_nodes) || 0,
              reasons: reasons.join(','),
              ...(changedNodes.length > 0 ? { changedNodes: JSON.stringify(changedNodes) } : {}),
            },
            filedUnder,
          );
        } catch (err) {
          this.logger.error('Failed to dispatch cluster.failover OTLP event', err);
        }

        if (this.webhookEventsProService) {
          try {
            await this.webhookEventsProService.dispatchClusterFailover({
              clusterState,
              previousState: previousClusterState ?? undefined,
              reasons,
              changedNodes,
              slotsAssigned: parseInt(clusterInfo.cluster_slots_assigned) || 0,
              slotsFailed: slotsFail,
              knownNodes: parseInt(clusterInfo.cluster_known_nodes) || 0,
              timestamp: Date.now(),
              instance,
              connectionId: filedUnder,
              alsoScopedTo: this.clusterIdentity?.otherClusterConnections(connectionId),
            });
          } catch (err) {
            this.logger.error('Failed to dispatch cluster.failover webhook', err);
          }
        }
      }

      // cluster.demoted.writes: the failover above is over, but the node it
      // demoted may not know yet. While it still answers `role:master` it keeps
      // accepting writes for slots it no longer owns, and those writes are
      // discarded the moment the client's slot cache refreshes — silently.
      await this.detectDemotedMasterWrites(connectionId, state, config, epoch);

      await this.updateSlotStatsMetrics(client, connectionId, connLabel, state, epoch);
    } catch (error) {
      const disabled = this.runtimeCapabilityTracker.recordFailure(
        connectionId,
        'canClusterInfo',
        error instanceof Error ? error : String(error),
      );
      if (!this.isSuperseded(connectionId, epoch)) {
        if (disabled) this.clearSlotSeries(connectionId, connLabel, state);
        else this.exportShardLoad(connectionId, connLabel, state, Date.now());
      }
      this.logger.error(`Failed to update cluster metrics for ${connLabel}`, error);
    }
  }

  private async updateSlotStatsMetrics(
    client: DatabasePort,
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
    epoch: number,
  ): Promise<void> {
    await this.readSlotStats(client, connectionId, connLabel, state, epoch);
    if (!this.isSuperseded(connectionId, epoch)) {
      this.exportShardLoad(connectionId, connLabel, state, Date.now());
    }
  }

  get shardLoadStalenessMs(): number {
    return this.stalenessMs;
  }

  collectsClusterSlotStats(connectionId: string, client: DatabasePort): boolean {
    return (
      this.slotStatsTopN > 0 &&
      client.getCapabilities().hasClusterSlotStats &&
      this.runtimeCapabilityTracker.isAvailable(connectionId, 'canClusterSlotStats')
    );
  }

  private async readSlotStats(
    client: DatabasePort,
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
    epoch: number,
  ): Promise<void> {
    if (this.isSuperseded(connectionId, epoch)) {
      return;
    }
    if (this.slotStatsTopN === 0) {
      return;
    }
    if (!this.collectsClusterSlotStats(connectionId, client)) {
      this.clearSlotSeries(connectionId, connLabel, state);
      return;
    }
    // Its seed exports the whole cluster, this node's slots included; a second
    // copy here would count them twice in any sum across connections. Skip
    // while that seed's fan-out runs or it holds series fresher than the
    // staleness bound. A seed without slot stats holds none, nor does one that
    // is down or keeps running out of pass time once its series are older than
    // that; clearing here then would drop the slots from Prometheus entirely.
    if (
      client.getCapabilities().clusterEnabled &&
      this.clusterMetricsService?.coveredBySeed(connectionId) &&
      this.seedHoldsSlotStats(connectionId)
    ) {
      this.clearSlotSeries(connectionId, connLabel, state);
      return;
    }

    try {
      let result: ClusterSlotStatsResult;
      const clusterWide =
        client.getCapabilities().clusterEnabled && this.clusterMetricsService
          ? await this.clusterMetricsService.usesClusterWideSlotStats(connectionId)
          : false;
      if (clusterWide && this.clusterMetricsService) {
        // The fan-out must finish inside this pass, or a later pass retires the
        // epoch and every primary's answer is thrown away.
        const now = Date.now();
        const remainingMs = (this.passDeadlines.get(connectionId) ?? Infinity) - now;
        // Too little left for a node round trip: keep last pass's series rather
        // than expire every primary on a deadline it never had a chance to meet,
        // until they are older than the staleness bound.
        if (remainingMs < Math.min(SLOT_STATS_MIN_BUDGET_MS, Math.floor(this.pollIntervalMs / 2))) {
          this.dropExpiredSlotSeries(connLabel, state, now);
          return;
        }
        this.slotStatsFanOuts.add(connectionId);
        try {
          result = await this.clusterMetricsService.getClusterSlotStatsResult(
            SLOT_STATS_RANKING,
            this.slotStatsTopN,
            connectionId,
            Math.min(NODE_COMMAND_TIMEOUT_MS, remainingMs),
            Math.min(NODE_COMMAND_TIMEOUT_MS, this.pollIntervalMs),
          );
        } finally {
          this.slotStatsFanOuts.delete(connectionId);
        }
      } else {
        if (clusterWide === false) this.shardLoadService?.forget(connectionId);
        result = {
          stats: await this.readOwnTopSlots(client),
          failedNodes: [],
          failedSlotRanges: [],
        };
      }
      const { stats: slotStats, failedSlotRanges } = result;
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }

      const newSlotLabels = new Set<string>();
      const now = Date.now();
      if (result.nodeStats !== undefined && result.failedNodes.length === 0) {
        this.shardLoadService?.record(connectionId, result.nodeStats, now);
      }
      for (const [slot, stats] of Object.entries(slotStats)) {
        newSlotLabels.add(slot);
        state.clusterSlotSeenAt.set(slot, now);
        this.clusterSlotKeys.labels(connLabel, slot).set(stats.key_count || 0);
        this.setSlotCounter(this.clusterSlotCpuUsecTotal, connLabel, slot, stats.cpu_usec);
        this.setSlotCounter(this.clusterSlotNetworkBytesInTotal, connLabel, slot, stats.network_bytes_in);
        this.setSlotCounter(this.clusterSlotNetworkBytesOutTotal, connLabel, slot, stats.network_bytes_out);
      }

      // A primary that did not answer is missing from this result; keep the
      // series its slots exported last time instead of dropping them, until
      // they are older than the staleness bound.
      for (const staleSlot of state.currentClusterSlotLabels) {
        if (newSlotLabels.has(staleSlot)) continue;
        const seenAt = state.clusterSlotSeenAt.get(staleSlot) ?? 0;
        if (inSlotRanges(Number(staleSlot), failedSlotRanges) && now - seenAt <= this.stalenessMs) {
          newSlotLabels.add(staleSlot);
        } else {
          this.removeSlotSeries(connLabel, staleSlot);
          state.clusterSlotSeenAt.delete(staleSlot);
        }
      }

      state.currentClusterSlotLabels = newSlotLabels;
    } catch (slotStatsError) {
      const disabled = this.runtimeCapabilityTracker.recordFailure(
        connectionId,
        'canClusterSlotStats',
        slotStatsError instanceof Error ? slotStatsError : String(slotStatsError),
      );
      if (!this.isSuperseded(connectionId, epoch)) {
        // A fan-out that keeps throwing (discovery timing out) never reaches
        // the success path, so the series it last wrote would stay at their
        // old values. Age them out the same way a pass that never starts does,
        // or once they pass the staleness bound the members export too and
        // every sum counts the slots twice.
        if (disabled) this.clearSlotSeries(connectionId, connLabel, state);
        else this.dropExpiredSlotSeries(connLabel, state, Date.now());
      }
      this.logger.error(`Failed to update cluster slot stats for ${connLabel}`, slotStatsError);
    }
  }

  /**
   * This node's own top slots by key count plus, when it tracks usage, by CPU.
   * ORDERBY cpu-usec is an error without cluster-slot-stats-enabled, so only
   * ask once the key-count read carried the counters.
   */
  private async readOwnTopSlots(client: DatabasePort): Promise<SlotStats> {
    const byKeys = await client.getClusterSlotStats('key-count', this.slotStatsTopN);
    const tracksUsage = Object.values(byKeys).some((row) => row.cpu_usec !== undefined);
    return tracksUsage
      ? { ...byKeys, ...(await client.getClusterSlotStats('cpu-usec', this.slotStatsTopN)) }
      : byKeys;
  }

  private setSlotCounter(gauge: Gauge, connLabel: string, slot: string, value: number | undefined): void {
    if (value === undefined) {
      gauge.remove(connLabel, slot);
    } else {
      gauge.labels(connLabel, slot).set(value);
    }
  }

  /** Remove slot series last seen longer ago than the staleness bound. */
  private dropExpiredSlotSeries(connLabel: string, state: ConnectionMetricState, now: number): void {
    for (const slot of [...state.currentClusterSlotLabels]) {
      if (now - (state.clusterSlotSeenAt.get(slot) ?? 0) <= this.stalenessMs) continue;
      this.removeSlotSeries(connLabel, slot);
      state.clusterSlotSeenAt.delete(slot);
      state.currentClusterSlotLabels.delete(slot);
    }
  }

  /**
   * The member's seed is reading the cluster's slot stats now, or holds slot
   * series read within the staleness bound.
   */
  private seedHoldsSlotStats(connectionId: string): boolean {
    const membership = this.connectionRegistry.getConfig(connectionId)?.membership;
    if (membership?.seedId === undefined || membership.retiredAt !== undefined) return false;
    if (this.slotStatsFanOuts.has(membership.seedId)) return true;
    const now = Date.now();
    const seenAt = this.perConnectionState.get(membership.seedId)?.clusterSlotSeenAt.values() ?? [];
    for (const at of seenAt) {
      if (now - at <= this.stalenessMs) return true;
    }
    return false;
  }

  private clearSlotSeries(connectionId: string, connLabel: string, state: ConnectionMetricState): void {
    for (const slot of state.currentClusterSlotLabels) {
      this.removeSlotSeries(connLabel, slot);
    }
    state.currentClusterSlotLabels = new Set();
    state.clusterSlotSeenAt.clear();
    this.shardLoadService?.forget(connectionId);
    this.exportShardLoad(connectionId, connLabel, state, Date.now());
  }

  private exportShardLoad(
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
    now: number,
  ): void {
    const sample = this.shardLoadService?.getLatest(connectionId) ?? null;
    const shards = sample !== null && now - sample.timestamp <= this.stalenessMs ? sample.shards : [];
    const labels = new Map<string, string>();
    for (const shard of shards) {
      const series = [connLabel, shard.address, shard.nodeId] as const;
      labels.set(shard.nodeId, shard.address);
      this.clusterShardCpuUsecPerSecond.labels(...series).set(shard.cpuUsecPerSecond);
      this.clusterShardNetworkBytesInPerSecond.labels(...series).set(shard.networkBytesInPerSecond);
      this.clusterShardNetworkBytesOutPerSecond.labels(...series).set(shard.networkBytesOutPerSecond);
      if (shard.cpuShare !== null) this.clusterShardCpuShare.labels(...series).set(shard.cpuShare);
      if (shard.networkShare !== null) {
        this.clusterShardNetworkShare.labels(...series).set(shard.networkShare);
      }
      this.clusterShardSlots.labels(...series).set(shard.slotCount);
    }
    for (const [nodeId, address] of state.currentShardLabels) {
      if (labels.get(nodeId) === address) continue;
      this.clusterShardCpuUsecPerSecond.remove(connLabel, address, nodeId);
      this.clusterShardNetworkBytesInPerSecond.remove(connLabel, address, nodeId);
      this.clusterShardNetworkBytesOutPerSecond.remove(connLabel, address, nodeId);
      this.clusterShardCpuShare.remove(connLabel, address, nodeId);
      this.clusterShardNetworkShare.remove(connLabel, address, nodeId);
      this.clusterShardSlots.remove(connLabel, address, nodeId);
    }
    state.currentShardLabels = labels;
  }

  private removeSlotSeries(connLabel: string, slot: string): void {
    this.clusterSlotKeys.remove(connLabel, slot);
    this.clusterSlotCpuUsecTotal.remove(connLabel, slot);
    this.clusterSlotNetworkBytesInTotal.remove(connLabel, slot);
    this.clusterSlotNetworkBytesOutTotal.remove(connLabel, slot);
  }

  private async updateAclMetrics(
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
    epoch: number = this.currentStorageEpoch(connectionId),
  ): Promise<void> {
    try {
      // Computed by the AuditService poller; the scrape never aggregates the
      // ACL table. Nothing cached yet: leave the series and label state alone.
      const stats = this.auditStatsCache?.get(connectionId) ?? null;
      if (stats === null || this.isStorageSuperseded(connectionId, epoch)) {
        return;
      }

      this.aclDeniedTotal.labels(connLabel).set(stats.totalEntries);

      const newReasonLabels = new Set<string>();
      const newUserLabels = new Set<string>();

      for (const [reason, count] of Object.entries(stats.entriesByReason)) {
        newReasonLabels.add(reason);
        this.aclDeniedByReason.labels(connLabel, reason).set(count);
      }
      for (const [user, count] of Object.entries(stats.entriesByUser)) {
        newUserLabels.add(user);
        this.aclDeniedByUser.labels(connLabel, user).set(count);
      }

      // Clean up stale labels for this connection
      for (const staleReason of state.currentAclReasonLabels) {
        if (!newReasonLabels.has(staleReason)) {
          this.aclDeniedByReason.labels(connLabel, staleReason).set(0);
        }
      }
      for (const staleUser of state.currentAclUserLabels) {
        if (!newUserLabels.has(staleUser)) {
          this.aclDeniedByUser.labels(connLabel, staleUser).set(0);
        }
      }

      state.currentAclReasonLabels = newReasonLabels;
      state.currentAclUserLabels = newUserLabels;
    } catch (error) {
      this.logger.error(`Failed to update ACL audit metrics for ${connLabel}`, error);
    }
  }

  private async updateClientMetrics(
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
    epoch: number = this.currentStorageEpoch(connectionId),
  ): Promise<void> {
    try {
      // The rollup aggregator's in-memory window; the scrape never aggregates
      // client_snapshots. Nothing aggregated yet: leave gauges and state alone.
      const stats = this.clientAnalyticsRollup?.getLatestStats(connectionId) ?? null;
      if (stats === null || this.isStorageSuperseded(connectionId, epoch)) {
        return;
      }

      this.clientConnectionsCurrent.labels(connLabel).set(stats.currentConnections);
      this.clientConnectionsPeak.labels(connLabel).set(stats.peakConnections);

      const newNameLabels = new Set<string>();
      const newUserLabels = new Set<string>();

      for (const [name, data] of Object.entries(stats.connectionsByName)) {
        const label = name || 'unnamed';
        newNameLabels.add(label);
        this.clientConnectionsByName.labels(connLabel, label).set(data.current);
      }
      for (const [user, data] of Object.entries(stats.connectionsByUser)) {
        newUserLabels.add(user);
        this.clientConnectionsByUser.labels(connLabel, user).set(data.current);
      }

      // Clean up stale labels for this connection
      for (const staleName of state.currentClientNameLabels) {
        if (!newNameLabels.has(staleName)) {
          this.clientConnectionsByName.labels(connLabel, staleName).set(0);
        }
      }
      for (const staleUser of state.currentClientUserLabels) {
        if (!newUserLabels.has(staleUser)) {
          this.clientConnectionsByUser.labels(connLabel, staleUser).set(0);
        }
      }

      state.currentClientNameLabels = newNameLabels;
      state.currentClientUserLabels = newUserLabels;
    } catch (error) {
      this.logger.error(`Failed to update client analytics metrics for ${connLabel}`, error);
    }
  }

  private async updateSlowlogMetrics(
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
  ): Promise<void> {
    try {
      this.exportLostLogEntries(connLabel, this.slowLogAnalytics.getLostEntries(connectionId));

      const analysis = this.slowLogAnalytics.getCachedAnalysis(connectionId);

      if (!analysis) {
        return;
      }

      const newPatternLabels = new Set<string>();

      for (const p of analysis.patterns) {
        newPatternLabels.add(p.pattern);
        this.slowlogPatternCount.labels(connLabel, p.pattern).set(p.count);
        this.slowlogPatternDuration.labels(connLabel, p.pattern).set(p.avgDuration);
        this.slowlogPatternPercentage.labels(connLabel, p.pattern).set(p.percentage);
      }

      // Clean up stale labels for this connection
      for (const stalePattern of state.currentSlowlogPatternLabels) {
        if (!newPatternLabels.has(stalePattern)) {
          this.slowlogPatternCount.labels(connLabel, stalePattern).set(0);
          this.slowlogPatternDuration.labels(connLabel, stalePattern).set(0);
          this.slowlogPatternPercentage.labels(connLabel, stalePattern).set(0);
        }
      }

      state.currentSlowlogPatternLabels = newPatternLabels;
    } catch (error) {
      this.logger.error(`Failed to update slowlog metrics for ${connLabel}`, error);
    }
  }

  private exportLostLogEntries(connLabel: string, lost: ReadonlyMap<string, number>): void {
    for (const [log, count] of lost) {
      this.logCaptureLostEntries.labels(connLabel, log).set(count);
    }
  }

  private async updateCommandlogMetrics(
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
  ): Promise<void> {
    try {
      if (!this.commandLogAnalytics.hasCommandLogSupport(connectionId)) {
        return;
      }

      this.exportLostLogEntries(connLabel, this.commandLogAnalytics.getLostEntries(connectionId));

      const newRequestPatternLabels = new Set<string>();
      const newReplyPatternLabels = new Set<string>();

      const requestAnalysis = this.commandLogAnalytics.getCachedAnalysis(
        'large-request',
        connectionId,
      );
      let requestTotal = 0;
      if (requestAnalysis) {
        for (const p of requestAnalysis.patterns) {
          newRequestPatternLabels.add(p.pattern);
          this.commandlogLargeRequestByPattern.labels(connLabel, p.pattern).set(p.count);
          requestTotal += p.count;
        }
      }
      this.commandlogLargeRequestCount.labels(connLabel).set(requestTotal);

      const replyAnalysis = this.commandLogAnalytics.getCachedAnalysis('large-reply', connectionId);
      let replyTotal = 0;
      if (replyAnalysis) {
        for (const p of replyAnalysis.patterns) {
          newReplyPatternLabels.add(p.pattern);
          this.commandlogLargeReplyByPattern.labels(connLabel, p.pattern).set(p.count);
          replyTotal += p.count;
        }
      }
      this.commandlogLargeReplyCount.labels(connLabel).set(replyTotal);

      // Clean up stale labels for this connection
      for (const stalePattern of state.currentCommandlogRequestPatternLabels) {
        if (!newRequestPatternLabels.has(stalePattern)) {
          this.commandlogLargeRequestByPattern.labels(connLabel, stalePattern).set(0);
        }
      }
      for (const stalePattern of state.currentCommandlogReplyPatternLabels) {
        if (!newReplyPatternLabels.has(stalePattern)) {
          this.commandlogLargeReplyByPattern.labels(connLabel, stalePattern).set(0);
        }
      }

      state.currentCommandlogRequestPatternLabels = newRequestPatternLabels;
      state.currentCommandlogReplyPatternLabels = newReplyPatternLabels;
    } catch (error) {
      this.logger.error(`Failed to update commandlog metrics for ${connLabel}`, error);
    }
  }

  /**
   * Key-size gauges from the latest persisted key analytics run (Pro feature,
   * default every 5m). Between runs the last run's values are served; a
   * connection with no fresh run within the staleness bound — feature
   * disabled, managed service, non-owning topology member, collector stopped —
   * has its series removed rather than zero-filled.
   */
  private async updateKeyAnalyticsMetrics(
    connectionId: string,
    connLabel: string,
    state: ConnectionMetricState,
    epoch: number,
  ): Promise<void> {
    if (this.keyPatternsTopN === 0 && this.keyDetailsTopN === 0) {
      return;
    }
    const now = Date.now();
    if (now - state.lastKeyAnalyticsRefreshAt < PrometheusService.KEY_SIZE_METRICS_REFRESH_MS) {
      return;
    }

    // Per-family staleness is enforced here, in the synchronous prefix before
    // any await, so it is epoch-safe: a stale pass's late rejection can no
    // longer race this removal (that was the old unguarded catch-path bug).
    // Each family is bounded independently — a persistent getHotKeys-only
    // failure must not wipe freshly-written healthy pattern series, and vice
    // versa. Only remove a family that actually has tracked series.
    if (
      this.keyPatternsTopN > 0 &&
      state.currentKeyPatternLabels.size > 0 &&
      now - state.lastPatternsSuccessAt > this.keyAnalyticsStalenessMs
    ) {
      this.removeAllKeyPatternSeries(connLabel, state);
    }
    if (
      this.keyDetailsTopN > 0 &&
      state.currentKeyDetailLabels.size > 0 &&
      now - state.lastKeyDetailsSuccessAt > this.keyAnalyticsStalenessMs
    ) {
      this.removeAllKeyDetailSeries(connLabel, state);
    }

    const config = this.connectionRegistry.getConfig(connectionId);
    if (!config || !hasOwnKeyAnalytics(config.membership)) {
      this.removeKeyAnalyticsSeries(connLabel, state);
      state.lastExportedRunTimestamp = null;
      state.lastExportedKeyDetailsCapturedAt = null;
      // An ownership flip (e.g. a sentinel primary moving to another node)
      // must not leave a stale error message behind: it would suppress the
      // next distinct-failure log from the new owner's first real failure.
      state.lastKeyAnalyticsErrorMessage = null;
      state.lastKeyAnalyticsRefreshAt = now;
      return;
    }
    const startTime = now - this.keyAnalyticsStalenessMs;
    const patternsEnabled = this.keyPatternsTopN > 0;
    const detailsEnabled = this.keyDetailsTopN > 0;
    let latestTimestamp: number | undefined;
    let patternsExported = false;
    let keyDetailsExported = false;

    try {
      if (patternsEnabled) {
        // Two-step read: resolve the latest run's timestamp first (rows come
        // newest-first), then fetch only that run's rows. A single windowed
        // fetch would pull every run in the staleness window — thousands of
        // wide rows per refresh on pattern-heavy keyspaces — and discard all
        // but the newest batch.
        const newest = await this.storage.getKeyPatternSnapshots({
          connectionId,
          startTime,
          limit: 1,
        });
        if (this.isStorageSuperseded(connectionId, epoch)) {
          // Superseded: nothing written. Leave the refresh throttle unstamped
          // so the superseding pass (or next tick) refreshes immediately.
          return;
        }
        latestTimestamp = newest[0]?.timestamp;

        // Probe-skip: the latest run is the one already exported in full and
        // both enabled families are still within the staleness bound, so the
        // persisted run is byte-for-byte what the gauges already hold. Skip the
        // batch re-fetch, getHotKeys, and gauge rewrites — only re-stamp
        // freshness so the staleness prefix does not later expire current data.
        const patternsFresh =
          now - state.lastPatternsSuccessAt <= this.keyAnalyticsStalenessMs;
        const detailsFresh =
          !detailsEnabled || now - state.lastKeyDetailsSuccessAt <= this.keyAnalyticsStalenessMs;
        if (
          latestTimestamp !== undefined &&
          latestTimestamp === state.lastExportedRunTimestamp &&
          patternsFresh &&
          detailsFresh
        ) {
          // The pattern run is unchanged, but hot keys are persisted in a
          // separate write with their own captured_at that can lag the pattern
          // write within one run. Confirm the latest hot-key capture is also the
          // one already exported before skipping — otherwise a refresh that
          // landed in that inter-write gap (exporting the previous run's hot
          // keys while stamping this run's pattern timestamp) would freeze the
          // per-key gauges until the next analytics cycle. A single-row probe,
          // matching the pattern probe's cost, only runs once the cheap pattern
          // checks already indicate a skip.
          let keyDetailsCurrent = true;
          if (detailsEnabled) {
            const newestKeyDetail = await this.storage.getHotKeys({
              connectionId,
              latest: true,
              startTime,
              signalTypes: ['cardinality'],
              limit: 1,
            });
            if (this.isStorageSuperseded(connectionId, epoch)) {
              return;
            }
            keyDetailsCurrent =
              (newestKeyDetail[0]?.capturedAt ?? null) === state.lastExportedKeyDetailsCapturedAt;
          }
          if (keyDetailsCurrent) {
            state.lastPatternsSuccessAt = now;
            if (detailsEnabled) {
              state.lastKeyDetailsSuccessAt = now;
            }
            state.lastKeyAnalyticsErrorMessage = null;
            state.lastKeyAnalyticsRefreshAt = now;
            return;
          }
        }

        const snapshots =
          latestTimestamp === undefined
            ? []
            : await this.storage.getKeyPatternSnapshots({
                connectionId,
                startTime: latestTimestamp,
                endTime: latestTimestamp,
                limit: KEY_ANALYTICS_FETCH_CAP,
              });
        if (this.isStorageSuperseded(connectionId, epoch)) {
          return;
        }
        // Decorate-sort-undecorate: coerce totalMemoryBytes once per row rather
        // than on every comparison (the Postgres adapter surfaces BIGINT as a
        // string, so a bare subtraction would compare lexically).
        const top = snapshots
          .map((snapshot) => ({
            snapshot,
            memory: PrometheusService.toFiniteNumber(snapshot.totalMemoryBytes) ?? 0,
          }))
          .sort((a, b) => b.memory - a.memory)
          .slice(0, this.keyPatternsTopN)
          .map((decorated) => decorated.snapshot);
        const newPatternLabels = new Set<string>();
        for (const snapshot of top) {
          const db = String(snapshot.db ?? 0);
          // Label identity is (pattern, db): the same pattern in two logical
          // databases is two distinct series and must not collide.
          newPatternLabels.add(JSON.stringify([snapshot.pattern, db]));
          // Coerced like the per-key fields below: Gauge.set() throws on
          // non-numbers, and one bad row mid-loop would otherwise leave the
          // already-written series untracked (the Set is assigned after the
          // loop) and unremovable.
          this.keyPatternMemoryBytes
            .labels(connLabel, snapshot.pattern, db)
            .set(PrometheusService.toFiniteNumber(snapshot.totalMemoryBytes) ?? 0);
          this.keyPatternAvgMemoryBytes
            .labels(connLabel, snapshot.pattern, db)
            .set(PrometheusService.toFiniteNumber(snapshot.avgMemoryBytes) ?? 0);
          this.keyPatternMaxMemoryBytes
            .labels(connLabel, snapshot.pattern, db)
            .set(PrometheusService.toFiniteNumber(snapshot.maxMemoryBytes) ?? 0);
          this.keyPatternKeys
            .labels(connLabel, snapshot.pattern, db)
            .set(PrometheusService.toFiniteNumber(snapshot.keyCount) ?? 0);
        }
        this.sweepRemovedLabels(state.currentKeyPatternLabels, newPatternLabels, (label) =>
          this.removeKeyPatternSeries(connLabel, label),
        );
        state.currentKeyPatternLabels = newPatternLabels;
        // Gauges now reflect the latest run (or its absence — an empty run is
        // still current data), so the pattern family is fresh.
        state.lastPatternsSuccessAt = now;
        patternsExported = true;
      }

      if (detailsEnabled) {
        // 'cardinality' entries are the collector's persisted largest-key set;
        // re-rank by memory the way the largest-keys surface does. latest:true
        // pins a single capture, but the collector persists up to
        // KEY_DETAILS_TOP_N cardinality rows PER logical database, so a capture
        // on a multi-db instance holds KEY_DETAILS_TOP_N x databases rows. Fetch
        // the whole capture (bounded by the fetch cap) so the memory re-rank
        // below sees every database's largest keys before slicing to the
        // exported top-N; a KEY_DETAILS_TOP_N limit here would truncate by the
        // interleaved per-db rank and drop a database's genuinely largest keys.
        const entries = await this.storage.getHotKeys({
          connectionId,
          latest: true,
          startTime,
          signalTypes: ['cardinality'],
          limit: KEY_ANALYTICS_FETCH_CAP,
        });
        if (this.isStorageSuperseded(connectionId, epoch)) {
          return;
        }
        // The Postgres adapter surfaces BIGINT columns as strings, so coerce
        // rather than type-check the numeric fields.
        const top = [...entries]
          .sort(
            (a, b) =>
              (PrometheusService.toFiniteNumber(b.memoryBytes) ?? 0) -
              (PrometheusService.toFiniteNumber(a.memoryBytes) ?? 0),
          )
          .slice(0, this.keyDetailsTopN);
        const newKeyLabels = new Set<string>();
        for (const entry of top) {
          const keyType = entry.keyType ?? 'unknown';
          const db = String(entry.db ?? 0);
          // Label identity is (key, type, db): the same key name in two logical
          // databases is two distinct keys and must not collide.
          newKeyLabels.add(JSON.stringify([entry.keyName, keyType, db]));
          const memoryBytes = PrometheusService.toFiniteNumber(entry.memoryBytes);
          if (memoryBytes !== null) {
            this.keyMemoryBytes.labels(connLabel, entry.keyName, keyType, db).set(memoryBytes);
          } else {
            this.keyMemoryBytes.remove(connLabel, entry.keyName, keyType, db);
          }
          const cardinality = PrometheusService.toFiniteNumber(entry.cardinality);
          if (cardinality !== null) {
            this.keyCardinality.labels(connLabel, entry.keyName, keyType, db).set(cardinality);
          } else {
            this.keyCardinality.remove(connLabel, entry.keyName, keyType, db);
          }
        }
        this.sweepRemovedLabels(state.currentKeyDetailLabels, newKeyLabels, (label) =>
          this.removeKeyDetailSeries(connLabel, label),
        );
        state.currentKeyDetailLabels = newKeyLabels;
        // Per-key gauges now reflect the latest capture (even if empty). Record
        // that capture's captured_at so the probe-skip can tell a later refresh
        // apart from the one that would surface a newer capture of the same run.
        // All rows of a latest:true read share one captured_at; an empty capture
        // yields null, which the probe compares symmetrically.
        state.lastExportedKeyDetailsCapturedAt = entries[0]?.capturedAt ?? null;
        state.lastKeyDetailsSuccessAt = now;
        keyDetailsExported = true;
      }

      // Only arm the probe-skip when every enabled family exported this pass
      // against a known run; a partial pass must re-fetch next time.
      if (
        latestTimestamp !== undefined &&
        (!patternsEnabled || patternsExported) &&
        (!detailsEnabled || keyDetailsExported)
      ) {
        state.lastExportedRunTimestamp = latestTimestamp;
      }
      state.lastKeyAnalyticsErrorMessage = null;
      // Stamp on a successful completion so the next refresh waits the 30s
      // cadence. (Superseded returns above leave this unstamped on purpose.)
      state.lastKeyAnalyticsRefreshAt = now;
    } catch (error) {
      // A storage adapter without key-analytics support fails identically on
      // every refresh; log each distinct failure once, not every 30 seconds.
      const message = error instanceof Error ? error.message : String(error);
      if (state.lastKeyAnalyticsErrorMessage !== message) {
        state.lastKeyAnalyticsErrorMessage = message;
        this.logger.error(`Failed to update key analytics metrics for ${connLabel}`, error);
      }
      // Stamp on a handled failure too, so a persistently dead storage backend
      // keeps the 30s backoff instead of hammering every tick. The staleness
      // prefix above (not this catch) is what eventually removes the frozen
      // series, epoch-safe and per family.
      state.lastKeyAnalyticsRefreshAt = now;
    }
  }

  /**
   * Whole-keyspace size distribution from INFO keysizes (server-maintained,
   * Redis 8.0+; no Valkey version emits it). Per node: cluster members are polled as their
   * own connections, so no fan-out or merge happens here.
   */
  private async updateKeySizeDistributionMetrics(
    client: DatabasePort,
    connLabel: string,
    connectionId: string,
    state: ConnectionMetricState,
    epoch: number,
  ): Promise<void> {
    if (this.exportProfile === 'vitals') {
      return;
    }
    const now = Date.now();
    if (
      now - state.lastKeysizesRefreshAt < PrometheusService.KEY_SIZE_METRICS_REFRESH_MS ||
      now < state.keysizesUnavailableUntil
    ) {
      return;
    }

    // A blocked-command error on a prior pass disabled the capability (managed
    // servers that reject INFO keysizes with NOPERM et al.); stop probing and
    // drop any series, mirroring how clearSlotSeries handles a disabled
    // slot-stats capability.
    if (!this.runtimeCapabilityTracker.isAvailable(connectionId, 'canKeysizes')) {
      this.removeKeysizeBucketSeries(connLabel, state);
      state.lastKeysizesRefreshAt = now;
      return;
    }

    // Sync-prefix staleness bound (before any await, so epoch-safe). This read
    // has no query window of its own, so this is the only cap on how long a
    // frozen histogram survives persistent transient transport failures.
    if (
      state.currentKeysizeBucketLabels.size > 0 &&
      now - state.lastKeysizesSuccessAt > PrometheusService.KEYSIZES_STALENESS_MS
    ) {
      this.removeKeysizeBucketSeries(connLabel, state);
    }

    let raw: string;
    try {
      raw = (await client.call('INFO', ['keysizes'])) as string;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      // Classify via the capability tracker, not a local regex: a blocked
      // command (NOPERM, unknown subcommand, "command is not available") trips
      // recordFailure and disables the capability for good; everything else
      // (timeout, disconnect, LOADING, "max number of clients reached") is
      // transient and must not blank the histogram or arm a backoff.
      const disabled = this.runtimeCapabilityTracker.recordFailure(connectionId, 'canKeysizes', err);
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }
      if (disabled) {
        this.removeKeysizeBucketSeries(connLabel, state);
      } else if (state.lastKeysizesErrorMessage !== err.message) {
        // Dedup transient-failure logging the way the analytics updater does;
        // keep the current series (the sync-prefix bound caps the freeze).
        state.lastKeysizesErrorMessage = err.message;
        this.logger.error(`Failed to update keysizes metrics for ${connLabel}`, error);
      }
      state.lastKeysizesRefreshAt = now;
      return;
    }
    if (this.isSuperseded(connectionId, epoch)) {
      return;
    }
    const distribution = parseKeySizeDistribution(raw ?? '');
    if (!distribution.available) {
      // available:false means a genuinely unsupported server: an empty-string
      // reply with no section header (pre-8 Redis, every Valkey, section
      // disabled). Arm the long backoff and drop the series. A header-only
      // reply from an empty keyspace is available:true and takes the normal
      // path below, so data appearing after a FLUSHALL shows up within one
      // refresh rather than after a 10-minute backoff.
      state.keysizesUnavailableUntil = now + PrometheusService.KEYSIZES_UNAVAILABLE_RECHECK_MS;
      this.removeKeysizeBucketSeries(connLabel, state);
      state.lastKeysizesErrorMessage = null;
      state.lastKeysizesRefreshAt = now;
      return;
    }

    const newBucketLabels = new Set<string>();
    for (const [dbKey, types] of Object.entries(distribution.databases)) {
      // INFO keysizes names databases "db0", "db1", ...; emit the bare index
      // ("0", "1") so the `db` label matches the per-pattern and per-key
      // families (and the OTLP mirror), letting a PromQL join on `db` across
      // them actually match.
      const db = dbKey.replace(/^db/, '');
      for (const [type, typeDistribution] of Object.entries(types)) {
        // Emit the singular TYPE-style name so `type` joins with the per-key
        // families (INFO keysizes reports it in the plural); the per-pattern
        // families carry a `pattern` label (plus `db`), the per-key families a
        // (`key`, `type`, `db`) tuple.
        const labelType = canonicalKeySizeType(type);
        for (const { bucket, count } of typeDistribution.buckets) {
          newBucketLabels.add(JSON.stringify([db, labelType, typeDistribution.metric, bucket]));
          this.keysizeBucketKeys
            .labels(connLabel, db, labelType, typeDistribution.metric, bucket)
            .set(count);
        }
      }
    }
    this.sweepRemovedLabels(state.currentKeysizeBucketLabels, newBucketLabels, (label) =>
      this.removeKeysizeBucketSeriesLabel(connLabel, label),
    );
    state.currentKeysizeBucketLabels = newBucketLabels;
    // available:true — buckets written, or an empty keyspace (header only, zero
    // buckets) whose series were removed by the stale sweep above. Either way
    // the exported data is current: stamp freshness and clear the dedup latch.
    state.lastKeysizesSuccessAt = now;
    state.lastKeysizesErrorMessage = null;
    state.lastKeysizesRefreshAt = now;
  }

  private static toFiniteNumber(value: unknown): number | null {
    if (value === null || value === undefined) {
      return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Remove every label tuple present in `previous` but absent from `next`
  // (the set-difference sweep every per-connection metric family runs after
  // writing its current series). `remove` decodes the JSON label tuple for its
  // own family.
  private sweepRemovedLabels(
    previous: ReadonlySet<string>,
    next: ReadonlySet<string>,
    remove: (label: string) => void,
  ): void {
    for (const label of previous) {
      if (!next.has(label)) {
        remove(label);
      }
    }
  }

  private removeKeyAnalyticsSeries(connLabel: string, state: ConnectionMetricState): void {
    this.removeAllKeyPatternSeries(connLabel, state);
    this.removeAllKeyDetailSeries(connLabel, state);
  }

  private removeAllKeyPatternSeries(connLabel: string, state: ConnectionMetricState): void {
    for (const label of state.currentKeyPatternLabels) {
      this.removeKeyPatternSeries(connLabel, label);
    }
    state.currentKeyPatternLabels = new Set();
  }

  private removeAllKeyDetailSeries(connLabel: string, state: ConnectionMetricState): void {
    for (const label of state.currentKeyDetailLabels) {
      this.removeKeyDetailSeries(connLabel, label);
    }
    state.currentKeyDetailLabels = new Set();
  }

  private removeKeyPatternSeries(connLabel: string, label: string): void {
    const [pattern, db] = JSON.parse(label) as [string, string];
    this.keyPatternMemoryBytes.remove(connLabel, pattern, db);
    this.keyPatternAvgMemoryBytes.remove(connLabel, pattern, db);
    this.keyPatternMaxMemoryBytes.remove(connLabel, pattern, db);
    this.keyPatternKeys.remove(connLabel, pattern, db);
  }

  private removeKeyDetailSeries(connLabel: string, label: string): void {
    const [keyName, keyType, db] = JSON.parse(label) as [string, string, string];
    this.keyMemoryBytes.remove(connLabel, keyName, keyType, db);
    this.keyCardinality.remove(connLabel, keyName, keyType, db);
  }

  private removeKeysizeBucketSeriesLabel(connLabel: string, label: string): void {
    const [db, type, metric, bucket] = JSON.parse(label) as [string, string, string, string];
    this.keysizeBucketKeys.remove(connLabel, db, type, metric, bucket);
  }

  private removeKeysizeBucketSeries(connLabel: string, state: ConnectionMetricState): void {
    for (const label of state.currentKeysizeBucketLabels) {
      this.removeKeysizeBucketSeriesLabel(connLabel, label);
    }
    state.currentKeysizeBucketLabels = new Set();
  }

  /**
   * New slow log entries in the alert window, without BetterDB's own. SLOWLOG LEN
   * cannot drive the alert: it is how full the log is, and it stays up until
   * SLOWLOG RESET. Null until the slow log has been read once; what that read
   * found is the starting point.
   */
  private countRecentSlowlogEntries(connectionId: string): number | null {
    const total = this.slowLogAnalytics.getExternalEntryCount(connectionId);
    if (total === null) return null;
    return this.recentSlowlogEntries.record(connectionId, total, Date.now());
  }

  private async updateSlowlogRawMetrics(
    connLabel: string,
    connectionId: string,
    config: { host: string; port: number } | null,
    epoch: number = this.currentEpoch(connectionId),
  ): Promise<void> {
    if (!this.runtimeCapabilityTracker.isAvailable(connectionId, 'canSlowLog')) {
      return;
    }

    try {
      const length = await this.slowLogAnalytics.getSlowLogLength(connectionId);
      if (this.isSuperseded(connectionId, epoch)) {
        return;
      }
      this.slowlogLength.labels(connLabel).set(length);

      const lastId = this.slowLogAnalytics.getLastSeenId(connectionId);
      if (lastId !== null) {
        this.slowlogLastId.labels(connLabel).set(lastId);
      }

      // Webhook dispatch for slowlog.threshold
      if (this.webhookEventsProService) {
        const recent = this.countRecentSlowlogEntries(connectionId);
        if (recent === null) return;
        this.webhookEventsProService
          .dispatchSlowlogThreshold({
            slowlogCount: recent,
            windowSeconds: SLOWLOG_ALERT_WINDOW_MS / 1000,
            threshold: 100,
            timestamp: Date.now(),
            instance: { host: config?.host || 'localhost', port: config?.port || 6379 },
            connectionId,
          })
          .catch((err) => {
            this.logger.error('Failed to dispatch slowlog.threshold webhook', err);
          });
      }
    } catch (error) {
      this.runtimeCapabilityTracker.recordFailure(
        connectionId,
        'canSlowLog',
        error instanceof Error ? error : String(error),
      );
      this.logger.error(`Failed to update slowlog raw metrics for ${connLabel}`, error);
    }
  }

  /**
   * Report nodes stuck in the window between "the cluster demoted it" and "the
   * node knows it was demoted". Only runs while the watch holds something, so
   * a cluster that has not failed over pays nothing — the per-node INFO and
   * commandstats reads are the expensive part.
   */
  private async detectDemotedMasterWrites(
    connectionId: string,
    state: ConnectionMetricState,
    config: { host: string; port: number } | null,
    epoch: number = this.currentEpoch(connectionId),
  ): Promise<void> {
    if (state.demotionWatch.size === 0) {
      return;
    }
    if (!this.clusterMetricsService) {
      return;
    }

    let observations: DemotedNodeObservation[];
    try {
      // Scoped to the watched IDs: a demoted node is one node, and reading the
      // whole cluster to observe it would cost two INFO round trips per node
      // on every poll and every /metrics scrape for the length of the window.
      const nodeStats = await this.readWithTimeout(
        this.clusterMetricsService.getClusterNodeStats(connectionId, {
          includeCommandStats: true,
          nodeIds: [...state.demotionWatch.keys()],
        }),
        Math.min(this.pollIntervalMs, DEMOTED_NODE_READ_TIMEOUT_MS),
        'demoted-node read',
      );
      observations = nodeStats.map((node) => {
        return {
          nodeId: node.nodeId,
          nodeAddress: node.nodeAddress,
          selfReportedRole: node.selfReportedRole,
          opsPerSec: node.opsPerSec,
          writeCommandCalls: node.writeCommandCalls,
        };
      });
    } catch (err) {
      // Per-node reads fail independently of the cluster-wide ones. Losing them
      // must not take the poll down, and must not advance the watch — the next
      // successful read still sees the disagreement.
      this.logger.debug(
        `Demoted-node stats failed for ${connectionId}: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }

    if (this.isSuperseded(connectionId, epoch)) {
      return;
    }

    const alerts = evaluateDemotedWrites(
      state.demotionWatch,
      observations,
      Date.now(),
      this.pollIntervalMs,
    );
    for (const alert of alerts) {
      const message = demotedWritesMessage(alert);
      if (alert.severity === 'critical') {
        this.logger.error(message);
      } else {
        this.logger.warn(message);
      }

      try {
        this.otelEvents?.dispatch(
          WebhookEventType.CLUSTER_DEMOTED_WRITES,
          {
            nodeId: alert.nodeId,
            nodeAddress: alert.nodeAddress,
            disagreementMs: alert.disagreementMs,
            demotedForMs: alert.demotedForMs,
            opsPerSec: alert.opsPerSec,
            severity: alert.severity,
            ...(alert.writeCallsDelta === undefined
              ? {}
              : { writeCallsDelta: alert.writeCallsDelta }),
          },
          connectionId,
        );
      } catch (err) {
        this.logger.error('Failed to dispatch cluster.demoted.writes OTLP event', err);
      }

      if (this.webhookEventsProService) {
        try {
          await this.webhookEventsProService.dispatchClusterDemotedWrites({
            nodeId: alert.nodeId,
            nodeAddress: alert.nodeAddress,
            disagreementMs: alert.disagreementMs,
            demotedForMs: alert.demotedForMs,
            opsPerSec: alert.opsPerSec,
            writeCallsDelta: alert.writeCallsDelta,
            severity: alert.severity,
            message,
            timestamp: Date.now(),
            instance: { host: config?.host || 'localhost', port: config?.port || 6379 },
            connectionId,
          });
        } catch (err) {
          this.logger.error('Failed to dispatch cluster.demoted.writes webhook', err);
        }
      }
    }
  }

  /**
   * Bound a read so a hung connection cannot stall the metrics pass. A timeout
   * is treated like any other failed read: the caller's own error handling
   * takes over, and the next poll tries again.
   */
  private async readWithTimeout<T>(work: Promise<T>, limitMs: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} exceeded ${limitMs}ms`));
      }, limitMs);
    });

    try {
      return await Promise.race([work, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  async getMetrics(): Promise<string> {
    await this.updateMetrics();
    await this.sweepStaleSeries();
    const metrics = await this.exportRegistry.metrics();
    return metrics
      .split('\n')
      .filter((line) => !line.match(/\s+[Nn]a[Nn]\s*$/))
      .join('\n');
  }

  getStalenessMs(): number {
    return this.stalenessMs;
  }

  getContentType(): string {
    return this.exportRegistry.contentType;
  }

  async collectMetricsAsJson(): ReturnType<Registry['getMetricsAsJSON']> {
    await this.sweepStaleSeries();
    return this.exportRegistry.getMetricsAsJSON();
  }

  private async sweepStaleSeries(): Promise<void> {
    const { stale, fresh } = this.freshness.labelsByFreshness(Date.now());
    for (const label of fresh) {
      this.pollStale.labels(label).set(0);
    }
    for (const label of stale) {
      this.pollStale.labels(label).set(1);
    }
    this.dropExpiredShardLoad(Date.now());
    await this.removeSeriesForLabels(stale, SWEEP_EXCLUSIONS);
  }

  private dropExpiredShardLoad(now: number): void {
    for (const [connectionId, state] of this.perConnectionState) {
      if (state.currentShardLabels.size === 0) continue;
      const sample = this.shardLoadService?.getLatest(connectionId) ?? null;
      if (sample !== null && now - sample.timestamp <= this.stalenessMs) continue;
      const connLabel = this.getConnectionLabel(connectionId);
      if (connLabel !== null) this.exportShardLoad(connectionId, connLabel, state, now);
    }
  }

  private async removeSeriesForLabels(
    labels: ReadonlySet<string>,
    excludedNames: ReadonlySet<string>,
  ): Promise<void> {
    if (labels.size === 0) {
      return;
    }
    const gauges = (
      this.registry
        .getMetricsAsArray()
        .filter((metric) => metric instanceof Gauge) as unknown as Gauge[]
    ).filter((gauge) =>
      (gauge as unknown as { labelNames: string[] }).labelNames.includes('connection'),
    );
    const snapshots = (await Promise.all(
      gauges.map((gauge) => gauge.get()),
    )) as unknown as SeriesSnapshot[];
    // Reading the snapshots yields. A connection re-added under the same
    // host:port label in that window owns these series now, so drop it from
    // the removal set rather than deleting the new connection's children.
    const { fresh } = this.freshness.labelsByFreshness(Date.now());
    const removable = new Set([...labels].filter((label) => !fresh.has(label)));
    if (removable.size === 0) {
      return;
    }
    for (const ref of selectSeriesToRemove(snapshots, removable, excludedNames)) {
      const gauge = this.registry.getSingleMetric(ref.name) as Gauge | undefined;
      gauge?.remove(ref.labels as LabelValues<string>);
    }
  }

  incrementPollCounter(connectionId?: string): void {
    const connLabel = connectionId ? this.getConnectionLabel(connectionId) : 'system';
    if (connLabel === null) {
      return;
    }
    this.pollsTotal.labels(connLabel).inc();
  }

  incrementDetectorConfigUpdates(): void {
    this.detectorConfigUpdatesTotal.inc();
  }

  updateVectorIndexMetrics(
    connectionId: string,
    indexes: ReadonlyArray<{
      indexName: string;
      numDocs: number;
      memorySizeMb: number;
      indexingFailures: number;
      percentIndexed: number;
    }>,
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    const currentIndexLabels = new Set<string>();

    for (const idx of indexes) {
      currentIndexLabels.add(idx.indexName);
      this.vectorIndexDocs.labels(connLabel, idx.indexName).set(idx.numDocs);
      this.vectorIndexMemoryBytes
        .labels(connLabel, idx.indexName)
        .set(idx.memorySizeMb * 1024 * 1024);
      this.vectorIndexFailures.labels(connLabel, idx.indexName).set(idx.indexingFailures);
      this.vectorIndexPercentIndexed.labels(connLabel, idx.indexName).set(idx.percentIndexed);
    }

    for (const staleLabel of state.currentVectorIndexLabels) {
      if (!currentIndexLabels.has(staleLabel)) {
        this.vectorIndexDocs.remove(connLabel, staleLabel);
        this.vectorIndexMemoryBytes.remove(connLabel, staleLabel);
        this.vectorIndexFailures.remove(connLabel, staleLabel);
        this.vectorIndexPercentIndexed.remove(connLabel, staleLabel);
      }
    }
    state.currentVectorIndexLabels = currentIndexLabels;
  }

  updateReplBufferPressure(
    connectionId: string,
    entries: Array<{ replica: string; ratio: number }>,
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    const currentLabels = new Set<string>();

    for (const entry of entries) {
      currentLabels.add(entry.replica);
      this.replOutputBufferRatio.labels(connLabel, entry.replica).set(entry.ratio);
    }

    for (const staleLabel of state.currentReplBufferReplicaLabels) {
      if (!currentLabels.has(staleLabel)) {
        this.replOutputBufferRatio.remove(connLabel, staleLabel);
      }
    }
    state.currentReplBufferReplicaLabels = currentLabels;
  }

  updateReplicationSignals(
    connectionId: string,
    node: string,
    signals: {
      replicas: ReadonlyArray<{
        replica: string;
        gapBytes: number | null;
        secondsBehind: number | null;
        level: number;
      }>;
      writeRateBytesPerSecond: number | null;
      backlogCoverageSeconds: number | null;
    },
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    state.signalNodes.add(node);
    state.signalConnLabel = connLabel;
    const currentLabels = new Set<string>();

    for (const entry of signals.replicas) {
      currentLabels.add(entry.replica);
      this.replicationDivergenceLevel.labels(connLabel, node, entry.replica).set(entry.level);
      this.setSignalOrRemove(
        this.replicationGapBytes,
        [connLabel, node, entry.replica],
        entry.gapBytes,
      );
      this.setSignalOrRemove(
        this.replicationSecondsBehind,
        [connLabel, node, entry.replica],
        entry.secondsBehind,
      );
    }

    for (const staleLabel of state.signalReplicaLabelsByNode.get(node) ?? []) {
      if (!currentLabels.has(staleLabel)) {
        this.removeReplicaSignals(connLabel, node, staleLabel);
      }
    }
    state.signalReplicaLabelsByNode.set(node, currentLabels);

    this.setSignalOrRemove(
      this.replicationWriteRate,
      [connLabel, node],
      signals.writeRateBytesPerSecond,
    );
    this.setSignalOrRemove(
      this.replicationBacklogCoverage,
      [connLabel, node],
      signals.backlogCoverageSeconds,
    );
  }

  updateRetrySignals(
    connectionId: string,
    node: string,
    signals: {
      connectsPerSecond: number | null;
      churnPerOp: number | null;
      retryState: number;
    },
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    state.signalNodes.add(node);
    state.signalConnLabel = connLabel;
    this.setSignalOrRemove(
      this.connectionsReceivedPerSecond,
      [connLabel, node],
      signals.connectsPerSecond,
    );
    this.setSignalOrRemove(this.connectionChurnPerOp, [connLabel, node], signals.churnPerOp);
    this.retryAmplificationState.labels(connLabel, node).set(signals.retryState);
  }

  clearNodeSignals(connectionId: string, node: string): void {
    const state = this.perConnectionState.get(connectionId);
    if (state === undefined || !state.signalNodes.has(node)) {
      return;
    }
    const connLabel = this.getConnectionLabel(connectionId);
    state.signalNodes.delete(node);
    const replicas = state.signalReplicaLabelsByNode.get(node) ?? new Set<string>();
    state.signalReplicaLabelsByNode.delete(node);
    if (connLabel === null) {
      return;
    }
    for (const replica of replicas) {
      this.removeReplicaSignals(connLabel, node, replica);
    }
    this.replicationWriteRate.remove(connLabel, node);
    this.replicationBacklogCoverage.remove(connLabel, node);
    this.removeRetrySignals(connLabel, node);
  }

  clearRetrySignals(connectionId: string, node: string): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel !== null) {
      this.removeRetrySignals(connLabel, node);
    }
  }

  private removeRetrySignals(connLabel: string, node: string): void {
    this.connectionsReceivedPerSecond.remove(connLabel, node);
    this.connectionChurnPerOp.remove(connLabel, node);
    this.retryAmplificationState.remove(connLabel, node);
  }

  /**
   * Latest per-node fan-out outcome of a connection. `null` removes the series:
   * the connection has no other primaries to reach (standalone, replica,
   * external), or its coverage went stale because it is no longer polled. A
   * cluster or Sentinel connection keeps one series per state, so a topology
   * it does not dial shows up under `not_dialed` rather than as absent.
   */
  updateFanoutCoverage(
    connectionId: string,
    coverage: (FanoutCounts & { reason?: string | null }) | null,
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    if (coverage === null) {
      for (const [fanoutState] of FANOUT_STATES) {
        this.anomalyFanoutPrimaries.remove(connLabel, fanoutState);
      }
      this.setFanoutGap(connLabel, null);
      return;
    }
    const state = this.getConnectionState(connectionId);
    state.signalConnLabel = connLabel;
    for (const [fanoutState, key] of FANOUT_STATES) {
      this.anomalyFanoutPrimaries.labels(connLabel, fanoutState).set(coverage[key]);
    }
    this.setFanoutGap(connLabel, coverage.reason ?? null);
  }

  /**
   * How long the anomaly fan-out of a connection takes to read every primary
   * once. `null` removes the series: the connection reads no primaries.
   */
  updateFanoutSweep(connectionId: string, sweepMs: number | null): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    if (sweepMs === null) {
      this.anomalyFanoutSweep.remove(connLabel);
      return;
    }
    this.getConnectionState(connectionId).signalConnLabel = connLabel;
    this.anomalyFanoutSweep.labels(connLabel).set(sweepMs / 1000);
  }

  /**
   * One series for the reason the fan-out dialed nothing, so `topology_unreadable`
   * and full coverage (`covered_elsewhere`, `no_targets`), which all export zero
   * counts, can be told apart. Absent while the fan-out reads its primaries.
   */
  private setFanoutGap(connLabel: string, reason: string | null): void {
    const previous = this.fanoutGapReasons.get(connLabel);
    const next = reason !== null && !FANOUT_NO_GAP.has(reason) ? reason : null;
    if (previous !== undefined && previous !== next) {
      this.anomalyFanoutGap.remove(connLabel, previous);
      this.fanoutGapReasons.delete(connLabel);
    }
    if (next === null) return;
    this.anomalyFanoutGap.labels(connLabel, next).set(1);
    this.fanoutGapReasons.set(connLabel, next);
  }

  /**
   * Publishes `betterdb_incident_active` from every open incident. An incident
   * counts once under each label its connections resolve to, so connections
   * that share a host:port count a shared incident once. Labels missing from
   * this call lose their series.
   */
  updateActiveIncidents(
    incidents: ReadonlyArray<{
      connectionIds: readonly string[];
      patterns: readonly string[];
      status: string;
    }>,
  ): void {
    const byLabel = new Map<string, Map<string, IncidentCount>>();
    for (const incident of incidents) {
      const connectionIds =
        incident.connectionIds.length > 0 ? incident.connectionIds : [NO_CONNECTION_ID];
      const labels = new Set<string>();
      for (const connectionId of connectionIds) {
        const connLabel = this.getAnomalyConnectionLabel(connectionId);
        if (connLabel !== null) {
          labels.add(connLabel);
        }
      }
      const patterns = new Set(incident.patterns.length > 0 ? incident.patterns : ['none']);
      for (const connLabel of labels) {
        const counts = byLabel.get(connLabel) ?? new Map<string, IncidentCount>();
        for (const pattern of patterns) {
          const key = JSON.stringify([pattern, incident.status]);
          const entry: IncidentCount = counts.get(key) ?? {
            pattern,
            status: incident.status,
            count: 0,
          };
          entry.count++;
          counts.set(key, entry);
        }
        byLabel.set(connLabel, counts);
      }
    }

    for (const [connLabel, counts] of byLabel) {
      for (const entry of counts.values()) {
        this.incidentActive.labels(connLabel, entry.pattern, entry.status).set(entry.count);
      }
      this.removeStaleIncidentLabels(connLabel, new Set(counts.keys()));
    }
    for (const connLabel of [...this.incidentLabels.keys()]) {
      if (!byLabel.has(connLabel)) {
        this.removeStaleIncidentLabels(connLabel, new Set());
      }
    }
  }

  private removeStaleIncidentLabels(connLabel: string, currentLabels: Set<string>): void {
    for (const staleLabel of this.incidentLabels.get(connLabel) ?? []) {
      if (!currentLabels.has(staleLabel)) {
        const [pattern, status] = JSON.parse(staleLabel) as [string, string];
        this.incidentActive.remove(connLabel, pattern, status);
      }
    }
    if (currentLabels.size > 0) {
      this.incidentLabels.set(connLabel, currentLabels);
    } else {
      this.incidentLabels.delete(connLabel);
    }
  }

  private removeReplicaSignals(connLabel: string, node: string, replica: string): void {
    this.replicationGapBytes.remove(connLabel, node, replica);
    this.replicationSecondsBehind.remove(connLabel, node, replica);
    this.replicationDivergenceLevel.remove(connLabel, node, replica);
  }

  private setSignalOrRemove(gauge: Gauge, labels: string[], value: number | null): void {
    if (value === null || !Number.isFinite(value)) {
      gauge.remove(...labels);
    } else {
      gauge.labels(...labels).set(value);
    }
  }

  updateCommandstatsMetrics(
    connectionId: string,
    samples: ReadonlyArray<{
      command: string;
      callsTotal: number;
      usecPerCall?: number;
    }>,
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    const currentLabels = new Set<string>();

    for (const s of samples) {
      currentLabels.add(s.command);
      this.commandstatsCallsTotal.labels(connLabel, s.command).set(s.callsTotal);
      if (s.usecPerCall === undefined) {
        this.commandstatsLatencyUs.remove(connLabel, s.command);
      } else {
        this.commandstatsLatencyUs.labels(connLabel, s.command).set(s.usecPerCall);
      }
    }

    for (const staleLabel of state.currentCommandStatsLabels) {
      if (!currentLabels.has(staleLabel)) {
        this.commandstatsCallsTotal.remove(connLabel, staleLabel);
        this.commandstatsLatencyUs.remove(connLabel, staleLabel);
      }
    }
    state.currentCommandStatsLabels = currentLabels;
  }

  updateInferenceLatencyMetrics(
    connectionId: string,
    buckets: ReadonlyArray<{
      bucket: string;
      p50: number;
      p95: number;
      p99: number;
      unhealthy: boolean;
    }>,
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    const currentLabels = new Set<string>();

    for (const b of buckets) {
      currentLabels.add(b.bucket);
      this.inferenceBucketP50Us.labels(connLabel, b.bucket).set(b.p50);
      this.inferenceBucketP95Us.labels(connLabel, b.bucket).set(b.p95);
      this.inferenceBucketP99Us.labels(connLabel, b.bucket).set(b.p99);
      this.inferenceUnhealthy.labels(connLabel, b.bucket).set(b.unhealthy ? 1 : 0);
    }

    for (const staleLabel of state.currentInferenceBucketLabels) {
      if (!currentLabels.has(staleLabel)) {
        this.inferenceBucketP50Us.remove(connLabel, staleLabel);
        this.inferenceBucketP95Us.remove(connLabel, staleLabel);
        this.inferenceBucketP99Us.remove(connLabel, staleLabel);
        this.inferenceUnhealthy.remove(connLabel, staleLabel);
      }
    }
    state.currentInferenceBucketLabels = currentLabels;
  }

  updateInferenceSlaBreachMetrics(
    connectionId: string,
    breaches: ReadonlyArray<{ indexName: string; breached: boolean }>,
  ): void {
    const connLabel = this.getConnectionLabel(connectionId);
    if (connLabel === null) {
      return;
    }
    const state = this.getConnectionState(connectionId);
    const currentLabels = new Set<string>();

    for (const b of breaches) {
      currentLabels.add(b.indexName);
      this.inferenceSlaBreach.labels(connLabel, b.indexName).set(b.breached ? 1 : 0);
    }

    for (const staleLabel of state.currentInferenceSlaBreachLabels) {
      if (!currentLabels.has(staleLabel)) {
        this.inferenceSlaBreach.remove(connLabel, staleLabel);
      }
    }
    state.currentInferenceSlaBreachLabels = currentLabels;
  }

  startPollTimer(service: string, connectionId?: string): () => void {
    const connLabel = connectionId ? this.getConnectionLabel(connectionId) : 'system';
    if (connLabel === null) {
      return () => undefined;
    }
    return this.pollDuration.startTimer({ connection: connLabel, service });
  }

  incrementAnomalyEvent(
    severity: string,
    metricType: string,
    anomalyType: string,
    connectionId?: string,
  ): void {
    const connLabel = this.getAnomalyConnectionLabel(connectionId ?? NO_CONNECTION_ID);
    if (connLabel === null) {
      return;
    }
    this.incrementAnomalyCounter(this.anomalyEventsTotal, {
      connection: connLabel,
      severity,
      metric_type: metricType,
      anomaly_type: anomalyType,
    });
  }

  incrementCorrelatedGroup(pattern: string, severity: string, connectionId?: string): void {
    const connLabel = this.getAnomalyConnectionLabel(connectionId ?? NO_CONNECTION_ID);
    if (connLabel === null) {
      return;
    }
    this.incrementAnomalyCounter(this.correlatedGroupsTotal, {
      connection: connLabel,
      pattern,
      severity,
    });
  }

  private incrementAnomalyCounter(
    counter: Counter,
    labels: LabelValues<string> & { connection: string },
  ): void {
    counter.inc(labels);
    let series = this.anomalyCounterSeries.get(labels.connection);
    if (series === undefined) {
      series = new Map();
      this.anomalyCounterSeries.set(labels.connection, series);
    }
    // The two counters have different label names, so the labels alone are unique.
    const key = JSON.stringify(labels);
    if (!series.has(key)) {
      series.set(key, { counter, labels });
    }
  }

  private removeAnomalyCounters(connLabel: string): void {
    for (const { counter, labels } of this.anomalyCounterSeries.get(connLabel)?.values() ?? []) {
      counter.remove(labels);
    }
    this.anomalyCounterSeries.delete(connLabel);
  }

  /**
   * Publishes the anomaly summary gauges for every connection in
   * `byConnection` and removes the series of every label that was published
   * last time but is missing now (a connection that stopped being polled, was
   * retired or deleted, or connection-less events that aged out). Connections
   * that resolve to the same host:port are summed into one summary; each
   * correlated group belongs to one connection, so that sum counts it once.
   * Retired and deleted connections are dropped here even if passed.
   */
  updateAnomalySummaries(byConnection: ReadonlyMap<string, AnomalySummaryCounts>): void {
    const byLabel = new Map<string, AnomalySummaryCounts>();
    for (const [connectionId, summary] of byConnection) {
      const connLabel = this.getAnomalyConnectionLabel(connectionId);
      if (connLabel === null) {
        continue;
      }
      const merged = byLabel.get(connLabel);
      byLabel.set(connLabel, merged ? addAnomalySummaries(merged, summary) : summary);
    }
    for (const [connLabel, summary] of byLabel) {
      this.setAnomalySummary(connLabel, summary);
    }
    for (const connLabel of [...this.anomalySummaryLabels.keys()]) {
      if (!byLabel.has(connLabel)) {
        this.removeAnomalySummary(connLabel);
      }
    }
  }

  private setAnomalySummary(connLabel: string, summary: AnomalySummaryCounts): void {
    for (const sev of ANOMALY_SEVERITIES) {
      this.anomalyBySeverity.labels(connLabel, sev).set(summary.bySeverity[sev] ?? 0);
      this.anomalyEventsCurrent.labels(connLabel, sev).set(summary.unresolvedBySeverity[sev] ?? 0);
      this.correlatedGroupsBySeverity
        .labels(connLabel, sev)
        .set(summary.groupsBySeverity[sev] ?? 0);
    }

    const metrics = new Set(Object.keys(summary.byMetric));
    const patterns = new Set(Object.keys(summary.byPattern));
    for (const [metric, count] of Object.entries(summary.byMetric)) {
      this.anomalyByMetric.labels(connLabel, metric).set(count);
    }
    for (const [pattern, count] of Object.entries(summary.byPattern)) {
      this.correlatedGroupsByPattern.labels(connLabel, pattern).set(count);
    }

    const previous = this.anomalySummaryLabels.get(connLabel);
    for (const staleMetric of previous?.metrics ?? []) {
      if (!metrics.has(staleMetric)) {
        this.anomalyByMetric.remove(connLabel, staleMetric);
      }
    }
    for (const stalePattern of previous?.patterns ?? []) {
      if (!patterns.has(stalePattern)) {
        this.correlatedGroupsByPattern.remove(connLabel, stalePattern);
      }
    }
    this.anomalySummaryLabels.set(connLabel, { metrics, patterns });
  }

  private removeAnomalySummary(connLabel: string): void {
    for (const sev of ANOMALY_SEVERITIES) {
      this.anomalyBySeverity.remove(connLabel, sev);
      this.anomalyEventsCurrent.remove(connLabel, sev);
      this.correlatedGroupsBySeverity.remove(connLabel, sev);
    }
    const previous = this.anomalySummaryLabels.get(connLabel);
    for (const metric of previous?.metrics ?? []) {
      this.anomalyByMetric.remove(connLabel, metric);
    }
    for (const pattern of previous?.patterns ?? []) {
      this.correlatedGroupsByPattern.remove(connLabel, pattern);
    }
    this.anomalySummaryLabels.delete(connLabel);
  }

  /**
   * Publishes the anomaly baseline buffers of one connection, normally the
   * default one. Series left from an earlier call, under another label or for
   * a metric type no longer reported, are removed; `null` removes them all.
   */
  updateAnomalyBufferStats(
    buffers: Array<{ metricType: string; mean: number; stdDev: number; ready: boolean }>,
    connectionId: string | null,
  ): void {
    const connLabel =
      connectionId === null || connectionId === NO_CONNECTION_ID
        ? null
        : this.getAnomalyConnectionLabel(connectionId);
    const metrics = new Set<string>();
    if (connLabel !== null) {
      for (const buf of buffers) {
        metrics.add(buf.metricType);
        this.anomalyDetectionBufferReady.labels(connLabel, buf.metricType).set(buf.ready ? 1 : 0);
        this.anomalyDetectionBufferMean.labels(connLabel, buf.metricType).set(buf.mean);
        this.anomalyDetectionBufferStdDev.labels(connLabel, buf.metricType).set(buf.stdDev);
      }
    }
    if (this.anomalyBufferLabel !== null) {
      for (const metric of this.anomalyBufferMetrics) {
        if (this.anomalyBufferLabel === connLabel && metrics.has(metric)) {
          continue;
        }
        this.anomalyDetectionBufferReady.remove(this.anomalyBufferLabel, metric);
        this.anomalyDetectionBufferMean.remove(this.anomalyBufferLabel, metric);
        this.anomalyDetectionBufferStdDev.remove(this.anomalyBufferLabel, metric);
      }
    }
    this.anomalyBufferLabel = connLabel;
    this.anomalyBufferMetrics = metrics;
  }

  /**
   * Clean up metrics for a removed connection
   */
  cleanupConnectionMetrics(connectionId: string): void {
    const state = this.perConnectionState.get(connectionId);
    const cveLabel = state?.lastCveConnLabel ?? this.getConnectionLabel(connectionId);
    if (cveLabel !== null) {
      this.removeCveSeries(cveLabel);
    }
    this.clearKvCache(connectionId);
    this.perConnectionState.delete(connectionId);
    this.passDeadlines.delete(connectionId);
    this.shardLoadService?.remove(connectionId);
    this.webhookEventsProService?.clearReplicationLag(connectionId);
    this.webhookEventsProService?.forgetReplication(connectionId);
    // Drop any in-flight metric update so a reused connection ID cannot join
    // stale work. The promise itself still settles; its compare-and-delete
    // finally then no-ops because the entry is already gone.
    this.updateMetricsInFlight.delete(connectionId);
    this.healthChecksInFlight.delete(connectionId);
    this.infoReadsInFlight.delete(connectionId);
    this.storageRefreshInFlight.delete(connectionId);
    this.lastStorageRefreshWarnAt.delete(connectionId);
    this.retireEpoch(connectionId);
    this.retireStorageEpoch(connectionId);
    // Drop the anomaly summary, incident and anomaly counter series now rather
    // than at the anomaly service's next summary cycle, unless a connection
    // that stays shares the label and therefore the series.
    let anomalyLabel = this.anomalyLabels.get(connectionId);
    this.anomalyLabels.delete(connectionId);
    if (anomalyLabel !== undefined && this.hasAnomalyLabel(anomalyLabel)) {
      anomalyLabel = undefined;
    }
    if (anomalyLabel !== undefined) {
      this.removeAnomalySummary(anomalyLabel);
      this.removeStaleIncidentLabels(anomalyLabel, new Set());
      this.removeAnomalyCounters(anomalyLabel);
    }
    const label = this.freshness.forget(connectionId) ?? state?.signalConnLabel ?? anomalyLabel;
    if (label !== undefined) {
      this.releaseLabel(label);
    }
  }

  private releaseLabel(label: string): void {
    if (this.freshness.hasLabel(label)) {
      return;
    }
    this.dropSeriesForRemovedLabel(label);
    // A pass that was already past an epoch check when cleanup ran can still
    // write one more time. Sweeping again after the pass bound catches that
    // without waiting for a scrape, and the label check keeps a connection
    // re-added under the same host:port in the meantime.
    const recheck = setTimeout(() => {
      if (!this.freshness.hasLabel(label)) {
        this.dropSeriesForRemovedLabel(label);
      }
    }, this.pollIntervalMs);
    recheck.unref?.();
  }

  private dropSeriesForRemovedLabel(label: string): void {
    // A listed connection this service does not poll (a Sentinel, or one not
    // polled yet) can still own the anomaly series under the label.
    const excluded = this.hasAnomalyLabel(label) ? ANOMALY_SERIES : NO_EXCLUSIONS;
    this.removeSeriesForLabels(new Set([label]), excluded).catch((error) => {
      this.logger.warn(
        `Failed to remove series for ${label}: ${error instanceof Error ? error.message : error}`,
      );
    });
  }

  private formatBytes(bytes: number): string {
    if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
    if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(2)} MB`;
    if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(2)} KB`;
    return `${bytes} B`;
  }
}

function addAnomalySummaries(a: AnomalySummaryCounts, b: AnomalySummaryCounts): AnomalySummaryCounts {
  const add = (x: Record<string, number>, y: Record<string, number>): Record<string, number> => {
    const sum = { ...x };
    for (const [key, value] of Object.entries(y)) {
      sum[key] = (sum[key] ?? 0) + value;
    }
    return sum;
  };
  return {
    bySeverity: add(a.bySeverity, b.bySeverity),
    byMetric: add(a.byMetric, b.byMetric),
    byPattern: add(a.byPattern, b.byPattern),
    groupsBySeverity: add(a.groupsBySeverity, b.groupsBySeverity),
    unresolvedBySeverity: add(a.unresolvedBySeverity, b.unresolvedBySeverity),
  };
}

function parseMemoryField(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'number' ? raw : parseInt(raw, 10);
  return Number.isFinite(value) ? value : undefined;
}
