import { randomUUID } from 'crypto';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { Injectable, Logger, OnModuleInit, Inject, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  StoragePort,
  AnomalyEventCursor,
  AnomalyQueryOptions,
  AnomalyScopeFilter,
  StoredIncidentBoundary,
  StoredAnomalyEvent,
  StoredCorrelatedGroup,
} from '@app/common/interfaces/storage-port.interface';
import {
  type AnomalySummaryCounts,
  NO_CONNECTION_ID,
  PrometheusService,
} from '@app/prometheus/prometheus.service';
import { OtelEventDispatcherService } from '@app/otel-telemetry/otel-event-dispatcher.service';
import { RetentionPolicyService } from '@app/retention/retention-policy.service';
import { SettingsService } from '@app/settings/settings.service';
import { SlowLogAnalyticsService } from '@app/slowlog-analytics/slowlog-analytics.service';
import { CommandLogAnalyticsService } from '@app/commandlog-analytics/commandlog-analytics.service';
import {
  MultiConnectionPoller,
  ConnectionContext,
} from '@app/common/services/multi-connection-poller';
import { DatabasePort } from '@app/common/interfaces/database-port.interface';
import { withTimeout } from '@app/common/utils/with-timeout';
import { isNegativeEnvValue } from '@app/common/utils/env-bool';
import { isAuthErrorReply } from '@app/common/utils/auth-error';
import { dialsDataNodes } from '@app/connections/data-node-reach';
import { memoryLimitLooksMissing } from '@app/connections/memory-limit';
import { isProxyClient } from '@app/common/services/proxy-log-entries';
import {
  WEBHOOK_EVENTS_PRO_SERVICE,
  IWebhookEventsProService,
  ClientCaptureSummary,
  ReplicationRecoveredData,
  WebhookEventType,
  clusterNodeState,
  excludedPrimaryIds,
  INCIDENT_LOOKBACK_MS,
  type ClusterNodeRef,
  type PlacementAction,
  type PlacementActionCompletedData,
  type PlacementActionRolledBackData,
  type PlacementActionStoppedData,
  type PlacementStep,
  type PlacementVerdict,
  type ServedClusterNodeRef,
  PLACEMENT_PROPOSAL_TTL_MS,
  placementVerdictOf,
} from '@betterdb/shared';
import { AnomalySavedBus, SavedAnomaly } from '@app/common/services/anomaly-saved-bus';
import { ClientListCache } from '@app/common/services/client-list-cache';
import { rearmLevel } from './rearm-level';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { MetricBuffer } from './metric-buffer';
import { FleetOutagePolicy, FleetSpikeCollapser } from './fleet-spike-collapser';
import { SpikeDetector } from './spike-detector';
import { Correlator } from './correlator';
import {
  computeConnectionChurn,
  connectsPerOp,
  isChurnWithFlatPopulation,
  ConnectionChurnReading,
  ConnectionChurnSample,
} from './connection-churn';
import {
  DroppedSpan,
  IncidentBoundary,
  IncidentTimeline,
  IncidentTimelineBuilder,
  DEFAULT_INCIDENT_TIMELINE_OPTIONS,
  FLAT_BASELINE_RECOVERY_TOLERANCE,
  MAX_MISSED_RECOVERY_POLLS,
  POINT_IN_TIME_METRICS,
  POINT_IN_TIME_QUIET_MS,
  RESOLVER_BACKED_METRICS,
  RecoveryProbe,
  incidentStartOf,
  signalKey,
  SIGNAL_PER_DEDUPE_KEY_METRICS,
  mergeRuleSteps,
  shardIdentity,
} from './incident-timeline';
import { getSequenceRules } from './sequence-rules';
import './incident-sequence-rules';
import {
  RESHARD_MIN_PRIMARIES,
  RESHARD_PERSIST_POLLS,
  RESHARD_QUIET_POLLS,
  RESHARD_MARKER_STALL_MS,
  RESHARD_STALE_POLLS,
  ReshardShardSnapshot,
  ReshardSkewFinding,
  evaluateReshardSkew,
  isReshardPressure,
  isMarkerStalled,
  isReshardActive,
  reshardMarkerSignature,
  reshardSkewSignature,
} from './reshard-pressure-detector';
import {
  HOT_SHARD_BLIND_MS,
  HOT_SHARD_HOLD_MS,
  HOT_SHARD_RAISE_FACTOR,
  HOT_SHARD_TOP_SLOTS,
  HotShardAdvice,
  HotShardDetail,
  ServedHotShardDetail,
  HotShardFinding,
  HotShardSlot,
  describeHotShard,
  hotShardSignature,
  hotShardSlots,
  judgeHotShards,
} from './hot-shard-detector';
import {
  HOT_KEY_REFRESH_MS,
  HOT_KEY_SLOTS,
  HotKeyRead,
  HotShardKeyDetail,
  describeMissingKeys,
  hotKeysAfterRead,
  hotKeysUnavailable,
  readSlotNames,
  sampleHotKeys,
} from './hot-shard-keys';
import {
  type DatedHashTags,
  type HashTagRead,
  describeHashTags,
  hashTagAdvice,
  hashTagsAfterRead,
  hashTagsOfNames,
  hashTagsUnavailable,
} from './hash-tag-advisor';
import {
  REBALANCE_REFRESH_MS,
  isDefinitiveNoPlan,
  isTransientNoPlan,
  type RebalanceExecution,
  type RebalanceExecutionBlocker,
  type RebalanceNoPlanReason,
  type RebalancePlan,
  type RebalancePolicy,
  type RebalanceShard,
  type RebalanceVerdict,
  type ShardMemory,
  type ShardServer,
  DEFAULT_REBALANCE_POLICY,
  PlacementPolicyUnreadableError,
  describeNoPlan,
  memoryWarnings,
  movesExcludedBy,
  noRebalancePlan,
  planRebalances,
  shardMemoryFromInfo,
  shardServerFromInfo,
  withCommands,
} from './rebalance-planner';
import {
  managedPlacementProvider,
  type PlacementPrimaryRead,
} from '../placement/placement-support';
import { readPlacementPrimaryFacts, unreadableAmong } from '../placement/placement-primaries';
import { movedCountOf } from '../placement/placement-redirects';
import type { PlacementGateIncident, PlacementGateSignal } from '../placement/placement-gate';
import type { PlacementIncidentsRead } from '../placement/placement-facts';
import {
  exportLimitFrom,
  observeWriteStream,
  writeStreamRate,
  type ExportBufferLimit,
  type WriteStream,
} from '../placement/placement-export-buffer';
import { slotsOf } from '../placement/placement-steps';
import {
  PLACEMENT_GATE_EVENT_TYPES,
  forkOf,
  memoryOf,
  pingP50,
  replicasInSyncOf,
  type PlacementNodeFacts,
} from '../placement/placement-facts';
import {
  PLAN_NOT_READY,
  type ConfirmedMove,
  type RebalanceRunResult,
  type RunNode,
  executionBlocker,
  jobNamesOf,
  runNodesOf,
  cancelledFailure,
  recheckFailure,
  pickMoves,
  sameMoves,
} from './slot-rebalance-run';
import type {
  SlotMoveCall,
  SlotMoveFollower,
  SlotMoveNode,
  SlotMovePort,
  SlotMovePrepared,
  SlotMoveRead,
} from '../placement/placement-runner';
import { PLACEMENT_CANCELLED } from '../placement/placement-runner';
import { isManagedProviderBuild } from '@app/monitor/provider-detector';
import {
  BACKLOG_COVERAGE_CRITICAL_SEC,
  BACKLOG_COVERAGE_WARNING_SEC,
  BacklogCoverageLevel,
  BacklogCoverageState,
  ResyncEscalation,
  ResyncEscalationState,
  backlogCoverageRecovered,
  observeBacklogCoverage,
  resyncSettled,
  createBacklogCoverageState,
  createResyncEscalationState,
  observeResyncEscalation,
  stepBacklogCoverage,
} from './recovery-amplification-detector';
import {
  detectEmptyShardPrimaries,
  emptyShardPrimarySignature,
  type EmptyShardPrimary,
} from './empty-shard-primary-detector';
import {
  DEFAULT_CONFIG_DRIFT_KEYS,
  ENCODING_THRESHOLD_CONFIG_DRIFT_KEYS,
  ConfigDrift,
  ConfigDriftNode,
  detectConfigDrift,
  configDriftSignature,
  isEncodingThresholdKey,
} from './config-drift-detector';
import {
  RESYNC_LOOP_MIN_CYCLES,
  ResyncLoopState,
  acknowledgeResyncLoopFinding,
  resyncLoopRearm,
  createResyncLoopState,
  detectStuckReplicas,
  evaluateResyncLoop,
  stuckReplicaSignature,
} from './stuck-replica-detector';
import {
  OrphanedSlotKeysFinding,
  detectOrphanedSlotKeys,
  orphanedSlotKeysSignature,
} from './orphaned-slot-keys-detector';
import {
  ATOMIC_MIGRATION_STALL_MS,
  LEGACY_MIGRATION_STALL_MS,
  SlotMigrationFinding,
  SlotMigrationWatch,
  describeSlotMigration,
  judgeSlotMigrations,
  stillStuckSlotMigrations,
  isStuckSlotMigration,
  isStuckFailingImport,
  withAdoptedSlotMigrations,
} from './slot-migration-detector';
import { GhostMember, canonicalEndpoint, detectGhostMembers, ghostMemberSignature } from './ghost-membership-detector';
import { ForgetRejoin, GhostMembershipHistory } from './ghost-membership-history';
import {
  ClientLockoutFinding,
  ClientLockoutState,
  LOCKOUT_MIN_STREAK,
  LOCKOUT_UTILIZATION_PCT,
  clientLockoutRearm,
  commitClientLockoutLevel,
  createClientLockoutState,
  evaluateClientLockout,
} from './client-lockout-detector';
import {
  SentinelDrift,
  detectSentinelDrift,
  isSentinelMode,
  sentinelDriftSignature,
  sentinelDriftSignatureMaster,
} from './sentinel-drift-detector';
import {
  DEFAULT_SENTINEL_LOOP_STALL_THRESHOLDS,
  SENTINEL_TILT_TRIGGER_MS,
  SentinelLoopStallFinding,
  SentinelLoopStallState,
  SentinelLoopStallThresholds,
  createSentinelLoopStallState,
  evaluateSentinelLoopStall,
  sentinelLoopStallSignature,
} from './sentinel-loop-stall-detector';
import {
  AclClusterDrift,
  AclDrift,
  AclDriftNode,
  aclClusterDriftSignature,
  aclDriftSignature,
  clusterKeyFromNodes,
  detectAclClusterDrift,
  detectAclDrift,
  nodeAclDigest,
} from './acl-drift-detector';
import {
  AUTH_FAILURE_MIN_COUNT,
  AUTH_FAILURE_QUERY_LIMIT,
  AUTH_FAILURE_WINDOW_MS,
  AuthFailureSource,
  AuthFailureState,
  createAuthFailureState,
  observeAuthFailures,
  takeAlertable,
} from './auth-failure-detector';
import { detectLaggingPromotion, ReplPeer } from './lagging-promotion-detector';
import { detectHostnameStaleness, hostnameStalenessSignature } from './hostname-staleness-detector';
import {
  describeFailureDomainRisk,
  detectFailureDomainRisks,
  failureDomainLevelOf,
  failureDomainSignature,
  type FailureDomainRisk,
} from './failure-domain-detector';
import {
  detectReplicaSlotState,
  needsOwnLineOfAnotherNode,
  replicaSlotSignature,
  ReplicaSlotAnomaly,
} from './replica-slot-state-detector';
import { parseRaftState, isRaftSeeking } from './raft-health-detector';
import { InfoParser } from '@app/database/parsers/info.parser';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import { ProxyShardsUnavailableError } from '@app/database/parsers/proxy-info.parser';
import {
  isReadOnlyReplicaRole,
  isReplicaRole,
} from '@app/database/parsers/replication-info.parser';
import { ClusterDiscoveryService, type DiscoveredNode } from '@app/cluster/cluster-discovery.service';
import {
  ClusterMetricsService,
  type SlotMigrationReport,
  parseSlotMigrationJobs,
} from '@app/cluster/cluster-metrics.service';
import {
  ClusterIdentityService,
  readerGraceMs,
  clusterStateSignature,
} from '@app/cluster/cluster-identity.service';
import { withConfiguredZones, withShardMetadata } from '@app/cluster/shard-metadata';
import { resolveNodeRef, toClusterNodeRef, type NodeSubject } from '@app/cluster/node-ref';
import {
  ClusterNodeViews,
  nodeOfEvent,
  nodeRoleOfInfo,
  ownNodeIdOf,
  type EventNodeSource,
} from './event-node';
import {
  type DivergenceGroup,
  type OpenDivergence,
  type TopologyDisagreement,
  type TrackedDisagreement,
  confirmedDisagreements,
  countSlots,
  groupDivergences,
  isKnownMember,
  migrationTouchesSlots,
  settleOpenDivergences,
  trackedKeyOf,
} from './topology-divergence';
import {
  type DivergenceRoundResult,
  TOPOLOGY_DIVERGENCE_DEFAULTS,
  TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS,
  TOPOLOGY_DIVERGENCE_MEMBERSHIP_MIN_AGE_MS,
  TOPOLOGY_DIVERGENCE_NODE_TIMEOUT_FALLBACK_MS,
  TOPOLOGY_DIVERGENCE_NODE_TIMEOUT_REFRESH_MS,
  TopologyDivergenceMonitor,
} from './topology-divergence-monitor';
import {
  type PartialMembership,
  type PartialMembershipRound,
  inheritedPartialMemberships,
  membershipSides,
  partialMembershipMessage,
  partialMembershipNodeId,
  partiallyKnownNodes,
  renamedPartialMemberships,
  unclaimedByPartialMembership,
} from './partial-membership';
import {
  type TopologyDivergenceReport,
  buildDivergenceDetail,
  buildPartialMembershipDetail,
  closingPartialMembershipDetail,
  disagreementsByFinding,
  findingThatHolds,
  divergenceMessage,
  divergenceSeverity,
  outranksSeverity,
  raisedDivergenceGroup,
  toDivergenceNode,
} from './topology-divergence-report';
import {
  type DisagreementEvent,
  type DisagreementEventOf,
  type RaisedDivergence,
  eventOfRaised,
  summarizeDisagreements,
  withEventConnections,
} from './topology-disagreements';
import {
  FULL_CHECK_BLOCKER_TEXT,
  TopologyFullChecks,
  fullCheckResult,
  fullCheckView,
  runFullCheck,
  type FullCheckBlocker,
  type TopologyDisagreementReport,
  type TopologyFullCheckStart,
  type TopologyFullCheckView,
} from './topology-full-check';
import { ShardLoadService } from '@app/cluster/shard-load.service';
import type { ShardLoadSample, SlotLoadRate } from '@app/cluster/shard-load';
import { parseNodeAddress } from '@app/topology/membership-diff';
import { keyScanAffects } from '@app/common/utils/key-scan-activity';
import { isWriteCommand } from '@app/cluster/write-commands';
import { parseLatencyStatsSection } from '@app/metrics/latencystats-parser';
import {
  ClusterNode,
  ClusterShard,
  SlotStats,
  SentinelNodeInfo,
  ErrorStatsInfo,
} from '@app/common/types/metrics.types';
import {
  errorRepliesPerSecond,
  ERROR_REPLIES_MIN_PER_SEC,
  describeErrorstatDeltas,
  readErrorstatCounts,
  topErrorstatDeltas,
} from './error-replies';
import {
  FAILOVER_CHURN_MIN_CHANGES,
  FailoverChurnStateMap,
  acknowledgeChurnFinding,
  canonicalSlotKey,
  evaluateFailoverChurn,
} from './failover-churn-detector';
import {
  DEFAULT_PRIMARY_WITHOUT_REPLICAS_CONFIG,
  PrimaryWithoutReplicasConfig,
  ShardReplicaState,
  createShardReplicaState,
  endPrimaryReplicaEpisode,
  evaluatePrimaryWithoutReplicas,
  syncedReplicaCount,
} from './primary-without-replicas-detector';
import {
  COB_WARN_RATIO,
  CobConnectionState,
  ReplicaObservation,
  SlaveOutputBufferLimit,
  acknowledgeCobFinding,
  cobPressureLatch,
  cobPressureRearm,
  createCobConnectionState,
  evaluateCobPressure,
  parseSlaveOutputBufferLimit,
  applyRestoredCobLevels,
  createRestoredCobLevels,
  holdRestoredCobFinding,
  type RestoredCobLevels,
} from './cob-pressure-detector';
import {
  MemoryOverheadState,
  acknowledgeMemoryOverheadFinding,
  memoryOverheadRearm,
  createMemoryOverheadState,
  evaluateMemoryOverhead,
} from './memory-overhead-detector';
import {
  FORK_OOM_WARN_FRACTION,
  FORK_OOM_CRIT_FRACTION,
  ForkMemoryState,
  acknowledgeForkMemoryFinding,
  forkMemoryRearm,
  noteForkEventResolved,
  createForkMemoryState,
  evaluateForkMemoryRisk,
  forkAlertScore,
  restoredForkMemoryState,
  forkLimitSetting,
} from './fork-memory-risk-detector';
import { ReplicationStreamSample, ReplicationStreamTracker } from './replication-stream';
import { OutboxEntry, PendingSave, PersistenceOutbox } from './anomaly-persistence-outbox';
import {
  DIVERGENCE_COMPOUND_SIGNALS,
  DIVERGENCE_FLOOR_BYTES,
  DIVERGENCE_HISTORY_QUERY_WINDOWS,
  DIVERGENCE_WINDOW_PRUNE_INTERVAL_MS,
  DIVERGENCE_WINDOW_RETENTION_MS,
  OPEN_EVENT_PAGE_SIZE,
  DivergenceConnectionState,
  DivergenceFinding,
  DivergenceOutcome,
  DivergenceRecovery,
  DivergenceWindow,
  OrphanedDivergence,
  ReplicaDivergenceHistory,
  ReplicaDivergenceState,
  ReplicaViewReading,
  ViewAgreement,
  ViewDisagreement,
  acknowledgeDivergence,
  acknowledgeViewAgreement,
  acknowledgeViewDisagreement,
  applyReplicaViews,
  describeViewDisagreement,
  replicaEventIds,
  replicasToSample,
  REPLICA_VIEWS_DEDUPE_KEY,
  withReplicaView,
  assessOrphanedReplica,
  acknowledgeRecovery,
  divergenceWindowsHeld,
  markDivergenceAnnounced,
  createDivergenceState,
  describeDivergence,
  divergenceWindowMs,
  drainClosedWindows,
  DIVERGENCE_PERSIST_BACKLOG,
  type ClosedDivergenceWindow,
  mergeReplicaHistories,
  replicaObservedLevel,
  staleAckWindow,
  requeueClosedWindows,
  observeDivergence,
} from './replication-divergence-detector';
import {
  RegisteredAddress,
  TOPOLOGY_TARGET_LIMIT,
  TopologyScope,
  TopologyTarget,
  TopologyTargetClaims,
  clusterTargets,
  connectionOfStateKey,
  isTopologyStateKeyOf,
  normalizeIp,
  sentinelTargets,
  splitHostPort,
  topologyStateKey,
  withHeldTargets,
} from './topology-targets';
import { ReadRotation } from './read-rotation';
import {
  ReplicaSample,
  ReplicaView,
  UNREACHABLE_REPLICA,
  describeReplicaView,
  replicaCaughtUp,
  replicaReadings,
  sampleReplicaView,
} from './replica-cross-check';
import {
  CONTROL_PLANE_CORROBORATING_METRICS,
  ControlPlaneState,
  SATURATION_CORROBORATION_WINDOW_MS,
  acknowledgeSaturationFinding,
  controlPlaneSaturationRearm,
  createControlPlaneSaturationEvent,
  createControlPlaneState,
  evaluateControlPlaneSaturation,
  isControlPlaneSaturationEvent,
} from './control-plane-saturation-detector';
import {
  LOAD_CRIT_FRACTION,
  LOAD_WARN_FRACTION,
  LoadSaturationState,
  acknowledgeLoadSaturationFinding,
  loadSaturationRearm,
  createLoadSaturationState,
  evaluateLoadSaturation,
} from './load-saturation-detector';
import {
  RETRY_AMP_CMDS_PER_CLIENT_RATIO,
  RETRY_AMP_LATENCY_VERDICT_TTL_MS,
  RETRY_AMP_SATURATION_HOLD_MS,
  RETRY_AMP_HELD_SATURATION_METRICS,
  RETRY_AMP_STRESS_HOLD_MS,
  RETRY_AMP_STRESS_METRICS,
  RETRY_AMP_WINDOW_MS,
  RetryAmplificationFinding,
  RetryAmplificationState,
  createRetryAmplificationState,
  evaluateRetryAmplification,
  RetryAmplificationStatus,
  describeRetryAmplificationState,
  latestEpisodeStart,
  precedingEpisodeEnd,
  openEpisodeStart,
  retryAmplificationRearm,
  observePushCadence,
  retryAmplificationMaxPollGap,
} from './retry-amplification-detector';
import {
  ClientCommandSnapshot,
  RetryAmplificationContributor,
  describeRetryAmplificationContributors,
  NODE_ATTRIBUTION_UNAVAILABLE,
  attributionSpanMinutes,
  describeAttributionSpan,
  fitAttributionSpan,
  pushClientSnapshot,
  rankRetryAmplificationContributors,
  estimateNewConnections,
  latestCaptureGroups,
  newConnectionsBetween,
  selectClientSnapshots,
  hasRatePair,
  readClientCommandCounts,
  RETRY_AMP_MAX_ATTRIBUTION_SPAN_MS,
  RETRY_AMP_MAX_BASELINE_SCALE,
  RETRY_AMP_MAX_CAPTURE_ROWS,
} from './retry-amplification-attribution';
import {
  LargeReplyEntry,
  detectLargeReplyPressure,
  largeReplyPressureSignature,
} from './large-reply-pressure-detector';
import {
  DEFAULT_SPIKE_CONFIG,
  DetectorConfigMap,
  DETECTOR_DEFAULTS,
  MetricType as ApiMetricType,
  resolveDetectorConfig,
  toSpikeDetectorConfig,
} from '@app/anomaly/anomaly.types';
import {
  MetricType,
  METRICS_HANDLED_OUTSIDE_EXTRACTOR,
  COUNTER_RATE_METRICS,
  KEY_SCAN_TRAFFIC_METRICS,
  COUNTER_RATE_MIN_PER_SEC,
  AnomalyEvent,
  FleetEventFilter,
  CorrelatedAnomalyGroup,
  AnomalySeverity,
  AnomalyType,
  AnomalyPattern,
  BufferStats,
  AnomalySummary,
  FanoutCoverage,
  FanoutCoverageReason,
  SpikeDetectorConfig,
  AnomalyEventSink,
  RecommendationValue,
  MetricSample,
  ANOMALY_WEBHOOK_SINK,
  AnomalyWebhookSink,
  ServedAnomalyEvent,
  ServedCorrelatedAnomalyGroup,
  isRetryTrigger,
} from './types';

/** A topology the fan-out does not dial, and how many of its primaries that leaves unchecked. */
interface RaftLateMember {
  event: AnomalyEvent;
  ctx: ConnectionContext;
  rows: string[];
}

interface FanoutGap {
  reason: FanoutCoverageReason;
  notDialed: number;
}

type FanoutCount = 'checked' | 'unreachable' | 'authFailed' | 'skipped' | 'notDialed';
type SlotMigrationState = 'running' | 'none' | 'unknown';

interface HotShardKeyEntry {
  detail: HotShardKeyDetail;
  hashTags: DatedHashTags;
  checkedAt: number;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Coverage as recorded; its age and staleness are worked out when it is read. */
type StoredFanoutCoverage = Omit<FanoutCoverage, 'ageMs' | 'stale'>;
type NodeClient = Awaited<ReturnType<ClusterDiscoveryService['getNodeConnection']>>;

const EMPTY_FANOUT: Readonly<Record<FanoutCount, number>> = {
  checked: 0,
  unreachable: 0,
  authFailed: 0,
  skipped: 0,
  notDialed: 0,
};

interface MetricExtractor {
  (info: Record<string, string>): number | null;
}

interface PersistenceChildTrack {
  startedAt: number;
  lastProcessed: number;
  lastAdvanceTs: number;
  lastElapsedSec: number;
  warnedLong: boolean;
  reportedStall: boolean;
}

interface ConnectionPersistenceState {
  rdb?: PersistenceChildTrack;
  aof?: PersistenceChildTrack;
  // Latch so a persisting error status fires once, re-armed by a later ok.
  rdbErrorReported?: boolean;
  aofErrorReported?: boolean;
}

const INCIDENT_REBUILD_INTERVAL_MS = 30_000;
const FLEET_MEMBER_PAGE_SIZE = 500;
const MB = 1024 * 1024;

function movesSlots(node: ClusterNode | undefined): boolean {
  return (node?.migratingSlots?.length ?? 0) + (node?.importingSlots?.length ?? 0) > 0;
}

/**
 * Whole MB at 10 MB and above. Below that, one decimal, so a 0.6 MB backlog
 * does not display as the same integer as its target.
 */
function megabytes(bytes: number, up: boolean): number {
  const mb = bytes / MB;
  const scale = mb > 0 && mb < 10 ? 10 : 1;
  const scaled = mb * scale;
  const rounded = up ? Math.ceil(scaled - 1e-9) : Math.round(scaled);
  return rounded / scale;
}

/** Twice the observed buffer, so that burst sits at 50% of the limit. */
function outputBufferValues(
  limit: { hardBytes: number; softBytes: number; softSeconds: number },
  omem: number,
  kind: string,
): RecommendationValue[] | undefined {
  if (kind !== 'hard-approach' && kind !== 'soft-sustained') return undefined;
  const target = megabytes(2 * omem, true);
  const value = (setting: string, bytes: number): RecommendationValue => ({
    setting,
    current: megabytes(bytes, false),
    target,
    unit: 'MB',
  });
  const values: RecommendationValue[] = [];
  if (kind === 'hard-approach' && limit.hardBytes > 0) {
    values.push(value('client-output-buffer-limit replica hard', limit.hardBytes));
  }
  const softApplies =
    limit.softSeconds > 0 && limit.softBytes > 0 && omem >= limit.softBytes * COB_WARN_RATIO;
  if (softApplies && (kind === 'soft-sustained' || kind === 'hard-approach')) {
    values.push(value('client-output-buffer-limit replica soft', limit.softBytes));
  }
  return values.length > 0 ? values : undefined;
}

const SEED_RETRY_BASE_MS = 30_000;
const SEED_RETRY_MAX_MS = 5 * 60_000;
const OPEN_EVENTS_MAX_RETRY_MS = 60_000;
const GUARD_EVENT_SAVE_ATTEMPTS = 3;
const GUARD_EVENT_SAVE_RETRY_MS = 500;
/** How often the polls read the write stream of a watched node, and how long after its last use. */
const WRITE_STREAM_POLL_MS = 10_000;
const WRITE_STREAM_WATCH_MS = 10 * 60_000;

const ADOPTED_METRICS: MetricType[] = [
  MetricType.CLIENT_SATURATION,
  MetricType.BACKLOG_COVERAGE_RISK,
  MetricType.RESYNC_ESCALATION,
  MetricType.RESHARD_SHARD_SKEW,
  MetricType.HOT_SHARD,
  MetricType.TOPOLOGY_DIVERGENCE,
  MetricType.PARTIAL_MEMBERSHIP,
  MetricType.REPLICA_SLOT_STATE,
  MetricType.RAFT_HEALTH,
  MetricType.SLOT_MIGRATION,
  MetricType.SLOT_MIGRATION_STUCK,
  MetricType.PRIMARY_WITHOUT_REPLICAS,
];

const SLOT_MIGRATION_IDLE_CHECK_MS = 30_000;
const SLOT_MIGRATION_BUSY_CHECK_MS = 5_000;
const SLOT_MIGRATION_DIAL_RETRY_MS = 10 * 60_000;
const SLOT_MIGRATION_DIAL_MISS_MS = 60_000;
const STUCK_SLOT_MIGRATION_KEY = 'stuck:';
/** The dedupeKey prefix of an empty primary's cluster_topology event; the signature follows it. */
const EMPTY_SHARD_PRIMARY_KEY = 'empty-primary:';

/** A shard no connection has observed for this long has its open events closed. */
const PRIMARY_REPLICA_UNOBSERVED_MS = 5 * 60_000;

/** An open primary_without_replicas event and the connection it is stored under. */
interface PrimaryReplicaEvent {
  id: string;
  connectionId: string;
  level: 'warning' | 'critical';
}

const NODE_ADOPTED_METRICS: MetricType[] = [MetricType.FORK_MEMORY_RISK, MetricType.REPL_BUFFER_PRESSURE];

interface PendingNodeEvents {
  backlog: StoredAnomalyEvent[];
  resync: StoredAnomalyEvent[];
  fork: StoredAnomalyEvent[];
  cob: StoredAnomalyEvent[];
}

interface TopologyEventStore {
  firstSeen: Map<string, Map<string, number>>;
  active: Map<string, Set<string>>;
  eventIds: Map<string, Map<string, string>>;
  closedByHand: Map<string, Set<string>>;
}

interface FanoutSocket {
  stalled: boolean;
}

interface SeedBackoff {
  failures: number;
  retryAt: number;
}

// A primary whose replica output buffer is held at the limit, for config_tune.
export interface CobHeld {
  nodeAddr: string;
  since: number;
  // The last poll that saw the pressure.
  lastAt: number;
  // Polls in the hold that saw a pressured replica cut off: it vanished while sync_full rose.
  cutOffs: number;
  limit: { hard: number; soft: number; seconds: number };
}

// A primary whose last snapshot failed, for bgsave_retry: with save points set and
// stop-writes-on-bgsave-error on, it refuses every write until a snapshot succeeds.
export interface FailedSnapshotHeld {
  nodeAddr: string;
  // The first poll that read rdb_last_bgsave_status:err, and the latest.
  since: number;
  lastAt: number;
}

// A failed snapshot not read again for this long holds nothing.
export const FAILED_SNAPSHOT_SEEN_MS = 5 * 60_000;

// A node whose allocator holds much more memory than its live data, for config_tune's
// activedefrag: jemalloc's own fragmentation, which active defrag acts on, not the RSS ratio,
// which also counts memory the allocator does not own.
export interface FragmentedHeld {
  nodeAddr: string;
  // The first read that saw it, and the latest.
  since: number;
  lastAt: number;
  ratio: number;
  fragBytes: number;
  usedMemory: number;
  rss: number;
  allocator: string;
}

export const FRAGMENTED_RATIO_MIN = 1.5;
// Under this much a node is left alone: active defrag itself ignores less than 100 MB.
export const FRAGMENTED_BYTES_MIN = 256 * 1024 * 1024;
// A node not read again for this long holds nothing; a node in a fan-out sweep may wait a few
// polls between reads.
export const FRAGMENTED_SEEN_MS = 10 * 60_000;
// A CRITICAL CPU or load event counts for cpuCritical this long: nothing resolves those events
// when the load passes.
export const CPU_CRITICAL_RECENT_MS = 10 * 60_000;

// In the loop config_tune is for, the server cuts the replica off and it comes back for a new
// full sync, which can take minutes: pressure seen again within this long still counts as one
// hold.
export const COB_HOLD_GAP_MS = 5 * 60_000;
// Once a hold has seen a cut-off, the gap may be this long instead: on a large primary one fork
// and RDB transfer can take longer than COB_HOLD_GAP_MS, and the pressure only shows again near
// the end of each sync.
export const COB_LOOP_GAP_MS = 15 * 60_000;

function cobHoldGap(held: CobHeld): number {
  return held.cutOffs > 0 ? COB_LOOP_GAP_MS : COB_HOLD_GAP_MS;
}

// Commands whose replies keep crossing commandlog-reply-larger-than on a node, for config_tune.
export interface LargeReplyHeld {
  nodeAddr: string;
  // The threshold the replies were judged against, in bytes.
  thresholdBytes: number;
  // The largest of those replies, in bytes.
  worstBytes: number;
  commands: string[];
  // The poll that last saw them.
  at: number;
}

// Connections a node refused at maxclients, for config_tune.
export interface ClientRefusalHeld {
  nodeAddr: string;
  // The maxclients they were refused at.
  maxClients: number;
  // New refusals counted since the first poll that saw some, while they keep coming.
  refused: number;
  // The last poll that saw new refusals.
  lastAt: number;
}

// A primary whose replication backlog covers too few seconds of writes, for config_tune.
export interface BacklogHeld {
  nodeAddr: string;
  level: 'warning' | 'critical';
  // The first poll of this hold at warning or above, against this backlog size.
  since: number;
  // The last poll that read the coverage short.
  lastAt: number;
  coverageSec: number;
  bytesPerSecEwma: number;
  // The highest write rate read in the hold, in bytes per second.
  bytesPerSecPeak: number;
  // The repl-backlog-size the coverage was judged against, in bytes.
  replBacklogSize: number;
}

// A backlog hold counts for config_tune only while polls keep reading it.
export const BACKLOG_HELD_MS = 5 * 60_000;

// Refusals at maxclients count for config_tune for this long after the last ones were seen.
export const CLIENT_REFUSAL_HOLD_MS = 60 * 60_000;
// A large-reply finding counts for config_tune only while polls keep reading it.
export const LARGE_REPLY_HELD_MS = 5 * 60_000;
// config_tune counts only large replies logged this recently: the log keeps old entries until
// newer ones push them out, so a burst long past would otherwise read as a hot command.
export const LARGE_REPLY_RECENT_MS = 60 * 60_000;

interface LegacyReplicaSlotEvent {
  id: string;
  message: string;
}

interface CachedFiring {
  event: AnomalyEvent | null;
  expiresAt: number;
}

interface IncidentCutoffs {
  anchored: Set<string>;
  earlier: Map<string, number>;
}

interface IncidentWindow {
  events: AnomalyEvent[];
  boundaries: StoredIncidentBoundary[];
  loadedThrough: number;
  openEnded: boolean;
}

interface CobReads {
  limit(): Promise<string | null>;
  replicas(): Promise<ReplicaObservation[]>;
}

interface TrackedResyncEvent {
  id: string;
  addr: string | null;
  since: number;
}

interface LastHourGroup extends Pick<CorrelatedAnomalyGroup, 'timestamp' | 'pattern' | 'severity'> {
  // The connection the group is stored under (its first member's), or
  // NO_CONNECTION_ID. A group is counted once, under this connection only.
  connectionId: string;
}

const INCIDENT_HISTORY_PAGE_SIZE = 5_000;
const MAX_SCANNED_CALLER_EVENTS = 50_000;
const HISTORY_CAP_WARN_EVERY_MS = 60_000;
const NEXT_FIRING_CONCURRENCY = 5;
const NEXT_FIRING_TTL_MS = 5 * 60_000;
const NEXT_FIRING_CACHE_SIZE = 2_000;
const NEXT_FIRING_BUDGET_MS = 10_000;
const NEXT_FIRING_BUDGET_EXHAUSTED = 'lookup budget exhausted';
const NEXT_FIRING_MIN_REMAINING_MS = 250;
const NEXT_FIRING_MAX_OUTSTANDING = 5;
const MAX_INCIDENT_LOOKBACK_MS = INCIDENT_LOOKBACK_MS;

interface IncidentScanCut {
  cutAt: number | null;
}

interface CountedPlacementIncident {
  startedAt: number;
  lastEventAt: number;
  anomalyIds: string[];
  openIds: string[];
  signalIds: string[];
  incident: PlacementGateIncident;
}

type IncidentReadMode = false | IncidentScanCut;

interface PlacementHistoryGap {
  from: number;
  to: number;
}

interface PlacementIncidentMemory {
  since: number | null;
  historyGap: PlacementHistoryGap | null;
  readAt: number;
  scope: string[];
  counted: CountedPlacementIncident[];
  firings: PlacementGateSignal[];
  // Set once every level firing back to the day has been seen. Later reads
  // keep those openings and look for rows saved since levelScannedTo, until a
  // capped scan opens a hole.
  levelCoveredFrom: number | null;
  // App time of the last read that saw every save through the day. The next
  // read asks for rows inserted after this, with a little slack.
  levelScannedTo: number | null;
}

// sustainMinutes cannot be set longer than a day. A firing has to stay
// visible for that long, including after it recovers and after the incident
// list has stopped carrying it.
const PLACEMENT_LEVEL_REMEMBER_MS = 24 * 60 * 60_000;
// Slack on the save-time cursor. A resolved save can stay queued for a day
// (OUTBOX_CLOSE_MAX_AGE_MS), so the cursor is when the row was inserted, not
// its timestamp. This only covers clock skew between the monitor and storage
// and a page that was still being written.
const PLACEMENT_LEVEL_LATE_MS = 5 * 60_000;

type PlacementUnresolvedEvent = (StoredAnomalyEvent | AnomalyEvent) & { connectionId: string };

interface PlacementSignalSource {
  metricType: string;
  connectionId: string;
  timestamp: number;
  node?: { nodeId: string } | null;
  nodeAddr?: string | null;
  replicaAddr?: string | null;
}

function withoutRecoveredClusterState<
  T extends { metricType: string; value?: number; timestamp: number },
>(events: readonly T[]): T[] {
  const recoveredAt = Math.max(
    Number.NEGATIVE_INFINITY,
    ...events
      .filter((event) => event.metricType === MetricType.CLUSTER_STATE && event.value === 1)
      .map((event) => event.timestamp),
  );
  return events.filter(
    (event) =>
      event.metricType !== MetricType.CLUSTER_STATE ||
      (event.value !== 1 && event.timestamp > recoveredAt),
  );
}
const MAX_INCIDENT_EVENTS_PER_CONNECTION = 200;
const RETRY_AMP_ATTRIBUTION_TIMEOUT_MS = 5_000;
const CORRELATION_ID_CHUNK_SIZE = 500;
const OPEN_INCIDENT_STATUSES: ReadonlySet<string> = new Set(['active', 'recovering', 'degraded']);
const INCIDENT_GAUGE_MAX_FAILURES = 3;
const DIVERGENCE_LEVEL_GAUGE = { none: 0, warning: 1, critical: 2 } as const;
const RETRY_STATE_GAUGE = { none: 0, candidate: 1, amplifying: 2 } as const;
const ANOMALY_ANNOUNCE_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_CORRELATED_GROUP_RESULTS = 1_000;
const MAX_CORRELATED_MEMBER_ROWS = 10_000;
const CLIENT_SNAPSHOT_MIN_GAP_MS = RETRY_AMP_WINDOW_MS / 2;
const DEFAULT_CORRELATED_GROUP_RESULTS = 50;
const POSTGRES_DATA_EXCEPTION_CLASS = '22';

function isPostgresDataException(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith(POSTGRES_DATA_EXCEPTION_CLASS);
}

interface RetryAmplificationClientHistory {
  snapshots: ClientCommandSnapshot[];
  readAt: number | null;
  runId: string | undefined;
}

interface RetryAmplificationReport {
  ctx: ConnectionContext;
  key: string;
  nodeAddr: string | undefined;
  node: ClusterNodeRef | undefined;
  state: RetryAmplificationState;
  finding: RetryAmplificationFinding;
  clientSnapshots: ClientCommandSnapshot[];
  attributionStart: number;
  closedAt: number | undefined;
  notBefore: number | null;
  timestamp: number;
  rearm: () => void;
}

export type NodeCommandCall =
  | { status: 'replied'; reply: unknown }
  | { status: 'not_sent'; message: string }
  | { status: 'reply_error'; message: string }
  | { status: 'maybe_sent'; message: string };

// CONFIG is renamed away on managed services and can be denied by ACL: the
// reply says so, unlike a timeout or a dropped connection.
function isConfigRefusal(error: unknown): boolean {
  return /unknown command|NOPERM|not allowed/i.test(error instanceof Error ? error.message : String(error));
}

@Injectable()
export class AnomalyService
  extends MultiConnectionPoller
  implements OnModuleInit, AnomalyEventSink, SlotMovePort
{
  protected readonly logger = new Logger(AnomalyService.name);

  // Per-connection state: connectionId -> metricType -> buffer/detector
  private buffers = new Map<string, Map<MetricType, MetricBuffer>>();
  private detectors = new Map<string, Map<MetricType, SpikeDetector>>();
  private correlator: Correlator;

  private recentAnomalies: AnomalyEvent[] = [];
  private readonly incidentEvents = new Map<string, AnomalyEvent[]>();
  private readonly incidentEventsById = new Map<string, AnomalyEvent>();
  private readonly incidentEventsDroppedThrough = new Map<string, number>();
  private readonly incidentEventsDroppedSpans = new Map<string, DroppedSpan[]>();
  private recentGroups: CorrelatedAnomalyGroup[] = [];
  private readonly unsavedGroups = new Map<
    string,
    { group: StoredCorrelatedGroup; connectionId: string }
  >();
  private readonly incidentTimelineBuilder = new IncidentTimelineBuilder(
    {},
    (connectionId) => this.correlationScopeOf(connectionId),
    getSequenceRules,
  );
  private liveIncidents: IncidentTimeline[] = [];
  private readonly sequenceGroupedAnomalies = new Map<string, number>();
  private sequenceDedupeSeed: Promise<boolean> | null = null;
  private incidentBoundarySeed: Promise<boolean> | null = null;
  private readonly sequenceDedupeBackoff: SeedBackoff = { failures: 0, retryAt: 0 };
  private readonly incidentBoundaryBackoff: SeedBackoff = { failures: 0, retryAt: 0 };
  private scopeSeeds: Map<string, string> | null = null;
  private liveBoundaries: IncidentBoundary[] = [];
  private incidentsDirty = true;
  private liveEventsById = new Map<string, AnomalyEvent>();
  private incidentsBuiltAt = 0;
  private sequenceDedupeSeedFailedAt: number | null = null;
  private readonly observedRecoveries = new Map<string, number>();
  private readonly observedOpenThrough = new Map<string, number>();
  private lastHourGroups: LastHourGroup[] = [];
  private lastSlowlogId = new Map<string, number>();
  // Previous lifetime rejected_connections counter per connection, so we can feed
  // the per-poll DELTA (new refusals) to the detector rather than the ever-growing
  // counter — otherwise a single historical maxclients hit would alert forever.
  private lastRejectedConnections = new Map<string, number>();
  // Last total_connections_received reading and the derived churn sample per
  // connection; the sample is exposed for other detectors to read.
  private lastChurnReading = new Map<string, ConnectionChurnReading>();
  private nextEventSequence = 0;
  private churnPerOpBuffers = new Map<string, MetricBuffer>();
  private connectionChurnSamples = new Map<string, ConnectionChurnSample>();
  // Previous lifetime evicted_clients counter per connection — same DELTA reasoning
  // as rejected_connections; `clientEvictionLimit` caches the maxmemory-clients
  // config value (fetched once) so the alert can say whether eviction is even
  // enabled and contextualise justified-vs-over-aggressive (valkey#4151).
  private lastEvictedClients = new Map<string, number>();
  private lastErrorReplies = new Map<string, { value: number; timestamp: number }>();
  private lastErrorstatCounts = new Map<string, { counts: Map<string, number>; timestamp: number }>();
  // Last reading of each lifetime INFO counter in COUNTER_RATE_METRICS, per
  // connection, so the extractor loop can feed a per-second rate instead.
  private lastCounterReadings = new Map<
    string,
    Map<MetricType, { value: number; timestamp: number; runId?: string }>
  >();
  private clientEvictionLimit = new Map<string, string>();
  // Last-logged count of unreachable replicas in the slot-state fan-out, per
  // connection — so the degraded-detection warning is emitted only on a change,
  // not every ~1s poll.
  private replicaFanoutUnreachable = new Map<string, number>();
  private readonly replicaSlotRotation = new ReadRotation();
  private replicaSlotUnreachable = new Map<string, Set<string>>();
  private legacyReplicaSlotRead = new Map<string, Set<string>>();
  private lastReplicationRole = new Map<string, number>();
  private lastClusterState = new Map<string, string>();
  private clusterStateChangedAt = new Map<string, number>();
  private lastPersistenceState = new Map<string, ConnectionPersistenceState>();
  // Per-cluster set of alerted empty-primary signatures (valkey#2261), so each
  // empty primary is alerted once rather than on every poll tick.
  private activeTopologyConflicts = new Map<string, Set<string>>();
  // The empty primaries of the latest read, by signature, for the action that fixes them, and
  // when each was first seen.
  private emptyShardPrimaryFindings = new Map<string, Map<string, EmptyShardPrimary>>();
  private emptyShardPrimaryFirstSeen = new Map<string, Map<string, number>>();
  // The open event of each empty primary, by signature, so it closes once the node is fixed.
  private emptyShardPrimaryEventIds = new Map<string, Map<string, string>>();
  // Open empty primary events picked up after a restart, by the connection they are stored under
  // and signature, until the reader of their cluster takes them over.
  private adoptedEmptyShardPrimaryEvents = new Map<string, Map<string, string>>();
  // The connection each tracked empty primary event is stored under.
  private emptyShardPrimaryEventOwners = new Map<string, string>();
  // Stuck-replica (valkey#2090) state. `firstSeen` records when a given orphaned
  // (replica, primary) pair was first observed so we can require it to persist —
  // a brief orphaned window is normal during a healthy failover. `active` dedupes
  // the alert once the persistence gate has fired.
  private stuckReplicaFirstSeen = new Map<string, Map<string, number>>();
  private activeStuckReplicas = new Map<string, Set<string>>();
  private reshardSnapshot = new Map<string, ReshardShardSnapshot>();
  private readonly connectionClusterKeys = new Map<string, string>();
  private readonly clusterScopes = new Map<string, string>();
  private readonly clusterScopeReadAt = new Map<string, number>();
  private readonly clusterScopesLeft = new Map<string, string>();
  private clusterScopeMoves = 0;
  private readonly mergedScopeState = new WeakMap<object, object>();
  private stopFollowingClusterJoins: (() => void) | undefined;
  private readonly replicaSlotEventOwners = new Map<string, Map<string, string>>();
  private readonly unmergedSlotEvents = new Set<string>();
  private readonly slotEventsLoaded = new Set<string>();
  private readonly slotEventsTakenWhole = new Set<string>();
  private readonly clusterKeyByNode = new Map<string, string>();
  private readonly clusterViews = new Map<string, ReadonlySet<string>>();
  private readonly clusterNodeViews = new ClusterNodeViews();
  private readonly ownTopologyScopes = new Map<string, TopologyScope>();
  private readonly ownLineReads = new Map<
    string,
    { role: string; movesSlots: boolean; sawMoveAhead: boolean }
  >();
  private readonly ownReplicaShards = new Map<string, string>();
  private reshardSkewFirstSeen = new Map<string, Map<string, number>>();
  private activeReshardSkews = new Map<string, Set<string>>();
  private reshardSkewEventIds = new Map<string, Map<string, string>>();
  private reshardSkewReads = new Map<string, Map<string, { readAt: number; reads: number }>>();
  private reshardWriteP99 = new Map<string, { readAt: number; value: number | null }>();
  private reshardThinViewLogged = new Set<string>();
  private reshardWatchedSince = new Map<string, number>();
  private reshardMissedReads = new Set<string>();
  private reshardNodeSelves = new Map<string, { self: ClusterNode; readAt: number }>();
  private readonly topologyDivergence = new TopologyDivergenceMonitor();
  private readonly topologyDivergenceSettings: {
    enabled: boolean;
    nodesPerZone: number;
    randomNodes: number;
    minRounds: number;
    intervalMs: number;
  };
  private topologyDivergenceEventOwners = new Map<string, string>();
  private topologyDivergenceEventSeverity = new Map<string, AnomalySeverity>();
  private topologyDivergenceEventAt = new Map<string, number>();
  private topologyDivergenceOpen = new Map<string, Map<string, OpenDivergence>>();
  private partialMembershipOpen = new Map<string, Map<string, OpenDivergence<PartialMembership>>>();
  private partialMembershipRounds = new Map<string, PartialMembershipRound>();
  private readonly topologyEventStores: Record<'divergence' | 'partial', TopologyEventStore> = {
    divergence: { firstSeen: new Map(), active: new Map(), eventIds: new Map(), closedByHand: new Map() },
    partial: { firstSeen: new Map(), active: new Map(), eventIds: new Map(), closedByHand: new Map() },
  };
  private readonly allTopologyEventStores = Object.values(this.topologyEventStores);
  private topologyDivergenceAnchors = new Map<string, string>();
  private topologyDivergenceNodeTimeouts = new Map<string, { ms: number; readAt: number }>();
  private topologyDivergenceSettledSlots = new Map<string, Set<string>>();
  private readonly topologyFullChecks = new TopologyFullChecks();
  private readonly topologyFullCheckOwners = new Map<string, string>();
  private hotShardFirstSeen = new Map<string, Map<string, number>>();
  private activeHotShards = new Map<string, Set<string>>();
  private hotShardEventIds = new Map<string, Map<string, string>>();
  private hotShardSampleAt = new Map<string, number>();
  private hotShardJudgedAt = new Map<string, number>();
  private hotShardDetails = new Map<string, Map<string, HotShardDetail>>();
  private hotShardSince = new Map<string, Map<string, number>>();
  private hotShardRebalance = new Map<
    string,
    Map<string, { verdict: RebalanceVerdict; computedAt: number; ownership: string }>
  >();
  private rebalancePolicyResolver: ((seedId: string) => Promise<RebalancePolicy>) | null = null;
  private rebalancePolicyWarned = new Map<string, string>();
  private historyCapWarnedAt = new Map<string, number>();
  private placementIncidentReads = new Map<string, PlacementIncidentMemory>();
  private placementIncidentsReading = new Map<string, Promise<PlacementIncidentsRead>>();
  private placementUnresolvedReading = new Map<string, Promise<PlacementUnresolvedEvent[]>>();
  private clusterNodesObserver:
    | ((connectionId: string, nodes: readonly ClusterNode[], at: number) => void)
    | null = null;
  private slotMoveFollower: SlotMoveFollower | null = null;
  private failuresHeldForCancel = new Map<string, SlotMigrationFinding[]>();
  private slotMigrationReadOnPoll = new Map<
    string,
    { timestamp: number; report: SlotMigrationReport }
  >();
  private refusedRebalancePlans = new WeakMap<RebalancePlan, RebalanceExecutionBlocker>();
  private hotShardKeys = new Map<string, Map<string, HotShardKeyEntry>>();
  private hotKeyNoteLogged = new Map<string, string>();
  // Full-resync failure loop (valkey#1836): per-connection window/cycle state
  // folded from INFO replication on the polled replica itself.
  private resyncLoopState = new Map<string, ResyncLoopState>();
  // Hostname-staleness (valkey#304) state, same discipline as stuck-replica:
  // `firstSeen` gates on persistence so a transient gossip-convergence window
  // (a node just joined/restarted, or is mid-rollout of
  // cluster-announce-hostname) doesn't alert, `active` dedupes once the gate
  // has fired.
  private hostnameStalenessFirstSeen = new Map<string, Map<string, number>>();
  private readonly failureDomainEnabled: boolean;
  private failureDomainFirstSeen = new Map<string, Map<string, number>>();
  private activeFailureDomains = new Map<string, Set<string>>();
  private failureDomainEventIds = new Map<string, Map<string, string>>();
  /** Per cluster scope: event id → the connection the event is filed under. */
  private failureDomainEventOwners = new Map<string, Map<string, string>>();
  /** Per cluster scope: event id → the message the event was raised with, to see its advice change. */
  private failureDomainEventMessages = new Map<string, Map<string, string>>();
  /** Per cluster scope: the connections whose open events were read from storage since the monitor started. */
  private failureDomainAdopted = new Map<string, Set<string>>();
  /** Per cluster scope: true once a read gave every node a zone. */
  private failureDomainZonesSeen = new Map<string, boolean>();
  private activeHostnameStaleness = new Map<string, Set<string>>();
  // Ghost-membership (valkey#1757) state, same discipline as stuck-replica:
  // `firstSeen` gates on persistence so a transient re-MEET/handshake window
  // doesn't alert, `active` dedupes the alert once the gate has fired.
  private ghostMemberFirstSeen = new Map<string, Map<string, number>>();
  private activeGhostMembers = new Map<string, Set<string>>();
  // The findings of the latest read, by signature, for the actions that fix them.
  private ghostMemberFindings = new Map<string, Map<string, GhostMember>>();
  // Ghost-membership Layer 2 (valkey#2788): per-connection CLUSTER NODES
  // membership history, the only way to see a FORGET-then-rejoin — no single
  // snapshot distinguishes a resurrected node from an ordinary member.
  private ghostHistories = new Map<string, GhostMembershipHistory>();
  private readonly ghostHistoryReaders = new Map<string, string>();
  // Connection-exhaustion / admin-lockout (valkey#3944) state: streak + last
  // level + last counters, one entry per connection.
  private clientLockoutState = new Map<string, ClientLockoutState>();
  // Auth-failure burst (valkey#334) state: per-address alert cooldown, plus the
  // last time the audit-store window was scanned for this connection.
  private authFailureState = new Map<string, AuthFailureState>();
  private authFailureLastScan = new Map<string, number>();
  // ACL drift (valkey#4355): this connection's last-known ACL fingerprint, the
  // shared snapshot the cross-node comparison runs over. Same "shared snapshot,
  // no fan-out" shape as configSnapshot.
  private aclSnapshot = new Map<
    string,
    {
      groupKey: string;
      clusterKey: string;
      name?: string;
      digest: string;
      userDigests: Record<string, string>;
    }
  >();
  private aclDriftRecheck = new Map<string, number>();
  // Group-level dedupe (a drift is a property of the GROUP, not a connection).
  private activeAclDriftSignatures = new Set<string>();
  private activeAclClusterDriftSignatures = new Set<string>();
  // Connections whose ACL read is currently denied — reported once, then held so
  // an unreadable ACL surface doesn't alert every poll.
  private aclUnverified = new Set<string>();
  // Earliest timestamp at which a denied ACL LIST may be retried, per connection.
  private aclDeniedUntil = new Map<string, number>();
  // Sentinel endpoint drift (valkey#2158) state: persistence gate + dedupe, plus
  // the last time the Sentinel view was probed for this connection.
  private sentinelDriftFirstSeen = new Map<string, Map<string, number>>();
  private activeSentinelDrifts = new Map<string, Set<string>>();
  private sentinelLastProbe = new Map<string, number>();
  // Sentinel loop-stall / TILT (valkey-sentinel-tilt-repro): per-connection episode
  // + RTT-window state, the persistence-gate maps, whether this connection was last
  // seen as a Sentinel (so a wedged INFO timeout can still be attributed to the
  // loop), and the most recent SENTINEL MASTERS view — shared with detectSentinel
  // Drift so the classifier can read `s_down` flags without a second fan-out.
  private sentinelLoopStallState = new Map<string, SentinelLoopStallState>();
  private sentinelLoopStallFirstSeen = new Map<string, Map<string, number>>();
  private activeSentinelLoopStalls = new Map<string, Set<string>>();
  private sentinelModeLast = new Map<string, boolean>();
  private sentinelMastersSnapshot = new Map<string, SentinelNodeInfo[]>();
  private sentinelReplicaAddrs = new Map<string, Set<string>>();
  private crossCheckDeadline = new Map<string, number | null>();
  private replicaReadsInFlight = new Set<string>();
  // Monitor-clock ms the masters snapshot above was last refreshed, and the value
  // the loop-stall misdirected streak last consumed. The snapshot refreshes on the
  // slow SENTINEL probe cadence (~15s), so the streak advances only when a NEW
  // snapshot arrives — a stale one must not drive the classification (see
  // evaluateLoopStall).
  private sentinelMastersSnapshotAt = new Map<string, number>();
  private sentinelMastersConsumedAt = new Map<string, number>();
  // Replica-slot-state (valkey#1664) state, same discipline as stuck-replica:
  // `firstSeen` gates on persistence so a transient reshard snapshot doesn't
  // alert, `active` dedupes once the gate has fired.
  // Last timestamp the (expensive) orphaned-slot probe actually ran per
  // connection — see ORPHANED_SLOT_KEYS_PROBE_INTERVAL_MS.
  private orphanedSlotLastProbe = new Map<string, number>();
  private replicaSlotFirstSeen = new Map<string, Map<string, number>>();
  private activeReplicaSlotAnomalies = new Map<string, Set<string>>();
  // The replica slot findings of the latest read, by signature, for the actions that fix them.
  private replicaSlotFindings = new Map<string, Map<string, ReplicaSlotAnomaly>>();
  // signature -> emitted event id, so a recovered condition can resolve exactly
  // its own event (clearing the activeOnly banner) instead of all of them.
  private replicaSlotEventIds = new Map<string, Map<string, string>>();
  // Orphaned-slot-keys (valkey#539) state, same discipline as stuck-replica:
  // `firstSeen` gates on persistence so a reshard window whose in-flight
  // markers fell between polls doesn't alert, `active` dedupes once fired.
  private orphanedSlotFirstSeen = new Map<string, Map<string, number>>();
  private slotMigrationWatch = new Map<string, SlotMigrationWatch>();
  private slotMigrationCheckedAt = new Map<string, number>();
  private slotMigrationOwnNodeUntil = new Map<string, number>();
  private slotMigrationDialMissSince = new Map<string, number>();
  private slotMigrationsListed = new Set<string>();
  private slotMigrationFirstSeen = new Map<string, Map<string, number>>();
  private activeSlotMigrations = new Map<string, Set<string>>();
  private slotMigrationEventIds = new Map<string, Map<string, string>>();
  private stuckSlotMigrationFirstSeen = new Map<string, Map<string, number>>();
  private activeStuckSlotMigrations = new Map<string, Set<string>>();
  private stuckSlotMigrationFindings = new Map<string, SlotMigrationFinding[]>();
  private stuckSlotMigrationEventIds = new Map<string, Map<string, string>>();
  private activeOrphanedSlots = new Map<string, Set<string>>();
  // Per-connection per-shard failover-churn windows (valkey#3996, gossip mode).
  private failoverChurnState = new Map<string, FailoverChurnStateMap>();
  // Primary without replicas (#714). Keyed by shard, NOT by connection: every
  // connection that observes a shard shares one state, so it raises one event
  // and a failover or a hand-over to another connection continues the same
  // episode. A cluster shard is keyed by cluster key + slot ranges, a primary
  // outside a cluster by its replication ID. `primaryReplicaPaths` holds the
  // state key each connection or fan-out address last used.
  private primaryReplicaState = new Map<string, ShardReplicaState>();
  private primaryReplicaNodeKeys = new WeakMap<ShardReplicaState, string>();
  private primaryReplicaEvents = new Map<string, PrimaryReplicaEvent[]>();
  private primaryReplicaPaths = new Map<string, string>();
  private readonly primaryReplicaConfig: PrimaryWithoutReplicasConfig;
  // Replication output-buffer pressure (valkey#3963): per-connection replica
  // hysteresis state, cached slave limit triplet with slow recheck, and the
  // last-seen sync_full counter for delta computation.
  private cobState = new Map<string, CobConnectionState>();
  // Primaries whose replica buffer is held at CRITICAL, or past the soft limit for its seconds,
  // by state key, with when that began: what config_tune raises the limit for.
  private cobHeld = new Map<string, CobHeld>();
  // Primaries whose last snapshot failed, by state key: what bgsave_retry retries.
  private failedSnapshotHeld = new Map<string, FailedSnapshotHeld>();
  // Nodes whose allocator fragmentation is past the thresholds, by state key: what config_tune
  // turns active defrag on for.
  private fragmentedHeld = new Map<string, FragmentedHeld>();
  // Per connection, for config_tune.
  private largeReplyHeld = new Map<string, LargeReplyHeld>();
  private clientRefusalHeld = new Map<string, ClientRefusalHeld>();
  // The last readable rejected_connections of each connection.
  private clientRejectedSeen = new Map<string, number>();
  // Fork-based-save COW/OOM memory-risk (valkey#3609): per-connection
  // escalation hysteresis for the live-COW and projected-next-fork advisories,
  // plus the last rdb_changes_since_last_save counter (+ its timestamp) so the
  // projected path is gated on a CURRENT write RATE rather than the raw
  // cumulative counter (which never resets on AOF-only deployments).
  private forkMemoryState = new Map<string, ForkMemoryState>();
  private forkMemLastChanges = new Map<string, { changes: number; ts: number }>();
  // Nodes with no known memory limit whose fork memory check is judged against the host's RAM
  // while maxmemory suggests a container with a lower limit.
  private forkMemoryOnSharedHost = new Map<string, true>();
  private replicationStream = new ReplicationStreamTracker();
  private backlogCoverage = new Map<string, BacklogCoverageState>();
  private backlogCoverageEventIds = new Map<string, string>();
  // Primaries whose backlog coverage is held at warning or above, by state key: what
  // config_tune raises repl-backlog-size for.
  private backlogHeld = new Map<string, BacklogHeld>();
  private staleBacklogEventIds = new Map<string, string[]>();
  private openEventsAdopted = new Set<string>();
  private readonly openEventsRetry = new Map<string, { at: number; delayMs: number }>();
  private adoptedReshardEventIds = new Map<string, string>();
  private adoptedNodeReshardEventIds = new Map<string, Map<string, string>>();
  private legacyReplicaSlotEvents = new Map<string, LegacyReplicaSlotEvent[]>();
  private resyncEscalationEvents = new Map<string, TrackedResyncEvent[]>();
  private resyncEscalation = new Map<string, ResyncEscalationState>();
  private pendingNodeOpenEvents = new Map<string, Map<string, PendingNodeEvents>>();
  private restoredCobLevel = new Map<string, RestoredCobLevels>();
  private registeredPrimaryReplids = new Map<string, { replid: string; seenAt: number }>();
  private readonly lastDivergencePrune = new Map<string, number>();
  private divergenceState = new Map<string, DivergenceConnectionState>();
  private divergenceOrphansSwept = new Set<string>();
  private divergenceOrphans = new Map<string, Map<string, OrphanedDivergence>>();
  private divergenceRetired = new Map<string, Set<string>>();
  private divergenceRetiredSwept = new Set<string>();
  private divergencePendingWindows = new Map<string, ClosedDivergenceWindow[]>();
  private divergenceRetiredWindowEnd = new Map<string, number>();
  private fanoutInFlight = new Set<string>();
  private openDivergenceReads = new Map<string, Promise<StoredAnomalyEvent[]>>();
  private topologyFanoutUnreachable = new Map<string, number>();
  private fanoutCoverage = new Map<string, StoredFanoutCoverage>();
  // Connections whose coverage went stale and whose gauges were withdrawn.
  private fanoutCoverageWithdrawn = new Set<string>();
  // Connections already told why their fan-out does not dial their primaries,
  // and the reason they were told; cleared once the gap closes so the notice
  // fires again if it reopens.
  private fanoutGapNoticed = new Map<string, FanoutCoverageReason>();
  // Connections already told that nothing dials their primaries because the
  // deployment has no cluster discovery. Kept apart from fanoutGapNoticed,
  // which a Sentinel poll re-arms every cycle its credentials are present.
  private fanoutUndialedNoticed = new Set<string>();
  // Sentinel connections whose latest SENTINEL MASTERS probe failed.
  private sentinelMastersFailed = new Set<string>();
  private readonly topologyTargetClaims = new TopologyTargetClaims();
  private topologyBackoff = new Map<string, { failures: number; until: number; auth?: boolean }>();
  private readonly fanoutRotation = new ReadRotation();
  private fanoutReadOk = new Set<string>();
  private fanoutSweepPolls = new Map<string, number>();
  private fanoutEveryPoll = new Map<string, { picked: Set<string>; steady: Set<string> }>();
  private removedConnectionSweeps = new Map<string, MetricType[]>();
  private readonly persistenceOutbox = new PersistenceOutbox((entry, reason) => {
    this.logger.warn(`Dropped pending ${entry.kind} of anomaly ${entry.id}: ${reason}`);
    if (entry.kind === 'save' && entry.anomaly.resolved) this.releaseLatch(entry.anomaly);
    if (entry.kind === 'resolve' && reason === 'expired') {
      this.keepRecentAnomalies((anomaly) => anomaly.id !== entry.id);
    }
  });
  private correlationTicking = false;
  private outboxDraining = false;
  private readonly anomalyContexts = new WeakMap<AnomalyEvent, ConnectionContext>();
  private readonly eventReaders = new WeakMap<ConnectionContext, string>();
  // Set on alerts one connection raises for its whole cluster: the other
  // connections, whose scoped webhooks must receive them too.
  private readonly clusterAlertAudiences = new WeakMap<AnomalyEvent, readonly string[]>();
  private readonly latchHolders = new Map<string, string>();
  private readonly anomalySaveHooks = new WeakMap<AnomalyEvent, (stored: StoredAnomalyEvent) => void>();
  private readonly lastPolledAt = new Map<string, number>();
  private pollingStartedAt?: number;
  private readonly spikeContexts = new WeakMap<AnomalyEvent, ConnectionContext>();
  private readonly spikeSaves = new WeakMap<AnomalyEvent, Promise<void>>();
  private readonly pendingSpikeSaves = new Set<Promise<void>>();
  private readonly fleetSpikes: FleetSpikeCollapser;
  private readonly saveTails = new Map<string, Promise<void>>();
  private readonly anomalyLatches = new WeakMap<AnomalyEvent, string>();
  private cobLimitCache = new Map<string, SlaveOutputBufferLimit>();
  private cobLimitRecheck = new Map<string, number>();
  private cobLastSyncFull = new Map<string, number>();
  private fanoutNodeEventIds = new Map<string, Map<string, string>>();
  // Non-dataset memory overhead (valkey#1792): per-connection hysteresis state
  // and the last-seen evicted_keys counter for computing the per-poll delta.
  private memoryOverheadState = new Map<string, MemoryOverheadState>();
  private memOverheadLastEvictedKeys = new Map<string, number>();
  // Control-plane saturation (valkey#3927): per-connection episode state and
  // the last connected_slaves count for replica-drop corroboration.
  private controlPlaneState = new Map<string, ControlPlaneState>();
  private cpSatLastConnectedSlaves = new Map<string, number>();
  // Event-loop load saturation (valkey#2055): per-connection hysteresis state
  // tracking the acknowledged level and the consecutive-poll counter that keeps
  // a momentary batch/burst from alerting.
  private loadSaturationState = new Map<string, LoadSaturationState>();
  private retryAmplificationState = new Map<string, RetryAmplificationState>();
  private retryAmplificationClients = new Map<string, RetryAmplificationClientHistory>();
  private readonly retryAmplificationReports = new Map<string, Promise<void>>();
  private recentAnomaliesByConnection = new Map<string, AnomalyEvent[]>();
  // The anomalies the Prometheus summary counts, keyed like the summary
  // (NO_CONNECTION_ID for connection-less events). Capped per connection and
  // in total; the total cap trims the connection with the most events, so a
  // noisy connection cannot push a quiet or down connection's last hour out
  // early the way it can in the shared recentAnomalies buffer.
  private summaryAnomalies = new Map<string, AnomalyEvent[]>();
  private summaryEventCount = 0;
  private retryAmplificationDispatched = new Map<
    string,
    { episodeStart: number; level: RetryAmplificationFinding['level'] }
  >();
  private retryAmplificationContributors = new Map<
    string,
    { episodeStart: number; contributors: RetryAmplificationContributor[] | null }
  >();
  // The episode whose attribution the capture row cap shortened, and the span
  // its newest attribution covered (noteAttributionCap).
  private retryAmplificationCapped = new Map<
    string,
    { episodeStart: number; coveredMs: number | null | undefined }
  >();
  private retryNodeChurnReadings = new Map<string, ConnectionChurnReading>();
  private latencyDegraded = new Map<string, { degraded: boolean; reportedAt: number }>();
  // Last-emitted client-saturation level per connection (connected_clients /
  // maxclients). Used for hysteresis: alert only when saturation escalates, not
  // on every poll, and re-arm once it drops back below the warning threshold.
  private clientSaturationLevel = new Map<string, 'none' | 'warning' | 'critical'>();
  private clientSaturationEventIds = new Map<string, string[]>();
  // Large-reply commandlog pressure (valkey#2926): per-connection set of active
  // offending-command signatures (dedupe, like activeTopologyConflicts), plus
  // the cached commandlog-reply-larger-than threshold with a slow recheck
  // countdown (same discipline as cobLimitCache/cobLimitRecheck) so a runtime
  // CONFIG SET is eventually picked up without a CONFIG GET on every poll.
  private activeLargeReplyOffenders = new Map<string, Set<string>>();
  private largeReplyThresholdCache = new Map<string, number>();
  private largeReplyThresholdRecheck = new Map<string, number>();
  // Raft (Cluster V2) health state. `raftPrevTerm` + `raftTermChanges` track the
  // election-term history to detect churn (repeated elections). The quorum-loss
  // "leaderless watch" opens when the node starts seeking a leader it cannot
  // elect: `raftLeaderlessSince` is the watch-start timestamp, `raftWatchCommit`
  // the commit index captured then (to detect whether a leader later made
  // progress), `raftLastSeeking` the last time the node was actually seeking (a
  // one-off blip stops updating it → the watch recovers; a real outage keeps
  // re-seeking → it doesn't).
  // `raftMode` remembers whether the connection is Raft so a transient CLUSTER
  // INFO failure can't make the gossip topology detectors fire in a Raft cluster.
  // `raftLeaderlessActive` marks a confirmed live outage for the connection. While
  // it holds, the detector keeps exactly one active CRITICAL raft_health event in
  // the authoritative incident feed (re-emitting if the previous one was
  // dismissed/removed, never duplicating one merely evicted from the in-memory
  // ring) and resolves every active one on recovery — so the panel's live-outage
  // pin tracks the real state, not whether an operator dismissed the banner. It
  // also gates the recovery-time storage query so healthy polls stay cheap.
  private raftPrevTerm = new Map<string, number>();
  private raftTermChanges = new Map<string, number[]>();
  private raftFlappingEventIds = new Map<string, string[]>();
  private raftLastElectionAt = new Map<string, number>();
  private raftLeaderlessSince = new Map<string, number>();
  private raftWatchCommit = new Map<string, number>();
  private raftLastSeeking = new Map<string, number>();
  private raftLeaderlessActive = new Map<string, boolean>();
  private raftMode = new Map<string, boolean>();
  private readonly raftObserved = new Set<string>();
  private readonly raftCloses = new Map<string, { connectionId: string; leaderId?: string }>();
  private readonly raftClosing = new Map<string, { depth: number; late: RaftLateMember[] }>();
  private readonly raftLeaderChecks = new Map<string, string>();
  private readonly dismissals = new Set<string>();
  private raftNodeTimeoutMs = new Map<string, number>();
  private raftNodeTimeoutRecheck = new Map<string, number>();
  private prevCpuByConnection = new Map<string, { sys: number; user: number; ts: number }>();
  private prevReplSnapshot = new Map<
    string,
    {
      role: 'master' | 'replica';
      replid: string; // master_replid
      offset: number; // master_repl_offset
      totalKeys: number; // sum of keys across db0..dbN from INFO keyspace
      uptimeSec: number; // uptime_in_seconds
      connectedSlaves: number; // connected_slaves
    }
  >();
  // Shared cross-connection snapshot for config-drift detection
  // (valkey-io/valkey#1193): each connection records its OWN curated config
  // subset + replication-group key every poll; detectConfigDrift scans this
  // map across ALL connections rather than fanning out live to sibling
  // nodes. Grouped by `master_replid` — shared by a primary and its attached
  // replicas (and, for a cluster shard, by that shard's primary + replicas).
  private configSnapshot = new Map<
    string,
    { groupKey: string; name: string; config: Record<string, string> }
  >();
  // Per-connection countdown gating how often the curated config allowlist is
  // actually re-read (see refreshConfigSnapshot). Same discipline as
  // cobLimitRecheck/largeReplyThresholdRecheck.
  private configDriftRecheck = new Map<string, number>();
  // Global (not per-connection) dedupe: a drift finding is a property of the
  // GROUP, not of whichever connection's poll happened to detect it.
  // Recomputed from the full snapshot on every call, so it self-heals if a
  // group member's snapshot lags a poll behind its peers.
  private activeConfigDriftSignatures = new Set<string>();
  private readonly maxRecentEvents = 1000;
  private readonly maxSummaryEvents = 10_000;
  private readonly maxRecentGroups = 100;

  private readonly metricExtractors: Map<MetricType, MetricExtractor>;
  // Persistence-child (BGSAVE / AOF rewrite) stall thresholds, in seconds.
  private readonly persistenceStallSec: number;
  private readonly persistenceWarnSec: number;
  private readonly persistenceCritSec: number;
  // Sentinel loop-stall RTT-proxy thresholds, resolved once at construction so
  // operators can tune them via env (defaults tie to sentinel_tilt_trigger).
  private readonly sentinelLoopStall: SentinelLoopStallThresholds;
  // Hard ceiling on a single INFO round-trip. The monitored client sets no
  // commandTimeout and MultiConnectionPoller holds `polling` until every
  // connection settles, so without this one frozen node would hang the poll for
  // ALL connections (see getInfoWithDeadline). Must sit above the TILT trigger
  // and the RTT thresholds so a merely-slow loop still records RTT samples rather
  // than reading as a full wedge.
  private readonly infoTimeoutMs: number;
  private detectorOverrides: DetectorConfigMap = {};
  private unsubscribeDetectorConfig: (() => void) | null = null;
  private readonly correlationIntervalMs = 5000;
  private correlationInterval: NodeJS.Timeout | null = null;
  private prometheusSummaryInterval: NodeJS.Timeout | null = null;

  constructor(
    connectionRegistry: ConnectionRegistry,
    @Inject('STORAGE_CLIENT')
    private readonly storage: StoragePort,
    private readonly configService: ConfigService,
    private readonly prometheusService: PrometheusService,
    private readonly settingsService: SettingsService,
    private readonly slowLogAnalytics: SlowLogAnalyticsService,
    private readonly commandLogAnalytics: CommandLogAnalyticsService,
    @Optional()
    @Inject(WEBHOOK_EVENTS_PRO_SERVICE)
    private readonly webhookEventsProService?: IWebhookEventsProService,
    @Optional()
    private readonly otelEvents?: OtelEventDispatcherService,
    // Optional so unit tests and minimal deployments still construct the service;
    // when absent, replica slot-state detection degrades to the connected node's
    // own CLUSTER NODES view (no per-node fan-out).
    @Optional()
    private readonly clusterDiscovery?: ClusterDiscoveryService,
    @Optional()
    @Inject(ANOMALY_WEBHOOK_SINK)
    private readonly anomalyWebhookSink?: AnomalyWebhookSink,
    @Optional()
    private readonly anomalySaved?: AnomalySavedBus,
    @Optional()
    private readonly clientListCache?: ClientListCache,
    @Optional()
    private readonly retentionPolicy?: RetentionPolicyService,
    @Optional()
    private readonly shardLoad?: ShardLoadService,
    @Optional()
    private readonly clusterMetrics?: ClusterMetricsService,
    @Optional()
    private readonly clusterIdentity?: ClusterIdentityService,
  ) {
    super(connectionRegistry);
    this.followClusterJoins();
    this.correlator = new Correlator(this.correlationIntervalMs, (anomaly) =>
      this.correlationScopeOf(anomaly.connectionId),
    );
    this.metricExtractors = this.initializeMetricExtractors();
    this.fleetSpikes = new FleetSpikeCollapser(
      {
        windowMs: this.numberEnv('ANOMALY_FLEET_WINDOW_MS', 10_000),
        minFraction: this.numberEnv('ANOMALY_FLEET_MIN_FRACTION', 0.5),
        minNodes: this.numberEnv('ANOMALY_FLEET_MIN_NODES', 3),
        holdMs: this.numberEnv('ANOMALY_FLEET_HOLD_MS', 300_000),
        outages: this.outagePolicies(),
      },
      {
        now: () => Date.now(),
        scopeOf: (connectionId) => this.correlationScopeOf(connectionId),
        registeredInScope: (scope) => this.nodesAmong(this.connectionsInScope(scope)),
        polledInScope: (scope, since) =>
          this.nodesAmong(
            this.connectionsInScope(scope).filter((id) => (this.lastPolledAt.get(id) ?? 0) >= since),
          ),
        pollIntervalMs: () => this.getIntervalMs(),
        floorOf: (metric) => this.resolveSpikeConfig(metric).minAbsoluteChange ?? 0,
        emit: (anomaly, notify, audience) => this.emitSpikeAnomaly(anomaly, notify, audience),
        nodeKeyOf: (connectionId) => this.nodeKeyOf(connectionId),
        update: (leader) => this.updateFleetLeader(leader),
        isLive: (connectionId) => this.isLiveConnection(connectionId),
      },
    );

    // Validated and defaulted by the Zod env schema (env.schema.ts), so a typo
    // fails startup instead of silently falling back here.
    this.persistenceStallSec = this.configService.get<number>('MONITOR_PERSISTENCE_STALL_SEC', 60);
    this.persistenceWarnSec = this.configService.get<number>('MONITOR_PERSISTENCE_WARN_SEC', 120);
    this.persistenceCritSec = this.configService.get<number>('MONITOR_PERSISTENCE_CRIT_SEC', 600);

    const d = DEFAULT_SENTINEL_LOOP_STALL_THRESHOLDS;
    this.sentinelLoopStall = {
      warnRttMs: this.numberEnv('SENTINEL_LOOP_STALL_WARN_MS', d.warnRttMs),
      highRttMs: this.numberEnv('SENTINEL_LOOP_STALL_HIGH_MS', d.highRttMs),
      rttWindow: this.numberEnv('SENTINEL_LOOP_STALL_WINDOW', d.rttWindow),
      rttMinBreaches: this.numberEnv('SENTINEL_LOOP_STALL_MIN_BREACHES', d.rttMinBreaches),
      misdirectedMinStreak: this.numberEnv(
        'SENTINEL_LOOP_STALL_MISDIRECTED_STREAK',
        d.misdirectedMinStreak,
      ),
    };
    this.infoTimeoutMs = this.numberEnv('ANOMALY_INFO_TIMEOUT_MS', 5000);

    const replicas = DEFAULT_PRIMARY_WITHOUT_REPLICAS_CONFIG;
    this.primaryReplicaConfig = {
      warnMs: this.numberEnv('ANOMALY_PRIMARY_NO_REPLICA_WARN_MS', replicas.warnMs),
      critMs: this.numberEnv('ANOMALY_PRIMARY_NO_REPLICA_CRIT_MS', replicas.critMs),
      expectationTtlMs: this.numberEnv(
        'ANOMALY_PRIMARY_REPLICAS_EXPECTATION_TTL_MS',
        replicas.expectationTtlMs,
      ),
    };

    const divergence = TOPOLOGY_DIVERGENCE_DEFAULTS;
    const divergenceEnabled = this.configService.get<string | boolean>('ANOMALY_TOPOLOGY_DIVERGENCE_ENABLED');
    this.failureDomainEnabled = !isNegativeEnvValue(
      String(this.configService.get<string | boolean>('ANOMALY_FAILURE_DOMAIN_ENABLED') ?? true),
    );
    this.topologyDivergenceSettings = {
      enabled: !isNegativeEnvValue(String(divergenceEnabled ?? true)),
      nodesPerZone: Math.max(1, this.numberEnv('ANOMALY_TOPOLOGY_DIVERGENCE_NODES_PER_ZONE', divergence.nodesPerZone)),
      randomNodes: Math.max(2, this.numberEnv('ANOMALY_TOPOLOGY_DIVERGENCE_RANDOM_NODES', divergence.randomNodes)),
      minRounds: Math.max(1, this.numberEnv('ANOMALY_TOPOLOGY_DIVERGENCE_MIN_POLLS', divergence.minRounds)),
      intervalMs: Math.max(1, this.numberEnv('ANOMALY_TOPOLOGY_DIVERGENCE_INTERVAL_MS', divergence.intervalMs)),
    };
  }

  /**
   * Reads a numeric setting from configuration, coercing the raw env string and
   * falling back to `fallback` when unset, empty, or non-numeric. ConfigService
   * returns process.env values as strings, so a plain `get<number>` would hand a
   * string to arithmetic; this normalizes to a real number.
   */
  private numberEnv(key: string, fallback: number): number {
    const raw = this.configService.get<string | number>(key);
    if (raw === undefined || raw === null || raw === '') {
      return fallback;
    }
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }

  private outagePolicies(): Partial<Record<MetricType, FleetOutagePolicy>> {
    const grouping = {
      windowMs: this.numberEnv('ANOMALY_OUTAGE_GROUP_WINDOW_MS', 10_000),
      minNodes: this.numberEnv('ANOMALY_OUTAGE_GROUP_MIN_NODES', 2),
      maxHoldMs: this.numberEnv('ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS', 86_400_000),
    };
    return {
      [MetricType.CLUSTER_STATE]: {
        ...grouping,
        outageType: AnomalyType.DROP,
        recoveryType: AnomalyType.SPIKE,
        describe: (anomalyType, affected, inScope) =>
          anomalyType === AnomalyType.DROP
            ? `Cluster state is fail on ${affected} of ${inScope} nodes — slots may be uncovered`
            : `Cluster state recovered to ok on ${affected} of ${inScope} nodes`,
      },
      [MetricType.RAFT_HEALTH]: {
        ...grouping,
        outageType: AnomalyType.DROP,
        describe: (anomalyType, affected, inScope) =>
          anomalyType === AnomalyType.DROP
            ? `Raft has no reachable leader on ${affected} of ${inScope} nodes`
            : `Raft leadership is flapping on ${affected} of ${inScope} nodes`,
      },
    };
  }

  protected getIntervalMs(): number {
    return this.settingsService.getCachedSettings().anomalyPollIntervalMs;
  }

  private nodeReadPolls(connectionId: string, key: string): number {
    if (this.fanoutEveryPoll.get(connectionId)?.steady.has(key)) return 1;
    return this.fanoutSweepPolls.get(connectionId) ?? 1;
  }

  private nodeReadIntervalMs(connectionId: string, key: string): number {
    return this.getIntervalMs() * this.nodeReadPolls(connectionId, key);
  }

  protected supportsExternalConnections(): boolean {
    return true;
  }

  protected pollsSentinels(): boolean {
    return true;
  }

  private get cacheTtlMs(): number {
    return this.settingsService.getCachedSettings().anomalyCacheTtlMs;
  }

  private get prometheusSummaryIntervalMs(): number {
    return this.settingsService.getCachedSettings().anomalyPrometheusIntervalMs;
  }

  async onModuleInit() {
    this.detectorOverrides = await this.settingsService.getDetectorConfig();
    this.warnOnCounterRateOverrides(this.detectorOverrides);
    this.unsubscribeDetectorConfig = this.settingsService.onDetectorConfigChange((c) =>
      this.reloadDetectorConfig(c),
    );
    this.logger.log('Starting anomaly detection service...');

    // Start multi-connection polling
    this.start();

    // Start correlation loop
    this.correlationInterval = setInterval(() => {
      this.correlationTick().catch((err) => {
        this.logger.error('Failed to run anomaly correlation tick:', err);
      });
    }, this.correlationIntervalMs);

    // Start prometheus summary loop
    this.prometheusSummaryInterval = setInterval(() => {
      this.updatePrometheusSummary().catch((err) => {
        this.logger.error('Failed to update prometheus summary:', err);
      });
    }, this.prometheusSummaryIntervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.fleetSpikes.flush();
    await Promise.allSettled([...this.pendingSpikeSaves]);
    await super.onModuleDestroy();
    this.stopFollowingClusterJoins?.();
    this.stopFollowingClusterJoins = undefined;
    this.unsubscribeDetectorConfig?.();
    this.unsubscribeDetectorConfig = null;
    if (this.correlationInterval) {
      clearInterval(this.correlationInterval);
      this.correlationInterval = null;
    }
    if (this.prometheusSummaryInterval) {
      clearInterval(this.prometheusSummaryInterval);
      this.prometheusSummaryInterval = null;
    }
  }

  private getOrCreateBuffersAndDetectors(connectionId: string): {
    buffers: Map<MetricType, MetricBuffer>;
    detectors: Map<MetricType, SpikeDetector>;
  } {
    if (!this.buffers.has(connectionId)) {
      this.initializeBuffersAndDetectorsForConnection(connectionId);
    }
    return {
      buffers: this.buffers.get(connectionId)!,
      detectors: this.detectors.get(connectionId)!,
    };
  }

  private initializeMetricExtractors(): Map<MetricType, MetricExtractor> {
    return new Map<MetricType, MetricExtractor>([
      [MetricType.CONNECTIONS, (info) => this.parseNumber(info.connected_clients)],
      [MetricType.OPS_PER_SEC, (info) => this.parseNumber(info.instantaneous_ops_per_sec)],
      [MetricType.MEMORY_USED, (info) => this.parseNumber(info.used_memory)],
      [MetricType.INPUT_KBPS, (info) => this.parseNumber(info.instantaneous_input_kbps)],
      [MetricType.OUTPUT_KBPS, (info) => this.parseNumber(info.instantaneous_output_kbps)],
      // ACL_DENIED = auth/permission denials only. rejected_connections (the
      // maxclients-exhaustion signal) is tracked separately, as a per-poll delta,
      // so a connection-limit event is not misread as an auth attack. See the
      // REJECTED_CONNECTIONS rate-of-change block in pollConnection.
      // ACL_DENIED, EVICTED_KEYS and KEYSPACE_MISSES read lifetime counters; the
      // poll loop turns them into per-second rates (see counterRate).
      [MetricType.ACL_DENIED, (info) => this.parseNumber(info.acl_access_denied_auth)],
      [MetricType.EVICTED_KEYS, (info) => this.parseNumber(info.evicted_keys)],
      [MetricType.BLOCKED_CLIENTS, (info) => this.parseNumber(info.blocked_clients)],
      [MetricType.KEYSPACE_MISSES, (info) => this.parseNumber(info.keyspace_misses)],
      [
        MetricType.FRAGMENTATION_RATIO,
        (info) => {
          return (
            this.parseNumber(info['allocator_frag_ratio']) ||
            this.parseNumber(info['mem_fragmentation_ratio'])
          );
        },
      ],
    ]);
  }

  /**
   * Per-second rate of a lifetime counter since this connection's previous poll,
   * or null when there is no previous reading, the counter went backwards
   * (server restart, CONFIG RESETSTAT), or the server's run_id changed (the
   * connection now reaches a different process, e.g. after a failover behind a
   * Service, whose counter may be higher); in each case the reading becomes the
   * new baseline. The elapsed time is floored at the poll interval, as for
   * error_replies, so a poll that runs early cannot inflate the rate.
   */
  private counterRate(
    connectionId: string,
    metricType: MetricType,
    value: number,
    timestamp: number,
    runId: string | undefined,
  ): number | null {
    let readings = this.lastCounterReadings.get(connectionId);
    if (readings === undefined) {
      readings = new Map();
      this.lastCounterReadings.set(connectionId, readings);
    }
    const last = readings.get(metricType);
    readings.set(metricType, { value, timestamp, runId });
    if (last === undefined || value < last.value) return null;
    if (last.runId !== undefined && runId !== undefined && last.runId !== runId) return null;
    const elapsedMs = Math.max(timestamp - last.timestamp, this.getIntervalMs());
    return ((value - last.value) * 1000) / elapsedMs;
  }

  /**
   * Absolute thresholds on COUNTER_RATE_METRICS used to be compared with the
   * lifetime total and are now compared with the per-second rate. Stored
   * overrides keep their numbers, so say once at startup that their meaning changed.
   */
  private warnOnCounterRateOverrides(overrides: DetectorConfigMap): void {
    const affected = [...COUNTER_RATE_METRICS].filter((metric) => {
      const override = overrides[metric as unknown as ApiMetricType];
      return override?.warningAbsolute !== undefined || override?.criticalAbsolute !== undefined;
    });
    if (affected.length === 0) return;
    this.logger.warn(
      `Absolute threshold overrides for ${affected.join(', ')} are now compared with a per-second rate, ` +
        'not the lifetime total since restart. Review them in Settings > Anomaly detectors.',
    );
  }

  reloadDetectorConfig(overrides: DetectorConfigMap): void {
    this.detectorOverrides = overrides;
    this.applyDetectorConfigToAllConnections();
  }

  private applyDetectorConfigToAllConnections(): void {
    for (const detectors of this.detectors.values()) {
      for (const [metricType, detector] of detectors.entries()) {
        // Only API-configurable metrics are hot-reloaded; detectors with their own
        // hardcoded thresholds (e.g. REJECTED_CONNECTIONS, EVICTED_CLIENTS) keep them.
        if (!(metricType in DETECTOR_DEFAULTS)) continue;
        detector.updateConfig(this.resolveSpikeConfig(metricType));
      }
    }
  }

  private resolveSpikeConfig(metric: MetricType): Required<SpikeDetectorConfig> {
    if (metric in DETECTOR_DEFAULTS) {
      return {
        ...toSpikeDetectorConfig(
          resolveDetectorConfig(metric as unknown as ApiMetricType, this.detectorOverrides),
        ),
        detectDrops: metric === MetricType.CPU_UTILIZATION,
      };
    }
    return DEFAULT_SPIKE_CONFIG;
  }

  private initializeBuffersAndDetectorsForConnection(connectionId: string): void {
    // Initialize buffers and detectors for all metrics
    const connectionBuffers = new Map<MetricType, MetricBuffer>();
    const connectionDetectors = new Map<MetricType, SpikeDetector>();

    for (const metricType of Object.values(MetricType)) {
      // State-based / delta-fed / deprecated metric types get no baseline buffer
      // (single source of truth shared with the test — see types.ts).
      if (METRICS_HANDLED_OUTSIDE_EXTRACTOR.has(metricType)) continue;
      connectionBuffers.set(metricType, new MetricBuffer(metricType));
      connectionDetectors.set(
        metricType,
        new SpikeDetector(metricType, this.resolveSpikeConfig(metricType), {
          minValue: COUNTER_RATE_MIN_PER_SEC.get(metricType),
          absoluteBelowMean: COUNTER_RATE_METRICS.has(metricType),
          thresholdSetsSeverity: metricType === MetricType.FRAGMENTATION_RATIO,
        }),
      );
    }

    this.buffers.set(connectionId, connectionBuffers);
    this.detectors.set(connectionId, connectionDetectors);
  }

  protected onConnectionRemoved(connectionId: string): void {
    void this.slotMoveFollower?.connectionRemoved(connectionId);
    this.setSummaryEvents(connectionId, []);
    this.buffers.delete(connectionId);
    this.detectors.delete(connectionId);
    this.lastSlowlogId.delete(connectionId);
    this.lastRejectedConnections.delete(connectionId);
    this.lastChurnReading.delete(connectionId);
    this.churnPerOpBuffers.delete(connectionId);
    this.connectionChurnSamples.delete(connectionId);
    this.lastEvictedClients.delete(connectionId);
    this.lastErrorReplies.delete(connectionId);
    this.lastErrorstatCounts.delete(connectionId);
    this.lastCounterReadings.delete(connectionId);
    this.replicaFanoutUnreachable.delete(connectionId);
    this.replicaSlotRotation.forget(connectionId);
    this.replicaSlotUnreachable.delete(connectionId);
    this.legacyReplicaSlotRead.delete(connectionId);
    this.clientEvictionLimit.delete(connectionId);
    this.lastReplicationRole.delete(connectionId);
    this.ownLineReads.delete(connectionId);
    this.ownTopologyScopes.delete(connectionId);
    this.ownReplicaShards.delete(connectionId);
    this.lastClusterState.delete(connectionId);
    this.clusterStateChangedAt.delete(connectionId);
    this.lastPersistenceState.delete(connectionId);
    const scope = this.clusterScopes.get(connectionId) ?? connectionId;
    const endedScope = this.leaveClusterScope(connectionId);
    const handedOn = endedScope === undefined ? this.releaseSlotEventsOwnedBy(connectionId, scope) : [];
    this.closeConnectionEventsOnRemoval(connectionId, endedScope, handedOn);
    if (endedScope !== undefined) this.forgetClusterScope(endedScope);
    this.unmergedSlotEvents.delete(connectionId);
    this.slotEventsLoaded.delete(connectionId);
    this.slotEventsTakenWhole.delete(connectionId);
    for (const key of this.nodeDetectorKeysOf(connectionId)) this.forgetNodeDetectors(key);
    this.openEventsAdopted.delete(connectionId);
    this.openEventsRetry.delete(connectionId);
    this.adoptedReshardEventIds.delete(connectionId);
    this.adoptedNodeReshardEventIds.delete(connectionId);
    this.pendingNodeOpenEvents.delete(connectionId);
    this.legacyReplicaSlotEvents.delete(connectionId);
    this.resyncEscalationEvents.delete(connectionId);
    this.clientSaturationLevel.delete(connectionId);
    this.clientSaturationEventIds.delete(connectionId);
    this.raftPrevTerm.delete(connectionId);
    this.raftTermChanges.delete(connectionId);
    this.raftFlappingEventIds.delete(connectionId);
    this.raftLastElectionAt.delete(connectionId);
    this.raftLeaderlessSince.delete(connectionId);
    this.raftWatchCommit.delete(connectionId);
    this.raftLastSeeking.delete(connectionId);
    this.raftLeaderlessActive.delete(connectionId);
    this.raftMode.delete(connectionId);
    this.raftObserved.delete(connectionId);
    for (const dropped of this.fleetSpikes.forgetConnection(connectionId)) dropped.resolved = true;
    this.forgetLateRaftMember(connectionId);
    this.raftNodeTimeoutMs.delete(connectionId);
    this.raftNodeTimeoutRecheck.delete(connectionId);
    for (const key of this.reshardSnapshotKeysOf(connectionId)) {
      this.reshardSnapshot.delete(key);
      this.reshardMissedReads.delete(key);
      this.reshardNodeSelves.delete(key);
    }
    this.forgetClusterKey(connectionId);
    this.forgetClusterNodes(connectionId);
    this.forgetTopologyDivergence(connectionId);
    this.forgetTopologyFullChecks(connectionId);
    this.reshardSkewFirstSeen.delete(connectionId);
    this.activeReshardSkews.delete(connectionId);
    this.reshardSkewEventIds.delete(connectionId);
    this.reshardSkewReads.delete(connectionId);
    this.hotShardFirstSeen.delete(connectionId);
    this.activeHotShards.delete(connectionId);
    this.hotShardEventIds.delete(connectionId);
    this.hotShardSampleAt.delete(connectionId);
    this.hotShardJudgedAt.delete(connectionId);
    this.hotShardDetails.delete(connectionId);
    this.hotShardSince.delete(connectionId);
    this.hotShardKeys.delete(connectionId);
    this.hotShardRebalance.delete(connectionId);
    this.rebalancePolicyWarned.delete(connectionId);
    this.historyCapWarnedAt.delete(connectionId);
    this.placementIncidentReads.delete(connectionId);
    this.placementIncidentsReading.delete(connectionId);
    this.slotMigrationReadOnPoll.delete(connectionId);
    for (const [key, watched] of this.writeStreams) {
      if (watched.connectionId === connectionId) this.writeStreams.delete(key);
    }
    this.hotKeyNoteLogged.delete(connectionId);
    this.forgetNodeWriteP99(connectionId);
    this.reshardWriteP99.delete(connectionId);
    this.reshardThinViewLogged.delete(connectionId);
    this.reshardWatchedSince.delete(connectionId);
    this.forgetIncidentEvents(connectionId, () => true);
    this.incidentEventsDroppedThrough.delete(connectionId);
    this.incidentEventsDroppedSpans.delete(connectionId);
    this.resyncLoopState.delete(connectionId);
    this.clientLockoutState.delete(connectionId);
    this.clientRefusalHeld.delete(connectionId);
    this.clientRejectedSeen.delete(connectionId);
    this.largeReplyHeld.delete(connectionId);
    this.authFailureState.delete(connectionId);
    this.authFailureLastScan.delete(connectionId);
    this.aclSnapshot.delete(connectionId);
    this.aclDriftRecheck.delete(connectionId);
    this.aclUnverified.delete(connectionId);
    this.aclDeniedUntil.delete(connectionId);
    this.sentinelDriftFirstSeen.delete(connectionId);
    this.activeSentinelDrifts.delete(connectionId);
    this.sentinelLastProbe.delete(connectionId);
    this.sentinelLoopStallState.delete(connectionId);
    this.sentinelLoopStallFirstSeen.delete(connectionId);
    this.activeSentinelLoopStalls.delete(connectionId);
    this.sentinelModeLast.delete(connectionId);
    this.sentinelMastersSnapshot.delete(connectionId);
    this.sentinelReplicaAddrs.delete(connectionId);
    this.registeredPrimaryReplids.delete(connectionId);
    this.sentinelMastersSnapshotAt.delete(connectionId);
    this.sentinelMastersConsumedAt.delete(connectionId);
    this.replicaSlotFirstSeen.delete(connectionId);
    this.replicaSlotFindings.delete(connectionId);
    this.emptyShardPrimaryFindings.delete(connectionId);
    this.emptyShardPrimaryFirstSeen.delete(connectionId);
    this.emptyShardPrimaryEventIds.delete(connectionId);
    this.adoptedEmptyShardPrimaryEvents.delete(connectionId);
    this.activeReplicaSlotAnomalies.delete(connectionId);
    this.replicaSlotEventIds.delete(connectionId);
    this.replicaSlotEventOwners.delete(connectionId);
    this.orphanedSlotLastProbe.delete(connectionId);
    this.slotMigrationWatch.delete(connectionId);
    this.failuresHeldForCancel.delete(connectionId);
    this.slotMigrationCheckedAt.delete(connectionId);
    this.slotMigrationOwnNodeUntil.delete(connectionId);
    this.slotMigrationDialMissSince.delete(connectionId);
    this.slotMigrationsListed.delete(connectionId);
    this.slotMigrationFirstSeen.delete(connectionId);
    this.activeSlotMigrations.delete(connectionId);
    this.slotMigrationEventIds.delete(connectionId);
    this.stuckSlotMigrationFirstSeen.delete(connectionId);
    this.activeStuckSlotMigrations.delete(connectionId);
    this.stuckSlotMigrationFindings.delete(connectionId);
    this.stuckSlotMigrationEventIds.delete(connectionId);
    this.orphanedSlotFirstSeen.delete(connectionId);
    this.activeOrphanedSlots.delete(connectionId);
    // A shard this connection was the last to observe has no one left to
    // resolve its events, so they are closed. Its expected replica count is
    // kept until the sweep drops it: a connection added in its place must
    // still alert when the replicas are already gone.
    this.primaryReplicaPaths.delete(`connection:${connectionId}`);
    for (const [key, state] of this.primaryReplicaState) {
      state.healthyPolls.delete(connectionId);
      if (state.observers.delete(connectionId) && state.observers.size === 0) {
        this.closePrimaryReplicaEvents(key);
        endPrimaryReplicaEpisode(state);
      }
    }
    this.forkMemoryState.delete(connectionId);
    this.forkMemLastChanges.delete(connectionId);
    this.forkMemoryOnSharedHost.delete(connectionId);
    const hadCobState = this.cobState.delete(connectionId);
    for (const key of [...this.cobHeld.keys()]) {
      if (connectionOfStateKey(key) === connectionId) this.cobHeld.delete(key);
    }
    for (const key of [...this.failedSnapshotHeld.keys()]) {
      if (connectionOfStateKey(key) === connectionId) this.failedSnapshotHeld.delete(key);
    }
    for (const key of [...this.fragmentedHeld.keys()]) {
      if (connectionOfStateKey(key) === connectionId) this.fragmentedHeld.delete(key);
    }
    this.cobLimitCache.delete(connectionId);
    this.cobLimitRecheck.delete(connectionId);
    this.cobLastSyncFull.delete(connectionId);
    this.memoryOverheadState.delete(connectionId);
    this.memOverheadLastEvictedKeys.delete(connectionId);
    if (hadCobState) {
      try {
        this.prometheusService.updateReplBufferPressure(connectionId, []);
      } catch (promErr) {
        this.logger.debug(
          `Failed to clear repl buffer gauge for removed connection ${connectionId}: ${promErr instanceof Error ? promErr.message : promErr}`,
        );
      }
    }
    this.controlPlaneState.delete(connectionId);
    this.cpSatLastConnectedSlaves.delete(connectionId);
    this.loadSaturationState.delete(connectionId);
    for (const key of this.retryAmplificationKeysOf(connectionId)) {
      this.forgetRetryAmplification(key);
    }
    this.latencyDegraded.delete(connectionId);
    this.prevCpuByConnection.delete(connectionId);
    this.prevReplSnapshot.delete(connectionId);
    this.activeLargeReplyOffenders.delete(connectionId);
    this.largeReplyThresholdCache.delete(connectionId);
    this.largeReplyThresholdRecheck.delete(connectionId);
    // Drop this connection's config snapshot so it can't linger as a phantom
    // drift source (comparisons would otherwise keep "seeing" its last-known
    // config forever). Signatures involving it self-heal on the next
    // detectConfigDrift call, which rebuilds its node list from what remains.
    this.configSnapshot.delete(connectionId);
    this.configDriftRecheck.delete(connectionId);
    this.replicationStream.forget(connectionId);
    this.backlogCoverage.delete(connectionId);
    this.backlogCoverageEventIds.delete(connectionId);
    this.backlogHeld.delete(connectionId);
    this.staleBacklogEventIds.delete(connectionId);
    this.resyncEscalation.delete(connectionId);
    for (const key of this.divergenceKeysOf(connectionId)) {
      this.divergenceState.delete(key);
      this.divergenceOrphansSwept.delete(key);
      this.divergenceOrphans.delete(key);
      this.replicationStream.forget(key);
    }
    this.lastDivergencePrune.delete(connectionId);
    this.divergenceRetired.delete(connectionId);
    this.divergenceRetiredSwept.delete(connectionId);
    this.divergencePendingWindows.delete(connectionId);
    this.divergenceRetiredWindowEnd.delete(connectionId);
    this.openDivergenceReads.delete(connectionId);
    this.topologyFanoutUnreachable.delete(connectionId);
    this.fanoutCoverage.delete(connectionId);
    this.fanoutCoverageWithdrawn.delete(connectionId);
    this.fanoutGapNoticed.delete(connectionId);
    this.fanoutUndialedNoticed.delete(connectionId);
    this.sentinelMastersFailed.delete(connectionId);
    this.topologyTargetClaims.release(connectionId);
    for (const key of [...this.topologyBackoff.keys()]) {
      if (isTopologyStateKeyOf(key, connectionId)) this.topologyBackoff.delete(key);
    }
    for (const key of [...this.fanoutReadOk]) {
      if (isTopologyStateKeyOf(key, connectionId)) this.fanoutReadOk.delete(key);
    }
    this.fanoutRotation.forget(connectionId);
    this.fanoutSweepPolls.delete(connectionId);
    this.fanoutEveryPoll.delete(connectionId);
    void this.clusterDiscovery?.releaseConnection(connectionId).catch(() => undefined);
    this.logger.debug(`Cleaned up anomaly detection state for connection ${connectionId}`);
  }

  private parseNumber(value: string | undefined): number | null {
    if (!value) return null;
    const parsed = parseFloat(value);
    return isNaN(parsed) ? null : parsed;
  }

  /**
   * Sums the `keys=` count across every `db<N>` entry of the INFO keyspace
   * section.
   *
   * Reads the typed `keyspace` section straight off the parsed INFO response —
   * NOT the flattened record — because `convertInfoToRecord` stringifies each
   * value, which would turn an object-shaped db into `"[object Object]"` and
   * silently zero the count. `MetricsParser.parseInfoToTyped` owns db-key
   * matching and emits every db* entry as a `{ keys, expires, avg_ttl }`
   * object; a string value here means the line was not a parseable db entry
   * and contributes nothing.
   */
  private sumKeyspaceKeys(infoResponse: { keyspace?: Record<string, unknown> } | null): number {
    const keyspace = infoResponse?.keyspace;
    if (keyspace === null || typeof keyspace !== 'object') return 0;
    let total = 0;
    for (const value of Object.values(keyspace)) {
      if (value !== null && typeof value === 'object' && 'keys' in value) {
        total += Number((value as { keys: unknown }).keys) || 0;
      }
    }
    return total;
  }

  /**
   * Runs `getInfoParsed()` under a hard deadline. The monitored client carries no
   * commandTimeout, so an INFO issued against a node whose event loop is frozen but
   * whose TCP socket is still up never resolves or rejects — it just hangs. Because
   * MultiConnectionPoller.tick() awaits `Promise.allSettled` over every connection
   * and holds its `polling` flag until that settles, a single hung node would stall
   * anomaly polling for ALL connections (every later tick logs "Previous poll still
   * running" and skips). Racing a timer bounds that, and the rejection — whose
   * message carries "timed out" so `isCommandTimeoutError` classifies it as a wedge
   * rather than a down socket — is what makes the `timeout_wedge` path reachable
   * outside the unit tests. The underlying `getInfoParsed()` promise may stay pending
   * (iovalkey gives us no cancel), but it no longer blocks the poll; the next tick
   * issues a fresh INFO.
   */
  private async getInfoWithDeadline(
    ctx: ConnectionContext,
  ): Promise<Awaited<ReturnType<typeof ctx.client.getInfoParsed>>> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`INFO timed out after ${this.infoTimeoutMs}ms`));
      }, this.infoTimeoutMs);
    });
    try {
      return await Promise.race([ctx.client.getInfoParsed(), deadline]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  protected async pollConnection(ctx: ConnectionContext): Promise<void> {
    this.sweepStaleFanoutCoverage();
    let replicationSample: ReplicationStreamSample | null = null;
    let divergenceTargets: TopologyScope | null = null;
    let sentinelDivergence = false;
    // Why the fan-out dials nothing, once the poll has learnt the topology
    // mode. Stays null when the poll fails before that point, so the last
    // coverage is kept (until it goes stale) rather than overwritten with a guess.
    let fanoutGap: FanoutGap | null = null;
    let topology: FanoutCoverage['topology'] = null;
    try {
      const live = ctx.connectionType !== 'external';
      if (!live) fanoutGap = { reason: 'not_applicable', notDialed: 0 };
      // Timed around the socket call only: this round-trip doubles as the
      // control-plane probe latency sample for detectControlPlaneSaturation and the
      // loop-stall RTT proxy for Sentinels.
      const probeStart = performance.now();
      let infoResponse: Awaited<ReturnType<typeof ctx.client.getInfoParsed>>;
      try {
        infoResponse = await this.getInfoWithDeadline(ctx);
      } catch (infoErr) {
        // A Sentinel whose event loop is fully wedged stops answering INFO while the
        // TCP socket stays up - the worst valkey TILT case. Record it as a loop
        // stall rather than letting it read as a dead connection, then rethrow so
        // the poll still fails exactly as it did before.
        await this.handleSentinelInfoTimeout(ctx, Date.now(), infoErr);
        throw infoErr;
      }
      const probeRttMs = performance.now() - probeStart;
      const info = this.convertInfoToRecord(infoResponse);
      const sentinelMode = isSentinelMode(info);
      const timestamp = Date.now();
      // Read with the sample, before the awaits below: the monitor's own key
      // scan is many times a quiet server's traffic, and those samples are
      // neither a spike to report nor part of the baseline.
      const ownKeyScan = keyScanAffects(info.run_id || undefined, timestamp);
      this.lastPolledAt.set(ctx.connectionId, timestamp);
      this.pollingStartedAt ??= timestamp;
      const clusterKeyUnknown = !this.connectionClusterKeys.has(ctx.connectionId);
      if (info['cluster_enabled'] === '1') {
        this.clusterNodeViews.rememberOwnRole(ctx.connectionId, nodeRoleOfInfo(info['role']), timestamp);
        this.connectionRegistry.noteOutsideCluster(ctx.connectionId, false);
      }
      const anotherRun =
        info['cluster_enabled'] === '1' &&
        this.clusterNodeViews.answersFromAnotherRun(ctx.connectionId, info['run_id'] || undefined);
      if (anotherRun) this.connectionRegistry.noteObservedNodeId(ctx.connectionId, undefined);
      const ownNodeUnknown = this.connectionRegistry.getObservedNodeId(ctx.connectionId) === undefined;
      if (live && info['cluster_enabled'] === '1' && (clusterKeyUnknown || anotherRun || ownNodeUnknown)) {
        await this.learnClusterKey(ctx, timestamp);
      }
      if (live && info['cluster_enabled'] !== '1') {
        this.forgetClusterKey(ctx.connectionId);
        this.clusterIdentity?.forget(ctx.connectionId);
        this.clusterNodeViews.forget(ctx.connectionId);
        this.connectionRegistry.noteObservedNodeId(ctx.connectionId, undefined);
        this.connectionRegistry.noteOutsideCluster(ctx.connectionId, true);
      }
      await this.adoptOpenEvents(ctx, timestamp);
      replicationSample = this.replicationStream.observe(ctx.connectionId, info, timestamp);
      if (info.role === 'master' && info.master_replid) {
        this.registeredPrimaryReplids.set(ctx.connectionId, { replid: info.master_replid, seenAt: timestamp });
      } else {
        this.registeredPrimaryReplids.delete(ctx.connectionId);
      }
      let cpuUtilizationSample: number | null = null;
      let cpuCounterReset = false;

      const { buffers, detectors } = this.getOrCreateBuffersAndDetectors(ctx.connectionId);

      // Process each metric from INFO
      for (const [metricType, extractor] of this.metricExtractors.entries()) {
        const reading = extractor(info);
        if (reading === null) continue;

        const buffer = buffers.get(metricType);
        const detector = detectors.get(metricType);

        if (!buffer || !detector) continue;

        if (ownKeyScan && KEY_SCAN_TRAFFIC_METRICS.has(metricType)) {
          detector.skipSample();
          continue;
        }

        const value = COUNTER_RATE_METRICS.has(metricType)
          ? this.counterRate(ctx.connectionId, metricType, reading, timestamp, info.run_id || undefined)
          : reading;
        if (value === null) {
          detector.resetRun();
          continue;
        }

        buffer.addSample(value, timestamp);

        const anomaly = detector.detect(buffer, value, timestamp);
        if (anomaly) {
          anomaly.connectionId = ctx.connectionId;
          this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${anomaly.message}`);
          await this.addSpikeAnomaly(anomaly, ctx);
        }
      }

      // CPU utilization delta computation (cumulative counters → rate)
      const cpuSys = this.parseNumber(info.used_cpu_sys);
      const cpuUser = this.parseNumber(info.used_cpu_user);
      if (cpuSys !== null && cpuUser !== null) {
        const prev = this.prevCpuByConnection.get(ctx.connectionId);
        const cpuTotal = cpuSys + cpuUser;

        if (prev) {
          const dtSec = (timestamp - prev.ts) / 1000;
          if (dtSec > 0) {
            const prevTotal = prev.sys + prev.user;
            const utilization = ((cpuTotal - prevTotal) / dtSec) * 100;
            if (utilization < 0) {
              // counter reset (server restart) - skip this sample, new baseline set below
              cpuCounterReset = true;
            } else {
              cpuUtilizationSample = utilization;
              const cpuBuffer = buffers.get(MetricType.CPU_UTILIZATION)!;
              const cpuDetector = detectors.get(MetricType.CPU_UTILIZATION)!;
              cpuBuffer.addSample(utilization, timestamp);
              const anomaly = cpuDetector.detect(cpuBuffer, utilization, timestamp);
              if (anomaly) {
                anomaly.connectionId = ctx.connectionId;
                this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${anomaly.message}`);
                await this.addSpikeAnomaly(anomaly, ctx);
              }
            }
          }
        }

        this.prevCpuByConnection.set(ctx.connectionId, {
          sys: cpuSys,
          user: cpuUser,
          ts: timestamp,
        });
      }

      // Slowlog rate-of-change detection. Counts new entries that are not
      // BetterDB's own (or otherwise ignored). getLastSeenId stays the raw id
      // for the Prometheus exporter.
      const currentExternal = this.slowLogAnalytics.getExternalEntryCount(ctx.connectionId);
      if (currentExternal !== null) {
        const lastCount = this.lastSlowlogId.get(ctx.connectionId);
        const delta = Math.max(0, currentExternal - (lastCount ?? currentExternal));
        this.lastSlowlogId.set(ctx.connectionId, currentExternal);

        // Lazily create buffer/detector on first available data
        if (!buffers.has(MetricType.SLOWLOG_LAST_ID)) {
          buffers.set(MetricType.SLOWLOG_LAST_ID, new MetricBuffer(MetricType.SLOWLOG_LAST_ID));
          detectors.set(
            MetricType.SLOWLOG_LAST_ID,
            new SpikeDetector(
              MetricType.SLOWLOG_LAST_ID,
              this.resolveSpikeConfig(MetricType.SLOWLOG_LAST_ID),
            ),
          );
        }

        const slowlogBuffer = buffers.get(MetricType.SLOWLOG_LAST_ID)!;
        const slowlogDetector = detectors.get(MetricType.SLOWLOG_LAST_ID)!;
        slowlogBuffer.addSample(delta, timestamp);
        const anomaly = slowlogDetector.detect(slowlogBuffer, delta, timestamp);
        if (anomaly) {
          anomaly.connectionId = ctx.connectionId;
          this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${anomaly.message}`);
          await this.addSpikeAnomaly(anomaly, ctx);
        }
      }

      // Rejected-connections rate-of-change (maxclients exhaustion). rejected_connections
      // is a lifetime counter, so we feed the per-poll delta — the count of NEW refusals
      // since the last poll — not the raw counter, which would keep alerting forever after
      // a single historical hit. Absolute thresholds apply to that delta.
      const currentRejected = this.parseNumber(info.rejected_connections);
      if (currentRejected !== null) {
        const lastRejected = this.lastRejectedConnections.get(ctx.connectionId);
        // max(0, …) also absorbs a counter reset (server restart → counter back to 0).
        const rejectedDelta = Math.max(0, currentRejected - (lastRejected ?? currentRejected));
        this.lastRejectedConnections.set(ctx.connectionId, currentRejected);

        if (!buffers.has(MetricType.REJECTED_CONNECTIONS)) {
          buffers.set(
            MetricType.REJECTED_CONNECTIONS,
            new MetricBuffer(MetricType.REJECTED_CONNECTIONS),
          );
          detectors.set(
            MetricType.REJECTED_CONNECTIONS,
            new SpikeDetector(MetricType.REJECTED_CONNECTIONS, {
              warningZScore: 1.5,
              criticalZScore: 2.5,
              warningThreshold: 5,
              criticalThreshold: 25,
              consecutiveRequired: 1,
              cooldownMs: 30000,
            }),
          );
        }

        const rejectedBuffer = buffers.get(MetricType.REJECTED_CONNECTIONS)!;
        const rejectedDetector = detectors.get(MetricType.REJECTED_CONNECTIONS)!;
        rejectedBuffer.addSample(rejectedDelta, timestamp);
        const rejectedAnomaly = rejectedDetector.detect(rejectedBuffer, rejectedDelta, timestamp);
        if (rejectedAnomaly) {
          rejectedAnomaly.connectionId = ctx.connectionId;
          this.logger.warn(
            `Anomaly detected for ${ctx.connectionName}: ${rejectedAnomaly.message}`,
          );
          await this.addSpikeAnomaly(rejectedAnomaly, ctx);
        }
      }

      await this.detectConnectionChurn(ctx, info, buffers, detectors, timestamp);
      await this.detectErrorReplies(
        info,
        infoResponse.errorstats,
        ctx,
        buffers,
        detectors,
        timestamp,
      );

      // Client-eviction storm (maxmemory-clients). evicted_clients is a lifetime
      // counter, so we feed the per-poll delta — the count of clients disconnected
      // by client-buffer eviction since the last poll — not the raw counter. Any
      // eviction is abnormal, so absolute thresholds are low. Skipped when eviction
      // is disabled (maxmemory-clients = 0). See valkey#4151.
      const currentEvicted = this.parseNumber(info.evicted_clients);
      if (live && currentEvicted !== null && (await this.clientEvictionEnabled(ctx))) {
        const lastEvicted = this.lastEvictedClients.get(ctx.connectionId);
        // max(0, …) absorbs a counter reset on server restart.
        const evictedDelta = Math.max(0, currentEvicted - (lastEvicted ?? currentEvicted));
        this.lastEvictedClients.set(ctx.connectionId, currentEvicted);

        if (!buffers.has(MetricType.EVICTED_CLIENTS)) {
          buffers.set(MetricType.EVICTED_CLIENTS, new MetricBuffer(MetricType.EVICTED_CLIENTS));
          detectors.set(
            MetricType.EVICTED_CLIENTS,
            new SpikeDetector(MetricType.EVICTED_CLIENTS, {
              warningZScore: 1.5,
              criticalZScore: 2.5,
              warningThreshold: 1,
              criticalThreshold: 10,
              consecutiveRequired: 1,
              cooldownMs: 30000,
            }),
          );
        }

        const evictedBuffer = buffers.get(MetricType.EVICTED_CLIENTS)!;
        const evictedDetector = detectors.get(MetricType.EVICTED_CLIENTS)!;
        evictedBuffer.addSample(evictedDelta, timestamp);
        const evictedAnomaly = evictedDetector.detect(evictedBuffer, evictedDelta, timestamp);
        if (evictedAnomaly) {
          evictedAnomaly.connectionId = ctx.connectionId;
          evictedAnomaly.message = this.describeClientEviction(
            evictedDelta,
            info,
            ctx.connectionId,
            evictedAnomaly.severity,
          );
          this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${evictedAnomaly.message}`);
          await this.addSpikeAnomaly(evictedAnomaly, ctx);
        }
      }

      // Replication role state-change detection (not z-score based)
      const roleStr = info['role'];
      if (roleStr) {
        const currentRole =
          roleStr === 'master' ? 1 : isReadOnlyReplicaRole(roleStr) ? 0 : -1;
        if (roleStr === 'active-replica') {
          this.lastReplicationRole.delete(ctx.connectionId);
          this.prevReplSnapshot.delete(ctx.connectionId);
        }
        if (currentRole !== -1) {
          const lastRole = this.lastReplicationRole.get(ctx.connectionId);
          if (lastRole !== undefined && currentRole !== lastRole) {
            if (currentRole === 0) {
              // master → replica demotion (failover started)
              const failoverEvent: AnomalyEvent = {
                id: randomUUID(),
                timestamp,
                metricType: MetricType.REPLICATION_ROLE,
                anomalyType: AnomalyType.DROP,
                severity: AnomalySeverity.CRITICAL,
                value: 0,
                baseline: 1,
                zScore: 0,
                stdDev: 0,
                threshold: 0,
                message:
                  'CRITICAL: Node role changed from master to replica — possible failover or split-brain detected',
                resolved: false,
                connectionId: ctx.connectionId,
              };
              this.logger.warn(
                `Anomaly detected for ${ctx.connectionName}: ${failoverEvent.message}`,
              );
              await this.addAnomaly(failoverEvent, ctx);

              // Dispatch failover.started webhook. No OTLP mirror here on
              // purpose — the cluster.failover OTLP emit lives solely in
              // PrometheusService to avoid double-emitting.
              if (this.webhookEventsProService) {
                this.webhookEventsProService
                  .dispatchFailoverStarted({
                    previousRole: 'master',
                    newRole: roleStr,
                    timestamp: Date.now(),
                    instance: { host: ctx.host, port: ctx.port },
                    connectionId: ctx.connectionId,
                    ...this.webhookNodeOf(failoverEvent),
                  })
                  .catch((err) => {
                    this.logger.error('Failed to dispatch failover.started webhook', err);
                  });
              }
            } else if (currentRole === 1) {
              // replica → master promotion (failover completed)
              const promotionEvent: AnomalyEvent = {
                id: randomUUID(),
                timestamp,
                metricType: MetricType.REPLICATION_ROLE,
                anomalyType: AnomalyType.SPIKE,
                severity: AnomalySeverity.WARNING,
                value: 1,
                baseline: 0,
                zScore: 0,
                stdDev: 0,
                threshold: 0,
                message: 'WARNING: Node promoted from replica to master — failover completed',
                resolved: false,
                connectionId: ctx.connectionId,
              };
              this.logger.warn(
                `Anomaly detected for ${ctx.connectionName}: ${promotionEvent.message}`,
              );
              await this.addAnomaly(promotionEvent, ctx);

              // Dispatch failover.completed webhook
              if (this.webhookEventsProService) {
                this.webhookEventsProService
                  .dispatchFailoverCompleted({
                    previousRole: 'replica',
                    newRole: 'master',
                    timestamp: Date.now(),
                    instance: { host: ctx.host, port: ctx.port },
                    connectionId: ctx.connectionId,
                    ...this.webhookNodeOf(promotionEvent),
                  })
                  .catch((err) => {
                    this.logger.error('Failed to dispatch failover.completed webhook', err);
                  });
              }
            }
          }
          this.lastReplicationRole.set(ctx.connectionId, currentRole);
        }
      }

      // Data-loss detection (valkey/valkey#579): a primary that restarts empty
      // wipes its replicas via full resync. Rule A fires on the primary the
      // moment it comes back empty; Rule B confirms a replica has been wiped.
      const replid = info['master_replid'];
      if (
        live &&
        replid &&
        (roleStr === 'master' || isReadOnlyReplicaRole(roleStr))
      ) {
        const snapshot = {
          role: (roleStr === 'master' ? 'master' : 'replica') as 'master' | 'replica',
          replid,
          offset: this.parseNumber(info.master_repl_offset) ?? 0,
          totalKeys: this.sumKeyspaceKeys(infoResponse),
          uptimeSec: this.parseNumber(info.uptime_in_seconds) ?? 0,
          connectedSlaves: this.parseNumber(info.connected_slaves) ?? 0,
        };

        // While the server is still loading its dataset from disk after a
        // restart (RDB/AOF), the keyspace reports zero until the load finishes.
        // Skip data-loss detection and keep the prior snapshot so a normal
        // restart with persistence does not look like an empty-primary wipe.
        const isLoading = info.loading === '1' || info.async_loading === '1';

        const prev = this.prevReplSnapshot.get(ctx.connectionId);
        if (prev && !isLoading) {
          let dataLossKind: 'primary_restarted_empty' | 'replica_wiped' | null = null;
          let message = '';

          if (
            prev.role === 'master' &&
            snapshot.role === 'master' &&
            prev.totalKeys > 0 &&
            snapshot.totalKeys === 0
          ) {
            // Rule A: primary restarted with an empty dataset. Requires restart/identity
            // evidence — same replid + empty means an intentional FLUSHALL, not a restart.
            const restartEvidence =
              snapshot.replid !== prev.replid ||
              snapshot.uptimeSec < prev.uptimeSec ||
              snapshot.offset < prev.offset;
            if (restartEvidence) {
              dataLossKind = 'primary_restarted_empty';
              message =
                snapshot.connectedSlaves > 0
                  ? `CRITICAL: Primary restarted with an empty dataset (replid changed, ${prev.totalKeys} keys → 0). Connected replicas (${snapshot.connectedSlaves}) will full-resync and WIPE their copies. Immediate action: detach replicas that still hold data (REPLICAOF NO ONE) before they resync, then restore.`
                  : `CRITICAL: Primary restarted with an empty dataset (replid changed, ${prev.totalKeys} keys → 0). Data on this node has been lost — restore from backup or a surviving replica before reattaching replicas.`;
            }
          } else if (
            prev.role === 'replica' &&
            snapshot.role === 'replica' &&
            snapshot.replid !== prev.replid &&
            prev.totalKeys > 0 &&
            (snapshot.totalKeys === 0 || snapshot.totalKeys <= prev.totalKeys * 0.1)
          ) {
            // Rule B: replica wiped by a full resync from a (near-)empty primary
            dataLossKind = 'replica_wiped';
            message = `CRITICAL: Replica was wiped by a full resync from a (near-)empty primary — data loss has propagated (${prev.totalKeys} keys → ${snapshot.totalKeys}). The old dataset may still exist on other replicas or in backups; do not let further nodes resync.`;
          }

          if (dataLossKind) {
            const dataLossEvent: AnomalyEvent = {
              // Storage adapters (postgres) require UUID event ids
              id: randomUUID(),
              timestamp,
              metricType: MetricType.DATASET_KEYS,
              anomalyType: AnomalyType.DROP,
              severity: AnomalySeverity.CRITICAL,
              value: snapshot.totalKeys,
              baseline: prev.totalKeys,
              zScore: 0,
              stdDev: 0,
              threshold: 0,
              message,
              resolved: false,
              connectionId: ctx.connectionId,
            };
            this.logger.warn(
              `Anomaly detected for ${ctx.connectionName}: ${dataLossEvent.message}`,
            );
            await this.addAnomaly(dataLossEvent, ctx);

            if (this.webhookEventsProService) {
              this.webhookEventsProService
                .dispatchDataLossDetected({
                  kind: dataLossKind,
                  previousKeys: prev.totalKeys,
                  currentKeys: snapshot.totalKeys,
                  previousReplid: prev.replid,
                  newReplid: snapshot.replid,
                  connectedSlaves: snapshot.connectedSlaves,
                  role: snapshot.role,
                  message,
                  timestamp: Date.now(),
                  instance: { host: ctx.host, port: ctx.port },
                  connectionId: ctx.connectionId,
                  ...this.webhookNodeOf(dataLossEvent),
                })
                .catch((err) => {
                  this.logger.error('Failed to dispatch data.loss.detected webhook', err);
                });
            }
          }

          // Lagging uncoordinated promotion (valkey#2587): in a standalone
          // (cluster-mode-disabled) setup a REPLICAOF NO ONE just promoted this
          // replica — warn if a sibling replica was further ahead, meaning its
          // extra writes are lost and it must full-resync down to this node.
          if (
            info['cluster_enabled'] !== '1' &&
            prev.role === 'replica' &&
            snapshot.role === 'master'
          ) {
            // Compare the promoted node's CURRENT offset (snapshot.offset), not
            // its last replica-poll offset: a coordinated FAILOVER catches the
            // target fully up before promoting, so the prior-poll offset would
            // false-positive on a clean failover even though no writes were lost.
            // Group siblings by the FORMER master's replid (prev.replid) — the id
            // co-replicas still share; snapshot.replid may be this node's own new
            // id post-promotion. (valkey#2587 Bugbot: stale-offset false positive.)
            await this.detectLaggingPromotion(ctx, timestamp, prev.replid, snapshot.offset);
          }
        }

        // Don't record the transient empty snapshot taken mid-load; otherwise
        // the next poll (keys restored) would compare against zero.
        if (!isLoading) {
          this.prevReplSnapshot.set(ctx.connectionId, snapshot);
        }
      }

      // Cluster state transition detection
      const clusterEnabled = info['cluster_enabled'];
      let aclClusterNodes: ClusterNode[] | undefined;
      if (live && clusterEnabled === '1') {
        topology = 'cluster';
        // Raft (Cluster V2) vs gossip is decided from CLUSTER INFO. Default to the
        // last known mode so a transient CLUSTER INFO failure can't flip a Raft
        // connection back to gossip and run the gossip topology detectors on it.
        let isRaft = this.raftMode.get(ctx.connectionId) ?? false;
        try {
          const clusterInfo = await ctx.client.getClusterInfo();
          const clusterState = clusterInfo?.cluster_state;
          if (clusterState) {
            const lastState = this.lastClusterState.get(ctx.connectionId);
            if (lastState !== undefined && clusterState !== lastState) {
              const isRecovery = lastState === 'fail' && clusterState === 'ok';
              const isFailure = lastState === 'ok' && clusterState === 'fail';
              if (isRecovery || isFailure) {
                const clusterEvent: AnomalyEvent = {
                  id: randomUUID(),
                  timestamp,
                  metricType: MetricType.CLUSTER_STATE,
                  anomalyType: isFailure ? AnomalyType.DROP : AnomalyType.SPIKE,
                  severity: isFailure ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
                  value: clusterState === 'ok' ? 1 : 0,
                  baseline: lastState === 'ok' ? 1 : 0,
                  zScore: 0,
                  stdDev: 0,
                  threshold: 0,
                  message: isFailure
                    ? `CRITICAL: Cluster state changed from ok to fail — slots may be uncovered`
                    : `WARNING: Cluster state recovered from fail to ok`,
                  resolved: false,
                  connectionId: ctx.connectionId,
                };
                this.logger.warn(
                  `Anomaly detected for ${ctx.connectionName}: ${clusterEvent.message}`,
                );
                await this.addSpikeAnomaly(clusterEvent, ctx);

                this.reportClusterStateChange(ctx, lastState, clusterState, clusterInfo);
                this.clusterStateChangedAt.set(ctx.connectionId, Date.now());
              }
            }
            this.lastClusterState.set(ctx.connectionId, clusterState);
          }

          // Raft (Cluster V2) health: leaderless/quorum-loss + election churn.
          // No-op in gossip mode (no cluster_raft_* fields).
          if (clusterInfo) {
            isRaft = clusterInfo['cluster_raft_role'] !== undefined;
            this.raftMode.set(ctx.connectionId, isRaft);
            await this.detectRaftHealth(clusterInfo, ctx, timestamp);
          }
        } catch (clusterErr) {
          this.logger.debug(
            `Failed to get cluster info for ${ctx.connectionName}: ${clusterErr instanceof Error ? clusterErr.message : clusterErr}`,
          );
        }

        // Gossip-era topology detectors — an empty primary in another's shard (#2261),
        // orphaned/stuck replicas (#2090), and stale/inconsistent hostname
        // gossip (#304). Under Raft, topology is consensus-managed, so these
        // gossip-race detectors are skipped; Raft health is
        // covered by detectRaftHealth above. Gated on `!isRaft` only, which
        // defaults to the last known mode — so a transient CLUSTER INFO failure
        // neither runs them on a known-Raft connection nor suppresses them on a
        // gossip cluster (where they must keep running through the blip).
        // Fetch the topology ONCE for the gossip-era detectors below AND the
        // topology-agnostic orphaned-slot-keys detector (which runs under Raft
        // too). CLUSTER SHARDS is fetched concurrently, gossip mode only
        // (optional refinement — never rejects). A CLUSTER NODES failure is a
        // single observation gap: skip the detectors this poll WITHOUT
        // clearing the WARNING detectors' dedupe/grace state (so a transient
        // blip can't re-fire a duplicate). The empty-primary detector drops
        // its findings, and keeps its open events so the next read does not
        // raise them again.
        // For failover churn the skip also carries the window state — churn
        // evidence must survive a probe blip or a flapping shard could never
        // accumulate enough observations to fire.
        const asksAhead = this.hasOwnNodeFinding(ctx.connectionId);
        const readsTopology = this.takesTopologyRead(ctx.connectionId, info, timestamp, asksAhead);
        const shardsPromise = isRaft || !readsTopology ? undefined : this.safeGetClusterShards(ctx);
        const membershipAtRead = this.savedMembershipOf(ctx.connectionId);
        let nodes: ClusterNode[] | undefined;
        try {
          if (readsTopology) {
            nodes = await ctx.client.getClusterNodes();
            this.clusterIdentity?.noteTopologyRead(ctx.connectionId, AnomalyService.TOPOLOGY_READS, timestamp);
          }
        } catch (topologyErr) {
          if (this.clusterIdentity?.isReader(ctx.connectionId) ?? true) {
            const failedScope = this.clusterScopeOf(ctx.connectionId);
            this.activeTopologyConflicts.delete(failedScope);
            this.emptyShardPrimaryFindings.delete(failedScope);
          }
          this.logger.debug(
            `Failed to fetch cluster topology for ${ctx.connectionName}: ${topologyErr instanceof Error ? topologyErr.message : topologyErr}`,
          );
        }
        const shards = await shardsPromise;
        let readsForCluster = false;
        if (nodes) {
          const readIsCurrent = this.readIsCurrent(ctx, membershipAtRead);
          this.rememberClusterNodes(
            ctx.connectionId,
            nodes,
            shards,
            timestamp,
            isRaft || shards !== undefined,
            readIsCurrent,
          );
          this.rememberClusterKey(ctx.connectionId, nodes, readIsCurrent);
          readsForCluster = !isRaft && this.readsForCluster(ctx.connectionId, timestamp, readIsCurrent);
        }

        // Gossip-race detectors only: under Raft, topology is consensus-managed.
        const scope = this.clusterScopes.get(ctx.connectionId) ?? ctx.connectionId;
        const filed = this.clusterEventContext(ctx);
        if (nodes && readsForCluster) {
          await this.detectEmptyShardPrimaries(filed, ctx.connectionId, scope, timestamp, nodes, shards);
          await this.detectStuckReplicas(filed, scope, timestamp, nodes);
          await this.detectHostnameStaleness(filed, scope, timestamp, nodes, shards);
          await this.detectGhostMembers(filed, scope, timestamp, nodes);
          this.forgetMembershipHistoryOfAnotherReader(scope, ctx.connectionId);
          await this.detectForgetRejoin(filed, scope, timestamp, nodes);
          await this.detectFailoverChurn(filed, scope, timestamp, nodes);
          await this.detectFailureDomains(filed, scope, timestamp, nodes, shards);
        }
        const asksReplicas = this.asksReplicasForOwnLine(ctx.connectionId);
        const slotEventsKnown = !asksReplicas || !readsForCluster || (await this.loadClusterSlotEvents(ctx));
        if (!isRaft && nodes && slotEventsKnown && (readsForCluster || !asksReplicas)) {
          // Replica migrating/importing markers are node-local — only the
          // queried node's own line carries them — so aggregate each replica's
          // self-view before detecting (falls back to `nodes` without fan-out).
          const liveScope = (): string => this.clusterScopes.get(ctx.connectionId) ?? ctx.connectionId;
          const slotScope = (): string => (asksReplicas ? liveScope() : ctx.connectionId);
          if (asksReplicas) this.takeOverMemberSlotEvents(ctx.connectionId, slotScope());
          else this.leaveSlotEventsToReader(ctx.connectionId, liveScope(), ownNodeIdOf(nodes));
          const movesAtRead = this.clusterScopeMoves;
          const perNodeView = await this.gatherReplicaSlotView(nodes, ctx, slotScope);
          if (this.clusterScopeMoves === movesAtRead) {
            await this.detectReplicaSlotState(
              asksReplicas ? filed : ctx,
              slotScope(),
              timestamp,
              perNodeView.nodes,
              shards,
              perNodeView.notReadIds,
              perNodeView.unseenIds,
              perNodeView.waitingIds,
            );
          }
        }

        if (nodes) {
          if (!isRaft) await this.detectTopologyDivergence(ctx, timestamp, nodes, shards);
          // Orphaned keys in unowned slots after a persistence load
          // (valkey#539): unreachable data silently holding memory. NOT a
          // gossip race — the engine loads persistence files the same way
          // under Raft, and CLUSTER NODES / SLOT-STATS remain available — so
          // it runs in BOTH topology modes.
          await this.detectOrphanedSlotKeys(ctx, timestamp, nodes);
          await this.detectReshardPressure(info, ctx, timestamp, nodes, cpuUtilizationSample);
        }
        if (nodes || !readsTopology) await this.detectSlotMigrations(ctx, timestamp);
        await this.followRebalanceRunsOnPoll(ctx.connectionId, timestamp, nodes);
        if (nodes) {
          try {
            this.clusterNodesObserver?.(ctx.connectionId, nodes, timestamp);
          } catch (error) {
            this.logger.warn(
              `Cluster nodes observer failed for ${ctx.connectionName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (nodes) {
          // A slot-owning primary with no synced replica (#714). Runs in both
          // topology modes, and is not held back during a rolling update: that
          // is when the shard is most often left with a single copy.
          const self = nodes.find((n) => n.flags.includes('myself'));
          const sawMoveAhead = movesSlots(self)
            ? asksAhead
            : !!this.ownLineReads.get(ctx.connectionId)?.sawMoveAhead;
          this.ownLineReads.set(ctx.connectionId, { role: info.role, movesSlots: movesSlots(self), sawMoveAhead });
          if (self) await this.detectPrimaryWithoutReplicas(info, ctx, timestamp, self);
        }
        if (readsTopology) await this.detectHotShards(ctx, timestamp, nodes);
        aclClusterNodes = nodes;
        const otherPrimaries = nodes
          ? clusterTargets(nodes, this.registeredAddresses())
          : readsTopology
            ? undefined
            : this.otherPrimariesOfCluster(ctx.connectionId, timestamp);
        if (nodes && otherPrimaries) this.ownTopologyScopes.set(ctx.connectionId, otherPrimaries);
        if (otherPrimaries && !this.dialsDataNodes(ctx.connectionId)) {
          // The agent reaches only this node; cluster discovery would fail on
          // the seed's raw client for every other primary and count them all
          // unreachable.
          fanoutGap = this.undialedGap(ctx.connectionId, otherPrimaries, 'agent_connection');
          divergenceTargets = { targets: [], members: new Set() };
        } else if (otherPrimaries) {
          divergenceTargets = otherPrimaries;
        } else {
          fanoutGap = { reason: 'topology_unreadable', notDialed: 0 };
        }
      } else if (live && sentinelMode) {
        topology = 'sentinel';
        sentinelDivergence = true;
      } else if (live && sentinelMode === false) {
        divergenceTargets = { targets: [], members: new Set() };
        fanoutGap = { reason: 'not_applicable', notDialed: 0 };
        await this.detectPrimaryWithoutReplicas(info, ctx, timestamp, null);
      }

      // Persistence-child stall detection (stuck BGSAVE / AOF rewrite) — state-based, not z-score
      await this.detectPersistenceStall(info, ctx, timestamp);
      this.noteFailedSnapshot(ctx.connectionId, `${ctx.host}:${ctx.port}`, info, timestamp);
      this.noteFragmentation(ctx.connectionId, `${ctx.host}:${ctx.port}`, info, timestamp);

      // Fork-based-save COW/OOM memory-risk (valkey-io/valkey#3609): projected
      // peak RSS (used_memory_rss + COW growth) approaching total system memory
      // during — or, under write pressure, just before — a BGSAVE/AOF rewrite.
      // State-based with hysteresis; complementary to the stall detector above.
      await this.detectForkMemoryRisk(info, ctx, timestamp);

      // Client-saturation detection — connected_clients approaching maxclients
      // (valkey-io/valkey#3918): warns before the pool exhausts and operators
      // can no longer connect. State-based with hysteresis, not z-score.
      await this.detectClientSaturation(info, ctx, timestamp);

      // Connection-exhaustion / admin-lockout risk (valkey-io/valkey#3944):
      // sustained pressure on the maxclients ceiling, escalated the moment
      // connections are actually being refused. Complements the saturation
      // signal above by pairing utilization with live refusals.
      await this.detectClientLockoutRisk(info, ctx, timestamp);

      // Authentication-failure / brute-force attribution (valkey-io/valkey#334):
      // repeated auth failures from ONE client address, which the aggregate
      // ACL_DENIED counter cannot tell you. Reads the audit store rather than
      // polling ACL LOG a second time.
      if (live) await this.detectAuthFailureBurst(ctx, timestamp);

      // Cross-node ACL drift + live-reload confirmation (valkey-io/valkey#4355):
      // shard-internal, cross-shard, or a node whose ruleset changed. Same
      // shared-snapshot shape as config drift — no fan-out, so a hung peer
      // cannot stall this poll. Reuses the CLUSTER NODES view above; when it is
      // unavailable the cross-shard pass skips while the shard pass still runs.
      if (live) await this.detectAclDrift(info, ctx, timestamp, aclClusterNodes);

      // Sentinel endpoint drift (valkey-io/valkey#2158): a replica carried under
      // an ephemeral pod IP where the group announces hostnames, or a node
      // configured as a replica of itself. Sentinel deployments only.
      if (live) await this.detectSentinelDrift(ctx, timestamp, info);

      // Sentinel loop-stall / TILT (valkey-sentinel-tilt-repro): a blocking
      // getaddrinfo on Sentinel's single-threaded loop stalls it past the 2000ms
      // TILT trigger. Runs after detectSentinelDrift so it can reuse that poll's
      // cached SENTINEL MASTERS view for the loop-starvation vs misdirected-DNS
      // classification. Sentinel connections only.
      await this.detectSentinelLoopStall(ctx, timestamp, info, probeRttMs, sentinelMode);

      // Cross-node config drift (valkey-io/valkey#1193): CONFIG SET only ever
      // applies to the single node it's sent to today, so nodes in the same
      // replication group can silently drift on a critical setting (e.g. one
      // primary/replica ends up with a different maxmemory-policy). Updates
      // this connection's slice of the shared snapshot, then scans the whole
      // snapshot for cross-node disagreement. State-based, not z-score.
      if (live) await this.detectConfigDrift(info, ctx, timestamp);

      // Replication output-buffer pressure (valkey-io/valkey#3963): replica
      // omem approaching the slave COB limit, and the resync-loop signal once
      // an overflow already forced a full sync. State-based with hysteresis.
      if (live && replicationSample) {
        await this.detectRecoveryAmplification(replicationSample, info, ctx);
      }
      if (live) await this.detectCobPressure(info, ctx, timestamp);

      // Full-resync failure loop (valkey-io/valkey#1836): this replica's link
      // held down through repeated full-sync attempts that never complete —
      // the replica-side complement of the COB detector above. State-based.
      await this.detectResyncLoop(info, ctx, timestamp);

      // Non-dataset memory overhead (valkey-io/valkey#1792): operational
      // overhead (client buffers, repl backlog/buffers, AOF buffer, scripts,
      // cluster links) consuming the maxmemory budget and/or driving eviction
      // of user data. State-based with hysteresis, not z-score.
      if (live) await this.detectMemoryOverhead(info, ctx, timestamp);

      // Control-plane saturation (valkey-io/valkey#3927): sustained CPU
      // saturation paired with control-plane impact evidence. Runs last so
      // this poll's detector emissions can corroborate.
      // On a Sentinel the loop-stall detector OWNS the RTT signal (an RTT spike on a
      // single-threaded Sentinel IS a loop stall, reported there), so withhold it
      // here to avoid both detectors firing for the same event.
      if (live) {
        await this.detectControlPlaneSaturation(
          info,
          ctx,
          timestamp,
          cpuUtilizationSample,
          sentinelMode ? null : probeRttMs,
          cpuCounterReset,
        );
      }

      // Event-loop load saturation (valkey-io/valkey#2055): busy-fraction of
      // the event loop — the real-work busyness that raw CPU% hides. Passes the
      // same cpuUtilizationSample so the message can call out when CPU%
      // understates the load. State-based with hysteresis.
      await this.detectLoadSaturation(info, ctx, timestamp, cpuUtilizationSample);

      await this.detectRetryAmplification(info, ctx, timestamp);

      // Large-reply commandlog throughput pressure (valkey-io/valkey#2926): hot
      // commands repeatedly crossing commandlog-reply-larger-than pay the
      // large-reply logging/copy path's cost on every call — a regression
      // observed to cost up to ~25% GET throughput and still unfixed upstream.
      // Sourced from CommandLogAnalyticsService's cached LARGE-REPLY entries
      // (already polled on its own 30s cadence, so no extra COMMANDLOG call
      // here); the threshold config is fetched on a slow recheck like the COB
      // limit. State-based with per-offending-command dedupe.
      if (live) await this.detectLargeReplyPressure(ctx, timestamp);
    } catch (error) {
      // A proxy shard that is down fails every poll; the poller logs that once.
      if (!(error instanceof ProxyShardsUnavailableError)) {
        this.logger.error(`Failed to poll metrics for ${ctx.connectionName}:`, error);
      }
      if (this.tracksHotShards(ctx.connectionId)) {
        await this.detectHotShards(ctx, Date.now(), undefined);
      }
      throw error;
    } finally {
      this.crossCheckDeadline.set(ctx.connectionId, null);
      if (replicationSample) {
        await this.detectReplicationDivergence(replicationSample, ctx).catch((err) => {
          this.logger.error(`Failed to detect replication divergence for ${ctx.connectionName}:`, err);
        });
      }
      const sentinel = sentinelDivergence ? this.sentinelDivergenceTargets(ctx) : null;
      const scope = sentinel ? sentinel.scope : divergenceTargets;
      if (sentinel) fanoutGap = sentinel.gap;
      if (scope) {
        await this.detectTopologyAnomalies(ctx, scope, fanoutGap, topology).catch((err) => {
          this.logger.error(`Failed to check ${ctx.connectionName}'s other nodes:`, err);
        });
      } else {
        this.clearFanoutNodeSignals(ctx.connectionId);
        if (fanoutGap) this.recordFanoutCoverage(ctx, topology, { ...EMPTY_FANOUT, ...fanoutGap });
      }
      this.openDivergenceReads.delete(ctx.connectionId);
      this.crossCheckDeadline.delete(ctx.connectionId);
    }
  }

  private static readonly TOPOLOGY_READS = 'anomaly';
  private static readonly READER_TOPOLOGY_READ_MS = 5_000;
  private static readonly FANOUT_INFO_SECTIONS = ['clients', 'memory', 'stats', 'replication', 'persistence'] as const;
  private static readonly CLIENT_SATURATION_WARN = 0.8;
  private static readonly CLIENT_SATURATION_CRIT = 0.95;
  private static readonly SATURATION_RANK = { none: 0, warning: 1, critical: 2 } as const;

  private async detectConnectionChurn(
    ctx: ConnectionContext,
    info: Record<string, string>,
    buffers: Map<MetricType, MetricBuffer>,
    detectors: Map<MetricType, SpikeDetector>,
    timestamp: number,
  ): Promise<void> {
    const totalReceived = this.parseNumber(info.total_connections_received);
    const connectedClients = this.parseNumber(info.connected_clients);
    if (totalReceived === null || connectedClients === null) {
      this.lastChurnReading.delete(ctx.connectionId);
      this.connectionChurnSamples.delete(ctx.connectionId);
      return;
    }

    const reading = { totalReceived, connectedClients, timestamp };
    const sample = computeConnectionChurn(this.lastChurnReading.get(ctx.connectionId), reading);
    this.lastChurnReading.set(ctx.connectionId, reading);
    this.connectionChurnSamples.set(ctx.connectionId, sample);
    if (sample.connectsPerSec === null) {
      detectors.get(MetricType.CONNECTION_CHURN)?.resetRun();
      return;
    }

    if (!buffers.has(MetricType.CONNECTION_CHURN)) {
      buffers.set(MetricType.CONNECTION_CHURN, new MetricBuffer(MetricType.CONNECTION_CHURN));
      detectors.set(
        MetricType.CONNECTION_CHURN,
        new SpikeDetector(MetricType.CONNECTION_CHURN, {
          warningZScore: 3,
          criticalZScore: 5,
          consecutiveRequired: 2,
          cooldownMs: 60000,
        }),
      );
    }

    const buffer = buffers.get(MetricType.CONNECTION_CHURN)!;
    const detector = detectors.get(MetricType.CONNECTION_CHURN)!;
    const perOpBuffer =
      this.churnPerOpBuffers.get(ctx.connectionId) ?? new MetricBuffer(MetricType.CONNECTION_CHURN);
    this.churnPerOpBuffers.set(ctx.connectionId, perOpBuffer);
    const perOp = connectsPerOp(
      sample.connectsPerSec,
      this.parseNumber(info.instantaneous_ops_per_sec),
    );
    buffer.addSample(sample.connectsPerSec, timestamp);
    perOpBuffer.addSample(perOp, timestamp);
    const threshold = detector.getConfig().warningZScore;
    const elevated =
      buffer.getZScore(sample.connectsPerSec) >= threshold &&
      perOpBuffer.getZScore(perOp) >= threshold;
    if (!elevated || !isChurnWithFlatPopulation(sample)) {
      detector.resetRun();
      return;
    }

    const anomaly = detector.detect(buffer, sample.connectsPerSec, timestamp);
    if (!anomaly) return;

    anomaly.connectionId = ctx.connectionId;
    anomaly.message =
      `Connection churn: ${sample.connectsPerSec.toFixed(1)} new connections/s ` +
      `(baseline ${anomaly.baseline.toFixed(1)}/s) while connected_clients does not grow ` +
      `(now ${sample.connectedClients}) — clients are reconnecting instead of reusing connections`;
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${anomaly.message}`);
    await this.addSpikeAnomaly(anomaly, ctx);
  }

  getConnectionChurnSample(connectionId: string): ConnectionChurnSample | undefined {
    return this.connectionChurnSamples.get(connectionId);
  }

  /**
   * Detect connected_clients approaching maxclients (valkey-io/valkey#3918).
   * Once the pool is exhausted, new connections — including operator/monitoring
   * sessions — are refused, so warning early gives time to shed load or connect
   * over a reserved/unix socket before that happens.
   *
   * State-based with hysteresis: emits only when saturation ESCALATES
   * (none→warning, none/warning→critical), never on every poll while steady, and
   * re-arms when it falls back below the warning threshold — so a busy-but-stable
   * server doesn't spam alerts.
   */
  private async detectClientSaturation(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    const connected = this.parseNumber(info.connected_clients);
    const maxClients = this.parseNumber(info.maxclients);
    if (connected === null || maxClients === null || maxClients <= 0) return;

    const ratio = connected / maxClients;
    const level: 'none' | 'warning' | 'critical' =
      ratio >= AnomalyService.CLIENT_SATURATION_CRIT
        ? 'critical'
        : ratio >= AnomalyService.CLIENT_SATURATION_WARN
          ? 'warning'
          : 'none';

    const prev = this.clientSaturationLevel.get(ctx.connectionId) ?? 'none';
    const escalated = AnomalyService.SATURATION_RANK[level] > AnomalyService.SATURATION_RANK[prev];

    // Only alert on escalation; de-escalation / steady state stays quiet.
    if (escalated) {
      const pct = (ratio * 100).toFixed(1);
      const severity = level === 'critical' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING;
      const event: AnomalyEvent = {
        id: randomUUID(),
        timestamp,
        // Dedicated metric type (not CONNECTIONS) so the correlator's CONNECTION_LEAK
        // rule doesn't misdiagnose steady high saturation as a connection leak.
        metricType: MetricType.CLIENT_SATURATION,
        anomalyType: AnomalyType.SPIKE,
        severity,
        value: connected,
        baseline: maxClients,
        zScore: 0,
        stdDev: 0,
        threshold: Math.floor(maxClients * AnomalyService.CLIENT_SATURATION_WARN),
        message:
          `${severity === AnomalySeverity.CRITICAL ? 'CRITICAL' : 'WARNING'}: Client connections at ` +
          `${connected}/${maxClients} (${pct}% of maxclients). When the limit is reached new ` +
          `connections — including operator and monitoring sessions — are refused. ` +
          `Investigate for a connection leak/storm, raise maxclients, or connect over a reserved/unix socket.`,
        resolved: false,
        connectionId: ctx.connectionId,
      };
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
      await this.addLatchedAnomaly(
        event,
        ctx,
        ctx.connectionId,
        this.clientSaturationRearm(ctx.connectionId, prev),
        () => this.forgetClientSaturationEvent(ctx.connectionId, event.id),
      );
      this.clientSaturationEventIds.set(ctx.connectionId, [
        ...(this.clientSaturationEventIds.get(ctx.connectionId) ?? []),
        event.id,
      ]);
    }

    // Advance the level last: on steady/de-escalation this re-arms alerting on recovery.
    this.clientSaturationLevel.set(ctx.connectionId, level);
    if (level === 'none') await this.settleEvents(this.clientSaturationEventIds, ctx.connectionId);
  }

  private async settleEvents(
    eventIds: Map<string, string[]>,
    connectionId: string,
  ): Promise<void> {
    const ids = eventIds.get(connectionId);
    if (!ids) return;
    const pending: string[] = [];
    for (const id of ids) {
      if ((await this.resolveAnomalyOutcome(id)) === 'retry') pending.push(id);
    }
    if (pending.length > 0) eventIds.set(connectionId, pending);
    else eventIds.delete(connectionId);
  }

  private reclaimRemovedConnection(connectionId: string): boolean {
    if (!this.connectionRegistry.getConfig(connectionId)) return false;
    this.removedConnectionSweeps.delete(connectionId);
    return true;
  }

  private async adoptOpenEvents(ctx: ConnectionContext, timestamp: number): Promise<void> {
    const { connectionId } = ctx;
    if (this.openEventsAdopted.has(connectionId)) return;
    if (!this.reclaimRemovedConnection(connectionId)) return;
    const retry = this.openEventsRetry.get(connectionId);
    if (retry && timestamp < retry.at) return;
    try {
      const open = new Map<MetricType, StoredAnomalyEvent[]>();
      for (const metricType of [...ADOPTED_METRICS, ...NODE_ADOPTED_METRICS]) {
        open.set(metricType, await this.readOpenEvents(connectionId, metricType));
      }
      // Read apart from ADOPTED_METRICS: only the empty primary rows are picked up, and a removed
      // connection's other cluster_topology rows are not closed by the removal sweep.
      const emptyPrimaryRows = (await this.readOpenEvents(connectionId, MetricType.CLUSTER_TOPOLOGY)).filter(
        (event) => event.dedupeKey?.startsWith(EMPTY_SHARD_PRIMARY_KEY),
      );
      if (!this.connectionRegistry.getConfig(connectionId)) return;
      const rows = (metricType: MetricType) => open.get(metricType) ?? [];

      const tracked = this.clientSaturationEventIds.get(connectionId) ?? [];
      const untracked = rows(MetricType.CLIENT_SATURATION)
        .map((e) => e.id)
        .filter((id) => !tracked.includes(id));
      if (untracked.length > 0) {
        this.clientSaturationEventIds.set(connectionId, [...tracked, ...untracked]);
      }
      this.seedClientSaturationLevel(connectionId, rows(MetricType.CLIENT_SATURATION));
      const seedRows = (metricType: MetricType) => rows(metricType).filter((e) => !e.nodeAddr);
      this.adoptBacklogEvents(connectionId, seedRows(MetricType.BACKLOG_COVERAGE_RISK));
      this.adoptResyncEvents(connectionId, seedRows(MetricType.RESYNC_ESCALATION));
      this.holdNodeOpenEvents(connectionId, {
        backlog: rows(MetricType.BACKLOG_COVERAGE_RISK),
        resync: rows(MetricType.RESYNC_ESCALATION),
        fork: rows(MetricType.FORK_MEMORY_RISK),
        cob: rows(MetricType.REPL_BUFFER_PRESSURE),
      });
      this.adoptReshardEvents(connectionId, rows(MetricType.RESHARD_SHARD_SKEW));
      this.adoptHotShardEvents(connectionId, rows(MetricType.HOT_SHARD));
      this.adoptTopologyDivergenceEvents(
        connectionId,
        rows(MetricType.TOPOLOGY_DIVERGENCE),
        this.topologyEventStores.divergence,
      );
      this.adoptTopologyDivergenceEvents(
        connectionId,
        rows(MetricType.PARTIAL_MEMBERSHIP),
        this.topologyEventStores.partial,
      );
      if (!this.slotEventsLoaded.has(connectionId)) {
        this.adoptReplicaSlotEvents(connectionId, rows(MetricType.REPLICA_SLOT_STATE));
      }
      this.adoptSlotMigrationEvents(
        connectionId,
        rows(MetricType.SLOT_MIGRATION),
        this.slotMigrationEventIds,
      );
      this.adoptSlotMigrationEvents(
        connectionId,
        rows(MetricType.SLOT_MIGRATION_STUCK).filter((event) =>
          event.dedupeKey?.startsWith(STUCK_SLOT_MIGRATION_KEY),
        ),
        this.stuckSlotMigrationEventIds,
      );
      if (rows(MetricType.RAFT_HEALTH).some((e) => e.severity === AnomalySeverity.CRITICAL)) {
        this.raftLeaderlessActive.set(connectionId, true);
      }
      this.adoptRaftFlappingEvents(connectionId, rows(MetricType.RAFT_HEALTH), timestamp);
      this.adoptPrimaryReplicaEvents(
        connectionId,
        rows(MetricType.PRIMARY_WITHOUT_REPLICAS),
        timestamp,
      );
      this.adoptEmptyShardPrimaryEvents(connectionId, emptyPrimaryRows);
      this.openEventsAdopted.add(connectionId);
      this.openEventsRetry.delete(connectionId);
    } catch (err) {
      const delayMs = Math.min(
        (retry?.delayMs ?? this.getIntervalMs()) * 2,
        OPEN_EVENTS_MAX_RETRY_MS,
      );
      this.openEventsRetry.set(connectionId, { at: timestamp + delayMs, delayMs });
      this.logger.warn(
        `Failed to read open events for ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private openEventLevel(open: StoredAnomalyEvent[]): 'none' | 'warning' | 'critical' {
    if (open.length === 0) return 'none';
    return open.some((e) => e.severity === AnomalySeverity.CRITICAL) ? 'critical' : 'warning';
  }

  private seedClientSaturationLevel(connectionId: string, open: StoredAnomalyEvent[]): void {
    const level = this.openEventLevel(open);
    const current = this.clientSaturationLevel.get(connectionId) ?? 'none';
    if (AnomalyService.SATURATION_RANK[level] > AnomalyService.SATURATION_RANK[current]) {
      this.clientSaturationLevel.set(connectionId, level);
    }
  }

  private holdNodeOpenEvents(connectionId: string, open: PendingNodeEvents): void {
    const byNode = new Map<string, PendingNodeEvents>();
    for (const kind of Object.keys(open) as (keyof PendingNodeEvents)[]) {
      for (const event of open[kind]) {
        if (!event.nodeAddr) continue;
        const pending = byNode.get(event.nodeAddr) ?? { backlog: [], resync: [], fork: [], cob: [] };
        pending[kind].push(event);
        byNode.set(event.nodeAddr, pending);
      }
    }
    if (byNode.size > 0) this.pendingNodeOpenEvents.set(connectionId, byNode);
  }

  private pendingEventsOf(pending: PendingNodeEvents): StoredAnomalyEvent[] {
    return [...pending.backlog, ...pending.resync, ...pending.fork, ...pending.cob];
  }

  private adoptNodeOpenEvents(connectionId: string, key: string, nodeAddr: string): void {
    const byNode = this.pendingNodeOpenEvents.get(connectionId);
    const pending = byNode?.get(nodeAddr);
    if (!byNode || !pending) return;
    byNode.delete(nodeAddr);
    if (byNode.size === 0) this.pendingNodeOpenEvents.delete(connectionId);
    this.adoptBacklogEvents(key, pending.backlog);
    this.adoptResyncEvents(key, pending.resync);
    this.adoptNodeForkEvents(key, pending.fork);
    this.adoptNodeCobEvents(key, pending.cob);
  }

  private adoptNodeForkEvents(key: string, open: StoredAnomalyEvent[]): void {
    if (open.length === 0) return;
    const restored = open
      .map((event) =>
        restoredForkMemoryState(
          event.severity === AnomalySeverity.CRITICAL ? 'critical' : 'warning',
          event.dedupeKey === 'projected-fork-oom' ? 'projected-fork-oom' : 'live-cow-oom',
          event.id,
        ),
      )
      .reduce((a, b) => (forkAlertScore(b) > forkAlertScore(a) ? b : a));
    this.forkMemoryState.set(key, restored);
    this.trackAdoptedNodeEvents(key, open);
  }

  private adoptNodeCobEvents(key: string, open: StoredAnomalyEvent[]): void {
    if (open.length === 0) return;
    const state = this.cobState.get(key) ?? createCobConnectionState();
    const restored = createRestoredCobLevels();
    for (const event of open) {
      const level = event.severity === AnomalySeverity.CRITICAL ? 'critical' : 'warning';
      holdRestoredCobFinding(state, restored, event.dedupeKey, level, event.timestamp);
    }
    this.cobState.set(key, state);
    if (restored.aggregate) this.restoredCobLevel.set(key, restored);
    this.trackAdoptedNodeEvents(key, open);
  }

  private trackAdoptedNodeEvents(key: string, open: StoredAnomalyEvent[]): void {
    const oldestFirst = [...open].sort((a, b) => a.timestamp - b.timestamp);
    for (const event of oldestFirst) {
      this.trackFanoutNodeEvent(key, event.id, `${event.metricType}:${event.dedupeKey ?? ''}`);
    }
  }

  private closePendingNodeEvents(connectionId: string, active: Set<string>): void {
    const byNode = this.pendingNodeOpenEvents.get(connectionId);
    if (!byNode) return;
    for (const [nodeAddr, pending] of [...byNode]) {
      if (active.has(topologyStateKey(connectionId, nodeAddr))) continue;
      for (const event of this.pendingEventsOf(pending)) this.closeLater(event.id);
      byNode.delete(nodeAddr);
    }
    if (byNode.size === 0) this.pendingNodeOpenEvents.delete(connectionId);
  }

  private pendingNodeEventIds(connectionId: string): string[] {
    return [...(this.pendingNodeOpenEvents.get(connectionId)?.values() ?? [])].flatMap((pending) =>
      this.pendingEventsOf(pending).map((event) => event.id),
    );
  }

  private adoptBacklogEvents(key: string, open: StoredAnomalyEvent[]): void {
    this.seedBacklogCoverageLevel(key, open);
    const current = this.backlogCoverageEventIds.get(key);
    const stale = open.map((e) => e.id).filter((id) => id !== current);
    if (stale.length > 0) this.staleBacklogEventIds.set(key, stale);
  }

  private seedBacklogCoverageLevel(connectionId: string, open: StoredAnomalyEvent[]): void {
    const level = this.openEventLevel(open);
    if (level === 'none') return;
    const coverage = this.backlogCoverage.get(connectionId) ?? createBacklogCoverageState();
    if (AnomalyService.SATURATION_RANK[level] > AnomalyService.SATURATION_RANK[coverage.level]) {
      coverage.level = level;
    }
    this.backlogCoverage.set(connectionId, coverage);
  }

  private adoptResyncEvents(connectionId: string, open: StoredAnomalyEvent[]): void {
    const tracked = this.resyncEscalationEvents.get(connectionId) ?? [];
    const untracked = open
      .filter((e) => !tracked.some((t) => t.id === e.id))
      .map((e) => ({ id: e.id, addr: e.replicaAddr ?? null, since: e.timestamp }));
    if (untracked.length > 0) {
      this.resyncEscalationEvents.set(connectionId, [...tracked, ...untracked]);
    }
  }

  private adoptRaftFlappingEvents(
    connectionId: string,
    open: StoredAnomalyEvent[],
    timestamp: number,
  ): void {
    const tracked = this.raftFlappingEventIds.get(connectionId) ?? [];
    const untracked = open
      .filter((e) => e.severity === AnomalySeverity.WARNING)
      .map((e) => e.id)
      .filter((id) => !tracked.includes(id));
    if (untracked.length > 0) {
      this.raftFlappingEventIds.set(connectionId, [...tracked, ...untracked]);
      this.raftLastElectionAt.set(connectionId, timestamp);
    }
  }

  private adoptReshardEvents(connectionId: string, open: StoredAnomalyEvent[]): void {
    const tracked = new Set(this.reshardSkewEventIds.get(connectionId)?.values());
    const untracked = open
      .filter((e) => !tracked.has(e.id))
      .sort((a, b) => b.timestamp - a.timestamp);
    const [newest, ...older] = untracked.filter((e) => !e.nodeAddr);
    if (newest) this.adoptedReshardEventIds.set(connectionId, newest.id);
    for (const event of older) this.closeLater(event.id);
    const byNode = this.adoptedNodeReshardEventIds.get(connectionId) ?? new Map<string, string>();
    for (const event of untracked) {
      if (!event.nodeAddr) continue;
      const adopted = byNode.get(event.nodeAddr);
      if (adopted === undefined) byNode.set(event.nodeAddr, event.id);
      else if (adopted !== event.id) this.closeLater(event.id);
    }
    if (byNode.size > 0) this.adoptedNodeReshardEventIds.set(connectionId, byNode);
  }

  private closeLater(id: string): void {
    const now = Date.now();
    this.persistenceOutbox.enqueueResolve(id, now, now);
  }

  private claimAdoptedReshardEvent(connectionId: string, shardId: string): void {
    const id = this.adoptedReshardEventIds.get(connectionId);
    if (!id) return;
    this.adoptedReshardEventIds.delete(connectionId);
    this.bindAdoptedReshardEvent(connectionId, shardId, id);
  }

  private takeAdoptedNodeReshardEvent(connectionId: string, nodeAddr: string): string | undefined {
    const byNode = this.adoptedNodeReshardEventIds.get(connectionId);
    const id = byNode?.get(nodeAddr);
    if (!id) return undefined;
    byNode!.delete(nodeAddr);
    if (byNode!.size === 0) this.adoptedNodeReshardEventIds.delete(connectionId);
    return id;
  }

  private bindAdoptedReshardEvent(connectionId: string, shardId: string, id: string): void {
    const eventIds = this.reshardSkewEventIds.get(connectionId) ?? new Map<string, string>();
    const signature = reshardSkewSignature({ shardId });
    if (eventIds.has(signature)) this.closeLater(id);
    else eventIds.set(signature, id);
    this.reshardSkewEventIds.set(connectionId, eventIds);
  }

  /**
   * Holds the open empty primary events of a connection, newest per signature, until the reader
   * of its cluster takes them over; the older ones are closed.
   */
  private adoptEmptyShardPrimaryEvents(connectionId: string, open: StoredAnomalyEvent[]): void {
    const tracked = new Set([...this.emptyShardPrimaryEventOwners.keys()]);
    const adopted = this.adoptedEmptyShardPrimaryEvents.get(connectionId) ?? new Map<string, string>();
    for (const event of [...open].sort((a, b) => b.timestamp - a.timestamp)) {
      if (tracked.has(event.id)) continue;
      const signature = event.dedupeKey!.slice(EMPTY_SHARD_PRIMARY_KEY.length);
      const kept = adopted.get(signature);
      if (kept === event.id) continue;
      if (kept !== undefined) {
        this.closeLater(event.id);
        continue;
      }
      adopted.set(signature, event.id);
      this.emptyShardPrimaryEventOwners.set(event.id, connectionId);
    }
    if (adopted.size > 0) this.adoptedEmptyShardPrimaryEvents.set(connectionId, adopted);
  }

  /**
   * Moves the open empty primary events picked up by the connections of the reader's cluster into
   * the cluster's events. One event is kept per signature; another one is closed.
   */
  private takeOverEmptyShardPrimaryEvents(readerId: string, filedUnder: string, eventIds: Map<string, string>): void {
    if (this.adoptedEmptyShardPrimaryEvents.size === 0) return;
    const members = new Set([filedUnder, readerId, ...(this.clusterIdentity?.clusterConnectionIds(readerId) ?? [])]);
    for (const member of members) {
      const adopted = this.adoptedEmptyShardPrimaryEvents.get(member);
      if (!adopted) continue;
      this.adoptedEmptyShardPrimaryEvents.delete(member);
      for (const [signature, id] of adopted) {
        const kept = eventIds.get(signature);
        if (kept === undefined) eventIds.set(signature, id);
        else if (kept !== id) {
          this.closeLater(id);
          this.emptyShardPrimaryEventOwners.delete(id);
        }
      }
    }
  }

  private adoptReplicaSlotEvents(connectionId: string, open: StoredAnomalyEvent[]): void {
    const eventIds = this.replicaSlotEventIds.get(connectionId) ?? new Map<string, string>();
    const tracked = new Set(eventIds.values());
    const legacy: LegacyReplicaSlotEvent[] = [];
    for (const event of [...open].sort((a, b) => a.timestamp - b.timestamp)) {
      if (tracked.has(event.id)) continue;
      const signature = event.dedupeKey;
      if (signature === undefined) {
        legacy.unshift({ id: event.id, message: event.message });
        continue;
      }
      const previous = eventIds.get(signature);
      if (previous && tracked.has(previous)) this.closeLater(event.id);
      else if (previous !== event.id) {
        if (previous) this.closeLater(previous);
        eventIds.set(signature, event.id);
      }
    }
    if (eventIds.size > 0) this.replicaSlotEventIds.set(connectionId, eventIds);
    if (legacy.length > 0) {
      this.legacyReplicaSlotEvents.set(connectionId, legacy);
      this.legacyReplicaSlotRead.delete(connectionId);
    }
    if (this.clusterIdentity && (eventIds.size > 0 || legacy.length > 0)) {
      this.unmergedSlotEvents.add(connectionId);
    }
  }

  private async loadClusterSlotEvents(ctx: ConnectionContext): Promise<boolean> {
    if (!this.clusterIdentity) return true;
    const readerId = ctx.connectionId;
    const members = new Set([readerId, ...this.clusterIdentity.clusterConnectionIds(readerId)]);
    const filedUnder = this.clusterIdentity.eventConnectionOf(readerId);
    try {
      for (const member of members) {
        if (this.openEventsAdopted.has(member) || this.slotEventsLoaded.has(member)) continue;
        if (member !== filedUnder && !this.asksReplicasForOwnLine(member)) continue;
        const open = await this.readOpenEvents(member, MetricType.REPLICA_SLOT_STATE);
        if (!this.connectionRegistry.getConfig(member)) continue;
        this.adoptReplicaSlotEvents(member, open);
        this.slotEventsLoaded.add(member);
      }
      return true;
    } catch (err) {
      this.logger.debug(
        `Failed to read open replica slot events for the cluster of ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  private takeOverMemberSlotEvents(readerId: string, scope: string): void {
    if (this.unmergedSlotEvents.size === 0 || !this.clusterIdentity) return;
    const members = new Set([readerId, ...this.clusterIdentity.clusterConnectionIds(readerId)]);
    for (const member of members) {
      if (!this.unmergedSlotEvents.has(member) || member === scope) continue;
      this.unmergedSlotEvents.delete(member);
      if (!this.asksReplicasForOwnLine(member)) {
        const ownNodeId = this.knownNodeIdOf(member);
        if (ownNodeId === undefined) this.slotEventsTakenWhole.add(member);
        this.moveSlotEvents(member, scope, (signature) => needsOwnLineOfAnotherNode(signature, ownNodeId));
        continue;
      }
      this.moveSlotEvents(member, scope);
      const legacy = this.legacyReplicaSlotEvents.get(member) ?? [];
      if (legacy.length > 0) {
        const owners = this.connectionClaims(this.replicaSlotEventOwners, scope, () => new Map<string, string>());
        legacy.forEach((event) => owners.set(event.id, member));
        this.legacyReplicaSlotEvents.set(scope, [...(this.legacyReplicaSlotEvents.get(scope) ?? []), ...legacy]);
        this.legacyReplicaSlotRead.delete(scope);
      }
      this.replicaSlotEventIds.delete(member);
      this.legacyReplicaSlotEvents.delete(member);
      this.legacyReplicaSlotRead.delete(member);
    }
  }

  private leaveSlotEventsToReader(connectionId: string, scope: string, ownNodeId: string | undefined): void {
    if (scope === connectionId || !this.clusterIdentity) return;
    if (this.slotEventsTakenWhole.delete(connectionId)) this.takeBackOwnSlotEvents(connectionId, scope, ownNodeId);
    if (!this.unmergedSlotEvents.has(connectionId)) return;
    const readerAsksReplicas = this.clusterIdentity
      .clusterConnectionIds(connectionId)
      .some((member) => this.asksReplicasForOwnLine(member));
    if (!readerAsksReplicas) return;
    this.unmergedSlotEvents.delete(connectionId);
    this.moveSlotEvents(connectionId, scope, (signature) => needsOwnLineOfAnotherNode(signature, ownNodeId));
  }

  private takeBackOwnSlotEvents(connectionId: string, scope: string, ownNodeId: string | undefined): void {
    const owners = this.replicaSlotEventOwners.get(scope);
    const own = [...(this.replicaSlotEventIds.get(scope) ?? [])].filter(
      ([signature, id]) => owners?.get(id) === connectionId && !needsOwnLineOfAnotherNode(signature, ownNodeId),
    );
    if (own.length === 0) return;
    const eventIds = this.connectionClaims(this.replicaSlotEventIds, connectionId, () => new Map<string, string>());
    for (const [signature, id] of own) {
      this.replicaSlotEventIds.get(scope)?.delete(signature);
      this.activeReplicaSlotAnomalies.get(scope)?.delete(signature);
      owners?.delete(id);
      if (eventIds.has(signature)) this.closeLater(id);
      else eventIds.set(signature, id);
    }
  }

  private moveSlotEvents(member: string, scope: string, moves: (signature: string) => boolean = () => true): void {
    const held = this.replicaSlotEventIds.get(member);
    const moving = [...(held ?? [])].filter(([signature]) => moves(signature));
    if (!held || moving.length === 0) return;
    const eventIds = this.connectionClaims(this.replicaSlotEventIds, scope, () => new Map<string, string>());
    const owners = this.connectionClaims(this.replicaSlotEventOwners, scope, () => new Map<string, string>());
    for (const [signature, id] of moving) {
      held.delete(signature);
      const kept = eventIds.get(signature);
      if (kept !== undefined && kept !== id) {
        this.closeLater(id);
        continue;
      }
      eventIds.set(signature, id);
      owners.set(id, member);
    }
    if (held.size === 0) this.replicaSlotEventIds.delete(member);
  }

  private knownNodeIdOf(connectionId: string): string | undefined {
    return (
      this.connectionRegistry.getObservedNodeId(connectionId) ??
      this.connectionRegistry.getConfig(connectionId)?.membership?.nodeId
    );
  }

  private ownedSlotEventId(owners: Map<string, string>, connectionId: string): string {
    const id = randomUUID();
    owners.set(id, connectionId);
    return id;
  }

  private forgetUntrackedSlotEventOwners(scope: string): void {
    const owners = this.replicaSlotEventOwners.get(scope);
    if (!owners) return;
    const tracked = new Set([
      ...(this.replicaSlotEventIds.get(scope)?.values() ?? []),
      ...(this.legacyReplicaSlotEvents.get(scope) ?? []).map((event) => event.id),
    ]);
    for (const id of [...owners.keys()]) {
      if (!tracked.has(id)) owners.delete(id);
    }
  }

  private releaseSlotEventsOwnedBy(connectionId: string, scope: string): string[] {
    const owners = this.replicaSlotEventOwners.get(scope);
    const owned = new Set([...(owners ?? [])].filter(([, owner]) => owner === connectionId).map(([id]) => id));
    if (owned.size === 0) return [];
    owned.forEach((id) => owners?.delete(id));
    const eventIds = this.replicaSlotEventIds.get(scope);
    for (const [signature, id] of [...(eventIds ?? [])]) {
      if (!owned.has(id)) continue;
      eventIds?.delete(signature);
      this.activeReplicaSlotAnomalies.get(scope)?.delete(signature);
    }
    const legacy = (this.legacyReplicaSlotEvents.get(scope) ?? []).filter((event) => !owned.has(event.id));
    if (legacy.length > 0) this.legacyReplicaSlotEvents.set(scope, legacy);
    else this.legacyReplicaSlotEvents.delete(scope);
    return [...owned];
  }

  private claimLegacyReplicaSlotEvents(
    connectionId: string,
    findings: ReplicaSlotAnomaly[],
    unseenReplicaIds: Set<string>,
  ): void {
    const legacy = this.legacyReplicaSlotEvents.get(connectionId);
    if (!legacy) return;
    const eventIds = this.replicaSlotEventIds.get(connectionId) ?? new Map<string, string>();
    const signatures = new Map(
      findings.map((a) => [this.legacyReplicaSlotMessage(a), replicaSlotSignature(a)]),
    );
    const unclaimed: LegacyReplicaSlotEvent[] = [];
    for (const event of legacy) {
      const signature = signatures.get(event.message);
      if (signature === undefined) unclaimed.push(event);
      else if (eventIds.has(signature)) this.closeLater(event.id);
      else eventIds.set(signature, event.id);
    }
    if (eventIds.size > 0) this.replicaSlotEventIds.set(connectionId, eventIds);
    const sawEveryReplica = unseenReplicaIds.size === 0;
    if (sawEveryReplica) unclaimed.forEach((event) => this.closeLater(event.id));
    if (sawEveryReplica || unclaimed.length === 0) this.legacyReplicaSlotEvents.delete(connectionId);
    else this.legacyReplicaSlotEvents.set(connectionId, unclaimed);
  }

  private forgetClientSaturationEvent(connectionId: string, eventId: string): void {
    const tracked = this.clientSaturationEventIds.get(connectionId) ?? [];
    const remaining = tracked.filter((id) => id !== eventId);
    if (remaining.length > 0) this.clientSaturationEventIds.set(connectionId, remaining);
    else this.clientSaturationEventIds.delete(connectionId);
  }

  private clientSaturationRearm(
    connectionId: string,
    previous: 'none' | 'warning' | 'critical',
  ): () => void {
    return rearmLevel(
      AnomalyService.SATURATION_RANK,
      previous,
      () => this.clientSaturationLevel.get(connectionId) ?? 'none',
      (level) => this.clientSaturationLevel.set(connectionId, level),
    );
  }

  /**
   * Connection-exhaustion / admin-lockout risk (valkey-io/valkey#3944). Distinct
   * from the saturation signal above: this one requires the pressure to be
   * SUSTAINED, and escalates to CRITICAL the moment `rejected_connections`
   * actually moves — the difference between "headroom is nearly gone" and
   * "connections, including yours, are being refused right now".
   *
   * Emits on escalation only; the detector owns the streak and hysteresis.
   */
  private async detectClientLockoutRisk(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    let state = this.clientLockoutState.get(ctx.connectionId);
    if (state === undefined) {
      state = createClientLockoutState();
      this.clientLockoutState.set(ctx.connectionId, state);
    }

    this.noteClientRefusals(info, ctx, timestamp);
    const finding = evaluateClientLockout(state, {
      connectedClients: this.parseNumber(info.connected_clients),
      maxClients: this.parseNumber(info.maxclients),
      rejectedConnections: this.parseNumber(info.rejected_connections),
      blockedClients: this.parseNumber(info.blocked_clients),
    });
    if (finding === null) {
      return;
    }

    const event = this.buildClientLockoutEvent(ctx, timestamp, finding);
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    await this.addLatchedAnomaly(
      event,
      ctx,
      ctx.connectionId,
      clientLockoutRearm(state, finding.level),
    );
    commitClientLockoutLevel(state, finding.level);
  }

  // New refusals at maxclients, for config_tune. A poll whose maxclients cannot be read
  // leaves the count where it was, so refusals in the gap show on the next one.
  private noteClientRefusals(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): void {
    const rejected = this.parseNumber(info.rejected_connections);
    const maxClients = this.parseNumber(info.maxclients);
    if (rejected === null || maxClients === null || maxClients <= 0) return;
    const seen = this.clientRejectedSeen.get(ctx.connectionId);
    this.clientRejectedSeen.set(ctx.connectionId, rejected);
    // The first read, or a counter reset by a restart.
    if (seen === undefined || rejected <= seen) return;
    const previous = this.clientRefusalHeld.get(ctx.connectionId);
    const going =
      previous !== undefined &&
      previous.maxClients === maxClients &&
      timestamp - previous.lastAt <= CLIENT_REFUSAL_HOLD_MS;
    this.clientRefusalHeld.set(ctx.connectionId, {
      nodeAddr: `${ctx.host}:${ctx.port}`,
      maxClients,
      refused: (going ? previous.refused : 0) + rejected - seen,
      lastAt: timestamp,
    });
  }

  /**
   * Nodes of this connection's cluster (the seed and its members) that refused connections at
   * maxclients in the last CLIENT_REFUSAL_HOLD_MS.
   */
  clientRefusals(connectionId: string): ClientRefusalHeld[] {
    const peers = new Set(this.slotMovePeersOf(connectionId));
    const now = Date.now();
    return [...this.clientRefusalHeld]
      .filter(([key, held]) => peers.has(key) && now - held.lastAt <= CLIENT_REFUSAL_HOLD_MS)
      .map(([, held]) => ({ ...held }));
  }

  /**
   * Nodes of this connection's cluster whose large-reply log holds hot commands now, with the
   * threshold they were judged against and the largest reply.
   */
  largeReplyPressure(connectionId: string): LargeReplyHeld[] {
    const peers = new Set(this.slotMovePeersOf(connectionId));
    const now = Date.now();
    return [...this.largeReplyHeld]
      .filter(([key, held]) => peers.has(key) && now - held.at <= LARGE_REPLY_HELD_MS)
      .map(([, held]) => ({ ...held, commands: [...held.commands] }));
  }

  private buildClientLockoutEvent(
    ctx: ConnectionContext,
    timestamp: number,
    finding: ClientLockoutFinding,
  ): AnomalyEvent {
    const pct = finding.utilizationPct.toFixed(1);
    const critical = finding.level === 'critical';
    const blocked =
      finding.blockedClients !== null && finding.blockedClients > 0
        ? ` ${finding.blockedClients} client(s) are blocked, holding their slots.`
        : '';
    const trend = finding.rising ? ' The pool is still climbing.' : '';

    // WARNING now has TWO distinct causes, and they need different copy. CRITICAL
    // requires refusals AND sustained utilization, so a non-critical finding with
    // refusals is the refusal-only case: utilization may be far below the ceiling
    // and `streak` may be 0. Reusing the saturation headline there claimed the pool
    // had held above the threshold for zero polls and never mentioned the refusals,
    // giving the operator the wrong condition and the wrong remedy.
    let headline: string;
    if (critical) {
      headline =
        `CRITICAL: ${finding.connectedClients}/${finding.maxClients} clients (${pct}% of ` +
        `maxclients) and ${finding.rejectedDelta} new connection(s) refused since the last ` +
        `poll — the instance is turning connections away right now, including admin and ` +
        `control-plane sessions.`;
    } else if (finding.rejectedDelta > 0) {
      headline =
        `WARNING: ${finding.rejectedDelta} new connection(s) refused since the last poll, ` +
        `with ${finding.connectedClients}/${finding.maxClients} clients connected (${pct}% of ` +
        `maxclients). Clients were actually turned away, but utilization has not held at or ` +
        `above ${LOCKOUT_UTILIZATION_PCT}% long enough to call this a lockout — check for a ` +
        `connection burst or a client that opens more sockets than it closes. If the pressure ` +
        `persists this escalates to CRITICAL.`;
    } else {
      headline =
        `WARNING: Client connections have held at or above ${LOCKOUT_UTILIZATION_PCT}% of ` +
        `maxclients for ${finding.streak} consecutive polls (now ${finding.connectedClients}/` +
        `${finding.maxClients}, ${pct}%). Once the ceiling is reached, new connections — ` +
        `including your own admin session — are refused, leaving the instance hard to inspect ` +
        `or rescue.`;
    }

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.CLIENT_LOCKOUT_RISK,
      anomalyType: AnomalyType.SPIKE,
      severity: critical ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
      value: finding.connectedClients,
      baseline: finding.maxClients,
      zScore: 0,
      stdDev: 0,
      threshold: Math.floor((finding.maxClients * LOCKOUT_UTILIZATION_PCT) / 100),
      message:
        `${headline}${blocked}${trend} Raise \`maxclients\` (bounded by the OS \`ulimit -n\` and ` +
        `\`maxmemory-clients\`), hunt the connection leak or storm behind the climb, or — where ` +
        `available — reserve admin capacity with \`priority-net-sources\`/\`priority-maxclients\` ` +
        `so the control plane keeps a way in.`,
      resolved: false,
      connectionId: ctx.connectionId,
    };
  }

  /**
   * How often the Sentinel view is probed. Each probe costs a `SENTINEL MASTERS`
   * plus one `SENTINEL REPLICAS` per monitored master, and Sentinel topology
   * changes on failover timescales, not per second.
   */
  private static readonly SENTINEL_PROBE_INTERVAL_MS = 15_000;

  /**
   * How long Sentinel endpoint drift must persist before it is alerted. Gossip
   * and failover reconvergence legitimately shuffle recorded addresses for a
   * short window and then settle; genuine drift does not.
   */
  private static readonly SENTINEL_DRIFT_MIN_PERSIST_MS = 60_000;

  /**
   * Sentinel endpoint drift (valkey-io/valkey#2158): Sentinel records a node's
   * *resolved* address rather than its configured hostname, so in Kubernetes an
   * ephemeral pod IP replaces the stable announced hostname — and once the pod is
   * rescheduled, Sentinel and every client it steers point at a dead address. The
   * same issue also reports a node ending up as a replica of itself.
   *
   * Sentinel deployments only, so a cluster or plain standalone connection never
   * issues a SENTINEL command. The mode field is spelled differently per engine:
   * Valkey emits `server_mode` unless `extended-redis-compat` is on, in which case
   * it emits `redis_mode`; Redis emits `redis_mode`. Gating on `redis_mode` alone
   * left the detector silent on any default-configured Valkey Sentinel.
   */
  private async detectSentinelDrift(
    ctx: ConnectionContext,
    timestamp: number,
    info: Record<string, string>,
  ): Promise<void> {
    if (isSentinelMode(info) === false) {
      // No longer (or never) a Sentinel: drop any snapshot so the loop-stall
      // classifier cannot keep counting a stale `s_down` toward a misdirected alert.
      this.sentinelMastersSnapshot.delete(ctx.connectionId);
      this.sentinelReplicaAddrs.delete(ctx.connectionId);
      this.sentinelMastersSnapshotAt.delete(ctx.connectionId);
      this.sentinelMastersFailed.delete(ctx.connectionId);
      return;
    }

    const lastProbe = this.sentinelLastProbe.get(ctx.connectionId);
    if (
      lastProbe !== undefined &&
      timestamp - lastProbe < AnomalyService.SENTINEL_PROBE_INTERVAL_MS
    ) {
      return;
    }
    this.sentinelLastProbe.set(ctx.connectionId, timestamp);

    try {
      let masters: Awaited<ReturnType<typeof ctx.client.getSentinelMasters>>;
      try {
        masters = await ctx.client.getSentinelMasters();
      } catch (mastersErr) {
        // Only SENTINEL MASTERS itself failing leaves the fan-out without a
        // topology; a later replica read or storage error does not. Drop the
        // snapshot here rather than let the loop-stall classifier keep
        // counting an old `s_down` toward a misdirected alert from evidence
        // we can no longer confirm.
        this.sentinelMastersSnapshot.delete(ctx.connectionId);
        this.sentinelReplicaAddrs.delete(ctx.connectionId);
        this.sentinelMastersSnapshotAt.delete(ctx.connectionId);
        this.sentinelMastersFailed.add(ctx.connectionId);
        throw mastersErr;
      }
      // Share this view with the loop-stall classifier: it reads the masters'
      // `s_down`/`o_down` flags to tell a stall (loop starvation) apart from a
      // master-down-with-healthy-loop (misdirected resolution), and this is the
      // only place we fan out SENTINEL MASTERS. Refreshed on the 15s probe cadence;
      // sdown is slow-moving, so a slightly stale snapshot is acceptable.
      this.sentinelMastersSnapshot.set(ctx.connectionId, masters);
      this.sentinelMastersSnapshotAt.set(ctx.connectionId, timestamp);
      this.sentinelMastersFailed.delete(ctx.connectionId);
      const findings: SentinelDrift[] = [];
      const unreadMasters = new Set<string>();
      const replicaAddrs = new Set<string>();
      for (const master of masters) {
        // A per-master failure (the master was just removed, or Sentinel is
        // mid-failover) skips that master rather than losing the whole view.
        try {
          const replicas = await ctx.client.getSentinelReplicas(master.name);
          for (const replica of replicas) replicaAddrs.add(`${replica.ip}:${replica.port}`);
          findings.push(...detectSentinelDrift(master, replicas));
        } catch (replicaErr) {
          unreadMasters.add(master.name);
          this.logger.debug(
            `Failed to read Sentinel replicas for ${master.name} on ${ctx.connectionName}: ${replicaErr instanceof Error ? replicaErr.message : replicaErr}`,
          );
        }
      }
      this.sentinelReplicaAddrs.set(ctx.connectionId, replicaAddrs);

      await this.applyTopologyPersistenceGate({
        ctx,
        timestamp,
        findings,
        signatureOf: sentinelDriftSignature,
        firstSeenByConn: this.sentinelDriftFirstSeen,
        activeByConn: this.activeSentinelDrifts,
        minPersistMs: AnomalyService.SENTINEL_DRIFT_MIN_PERSIST_MS,
        // Skipping a master is an observation GAP, not recovery. Without this the
        // gate would read its absent findings as resolved, clear their grace
        // window and drop them from `active` — so an intermittent replica-read
        // error during a failover could restart the 60s clock indefinitely, or
        // re-emit a finding that had already alerted. On a single-master Sentinel
        // one failed read empties the view entirely.
        preserveSignature: (signature) => {
          return unreadMasters.has(sentinelDriftSignatureMaster(signature));
        },
        buildEvent: (drift) => {
          return this.buildSentinelDriftEvent(ctx, timestamp, drift);
        },
      });
    } catch (sentinelErr) {
      // A failure past SENTINEL MASTERS (the persistence gate, for example)
      // leaves the snapshot just read in place: it is fresh, and the fan-out
      // needs it.
      this.logger.debug(
        `Failed to check Sentinel topology for ${ctx.connectionName}: ${sentinelErr instanceof Error ? sentinelErr.message : sentinelErr}`,
      );
    }
  }

  private buildSentinelDriftEvent(
    ctx: ConnectionContext,
    timestamp: number,
    drift: SentinelDrift,
  ): AnomalyEvent {
    if (drift.reason === 'stale_master_pointer') {
      return {
        id: randomUUID(),
        timestamp,
        metricType: MetricType.SENTINEL_ENDPOINT_DRIFT,
        anomalyType: AnomalyType.SPIKE,
        severity: AnomalySeverity.WARNING,
        value: 1,
        baseline: 0,
        zScore: 0,
        stdDev: 0,
        threshold: 0,
        message:
          `WARNING: Sentinel has replica ${drift.nodeName} of monitored master ` +
          `'${drift.masterName}' pointed at the raw address ${drift.endpoint}, while the group ` +
          `is otherwise announced by hostname (e.g. ${drift.expectedStyle}). That address is what ` +
          `a REPLICAOF is aimed at, so once the primary's pod or host is rescheduled the replica ` +
          `follows a dead endpoint and silently stops replicating (valkey#2158). Announce the ` +
          `primary by hostname consistently and reconcile the Sentinel config.`,
        resolved: false,
        connectionId: ctx.connectionId,
      };
    }

    const message =
      drift.reason === 'self_replication'
        ? `CRITICAL: Sentinel has ${drift.nodeName} (monitored master '${drift.masterName}') ` +
          `configured as a replica of itself at ${drift.endpoint}. It can never receive data ` +
          `from a real primary, so it silently serves a frozen dataset and is a broken failover ` +
          `target (valkey#2158). Re-point it with REPLICAOF at the real primary and reconcile ` +
          `the Sentinel config.`
        : `WARNING: Sentinel records ${drift.role} ${drift.nodeName} of monitored master ` +
          `'${drift.masterName}' under the raw address ${drift.endpoint}, while the rest of the ` +
          `group is announced by hostname (e.g. ${drift.expectedStyle}). Sentinel stores the ` +
          `resolved address rather than the configured hostname (valkey#2158), so this entry ` +
          `goes stale the moment the pod or host is rescheduled — clients and failover would ` +
          `then be steered at a dead address. Set \`replica-announce-ip\` (or enable hostname ` +
          `announcement) consistently across the group and reconcile the Sentinel config.`;

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.SENTINEL_ENDPOINT_DRIFT,
      anomalyType: AnomalyType.SPIKE,
      severity:
        drift.reason === 'self_replication' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
      value: 1,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message,
      resolved: false,
      connectionId: ctx.connectionId,
    };
  }

  private static readonly SENTINEL_TILT_WRITEUP =
    'https://github.com/BetterDB-inc/valkey-sentinel-tilt-repro';

  /**
   * Remediation shared by every loop-starvation message. Blocking DNS is the cause
   * this detector was built around, but it is NOT the only way a single-threaded
   * loop stalls - a clock step (NTP), VM pause / live migration, CPU throttling or
   * general host overload all look identical from INFO alone, and the RTT proxy also
   * folds in this monitor's own event-loop lag and network latency. So we name DNS
   * as the leading, directly-actionable cause without asserting it. Gating the DNS
   * wording on the config-hazard probe (which actually reads `resolve-hostnames`)
   * would be stronger, but that probe lives in a separate module and is not wired in
   * here. Regular hyphens only.
   */
  private static readonly SENTINEL_LOOP_STALL_REMEDIATION =
    'Loop starvation like this is most often blocking hostname resolution on the ' +
    'Sentinel main loop (resolve-hostnames yes against FQDN targets), but a clock ' +
    'step (NTP), VM pause or live migration, CPU throttling or host overload stall ' +
    "the loop the same way, and the INFO round-trip also includes this monitor's own " +
    'event-loop and network latency. If it is DNS, address monitored/announced targets ' +
    'by IP or serve those names from a local cache (peers resolving announced FQDNs are ' +
    'the ones that stall); otherwise check the host clock, scheduling and CPU.';

  /**
   * Sentinel loop-stall / TILT detection (valkey-sentinel-tilt-repro). Valkey
   * Sentinel is single-threaded, so a blocking `getaddrinfo` on the main loop (from
   * `resolve-hostnames yes` against FQDN targets) stalls it past the 2000ms TILT
   * trigger. Three signals feed one pure detector:
   *
   * - Direct TILT from `sentinel_tilt_since_seconds` (fallback `sentinel_tilt`) —
   *   highest confidence, with the authoritative duration.
   * - The INFO round-trip (`probeRttMs`) as a K-of-N leading indicator, and a
   *   timeout-with-live-TCP as the total-wedge worst case.
   * - Classification against the cached SENTINEL MASTERS view: a stall is loop
   *   starvation (likely blocking DNS); a master down while the loop is healthy is
   *   misdirected/unreachable resolution (split-horizon).
   *
   * Runs every poll (the tilt fields and RTT are already in hand), gated by
   * `isSentinelMode`. On a Sentinel the loop-stall detector OWNS the RTT signal, so
   * `pollConnection` withholds `probeRttMs` from control-plane saturation to avoid a
   * double report.
   */
  private async detectSentinelLoopStall(
    ctx: ConnectionContext,
    timestamp: number,
    info: Record<string, string>,
    probeRttMs: number | null,
    sentinelMode: boolean,
  ): Promise<void> {
    this.sentinelModeLast.set(ctx.connectionId, sentinelMode);
    if (sentinelMode === false) {
      // No longer (or never) a Sentinel. Clear any active loop-stall finding by
      // running the gate with no findings (it resolves signatures that are not
      // re-emitted this pass), and drop the per-connection episode/RTT state so a
      // later return to Sentinel mode starts clean. Without this, an alert that was
      // active when the node stopped reporting Sentinel mode (a live reconfig
      // without a reconnect) would stay pinned until the connection is removed.
      this.sentinelLoopStallState.delete(ctx.connectionId);
      await this.emitSentinelLoopStallFindings(ctx, timestamp, []);
      return;
    }

    const tiltSinceSeconds = this.parseNumber(info.sentinel_tilt_since_seconds);
    const tiltFlagNum = this.parseNumber(info.sentinel_tilt);
    const tiltFlag = tiltFlagNum === null ? null : tiltFlagNum === 1;

    const findings = this.evaluateLoopStall(ctx, timestamp, {
      tiltSinceSeconds,
      tiltFlag,
      probeRttMs,
      commandTimedOut: false,
    });
    await this.emitSentinelLoopStallFindings(ctx, timestamp, findings);
  }

  /**
   * Total-wedge path: INFO stopped answering while the TCP socket stayed up. Only
   * meaningful for a connection last seen as a Sentinel, and only for a timeout (a
   * refused/reset socket is a genuinely down connection, not a stalled loop). Emits
   * a wedge finding and lets `pollConnection` rethrow, so the poll still fails as it
   * did before — we only add the interpretation, we do not swallow the error.
   */
  private async handleSentinelInfoTimeout(
    ctx: ConnectionContext,
    timestamp: number,
    error: unknown,
  ): Promise<void> {
    // A Sentinel that is already wedged when we first connect never produces a
    // successful INFO, so `sentinelModeLast` is never set from a live poll and the
    // very first timeout would otherwise be ignored - missing the exact worst case
    // this feature targets. Fall back to the capability detected at connect time
    // (detectCapabilities ran INFO server then). A live non-Sentinel reading
    // (known === false) always wins and suppresses the wedge path.
    const known = this.sentinelModeLast.get(ctx.connectionId);
    const isSentinel =
      known === true || (known === undefined && AnomalyService.connectionIsSentinel(ctx));
    if (isSentinel === false) {
      return;
    }
    if (AnomalyService.isCommandTimeoutError(error) === false) {
      return;
    }
    try {
      const findings = this.evaluateLoopStall(ctx, timestamp, {
        tiltSinceSeconds: null,
        tiltFlag: null,
        probeRttMs: null,
        commandTimedOut: true,
      });
      await this.emitSentinelLoopStallFindings(ctx, timestamp, findings);
    } catch (err) {
      this.logger.debug(
        `Sentinel wedge handling failed for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Folds one observation into the per-connection loop-stall state. */
  private evaluateLoopStall(
    ctx: ConnectionContext,
    timestamp: number,
    obs: {
      tiltSinceSeconds: number | null;
      tiltFlag: boolean | null;
      probeRttMs: number | null;
      commandTimedOut: boolean;
    },
  ): SentinelLoopStallFinding[] {
    const state =
      this.sentinelLoopStallState.get(ctx.connectionId) ?? createSentinelLoopStallState();
    this.sentinelLoopStallState.set(ctx.connectionId, state);

    // The masters snapshot refreshes on the slow SENTINEL probe cadence (~15s) while
    // we poll far more often. Feed the misdirected streak a fresh observation ONLY
    // when a new snapshot has arrived since it last consumed one; otherwise pass null
    // so the streak holds. This stops a single stale `s_down` from advancing the
    // streak to threshold on its own (which would misclassify a normal failover).
    const snapshot = this.sentinelMastersSnapshot.get(ctx.connectionId);
    const snapshotAt = this.sentinelMastersSnapshotAt.get(ctx.connectionId);
    let masterDownObserved: boolean | null = null;
    if (snapshot !== undefined && snapshotAt !== undefined) {
      const consumedAt = this.sentinelMastersConsumedAt.get(ctx.connectionId);
      if (consumedAt !== snapshotAt) {
        this.sentinelMastersConsumedAt.set(ctx.connectionId, snapshotAt);
        masterDownObserved = AnomalyService.sentinelMasterDown(snapshot);
      }
    }

    return evaluateSentinelLoopStall(state, {
      timestamp,
      tiltSinceSeconds: obs.tiltSinceSeconds,
      tiltFlag: obs.tiltFlag,
      probeRttMs: obs.probeRttMs,
      commandTimedOut: obs.commandTimedOut,
      masterDownObserved,
      thresholds: this.sentinelLoopStall,
    });
  }

  private async emitSentinelLoopStallFindings(
    ctx: ConnectionContext,
    timestamp: number,
    findings: SentinelLoopStallFinding[],
  ): Promise<void> {
    await this.applyTopologyPersistenceGate<SentinelLoopStallFinding>({
      ctx,
      timestamp,
      findings,
      signatureOf: sentinelLoopStallSignature,
      firstSeenByConn: this.sentinelLoopStallFirstSeen,
      activeByConn: this.activeSentinelLoopStalls,
      // Debounce is inside the pure detector (TILT is authoritative, the RTT proxy
      // is K-of-N, the misdirected signal is a streak), so the gate only dedupes an
      // episode and re-arms once it clears.
      minPersistMs: 0,
      metricType: MetricType.SENTINEL_LOOP_STALL,
      buildEvent: (finding) => {
        return this.buildSentinelLoopStallEvent(ctx, timestamp, finding);
      },
    });
  }

  /**
   * Whether the connection was detected as a Sentinel at connect time. Reads the
   * capability captured during `detectCapabilities` (which ran `INFO server` then),
   * so a Sentinel already wedged by the time we poll is still recognized without a
   * fresh INFO. Safe against capabilities not yet being available.
   */
  private static connectionIsSentinel(ctx: ConnectionContext): boolean {
    try {
      return ctx.client.getCapabilities().isSentinel === true;
    } catch {
      return false;
    }
  }

  /** Whether any monitored master is flagged down (`s_down`/`o_down`) by Sentinel. */
  private static sentinelMasterDown(masters: SentinelNodeInfo[]): boolean {
    return masters.some((master) => {
      return master.flags.includes('s_down') || master.flags.includes('o_down');
    });
  }

  /**
   * Whether an error is a command TIMEOUT rather than a connection failure. Only a
   * timeout — socket open, no reply in time — is the wedged-loop signature; a
   * refused/reset/closed socket is a genuinely down connection and must not read as
   * a loop stall.
   */
  private static isCommandTimeoutError(error: unknown): boolean {
    const message = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
    if (message === '') {
      return false;
    }
    const looksDown =
      message.includes('econnrefused') ||
      message.includes('econnreset') ||
      message.includes('enotfound') ||
      // Host/network unreachable and connect-level timeouts are a DOWN connection,
      // not a wedged loop: the loop-wedge signature is a socket that is already up
      // and stops answering, whereas these never complete the TCP connect.
      message.includes('ehostunreach') ||
      message.includes('enetunreach') ||
      message.includes('connect etimedout') ||
      message.includes('connect timeout') ||
      message.includes('connection is closed') ||
      message.includes('connection closed');
    if (looksDown) {
      return false;
    }
    return (
      message.includes('timeout') || message.includes('timed out') || message.includes('etimedout')
    );
  }

  private buildSentinelLoopStallEvent(
    ctx: ConnectionContext,
    timestamp: number,
    finding: SentinelLoopStallFinding,
  ): AnomalyEvent {
    const node = `${ctx.connectionName} (${ctx.host}:${ctx.port})`;
    const writeup = `Writeup and reproduction: ${AnomalyService.SENTINEL_TILT_WRITEUP}.`;
    const remediation = AnomalyService.SENTINEL_LOOP_STALL_REMEDIATION;
    const classification =
      finding.classification === 'misdirected_resolution'
        ? 'Classification: misdirected/unreachable resolution (split-horizon).'
        : 'Classification: loop starvation (several possible causes, below).';

    let message: string;
    switch (finding.kind) {
      case 'tilt': {
        const duration =
          finding.tiltDurationSeconds !== null
            ? `${finding.tiltDurationSeconds}s`
            : 'an unknown duration';
        message =
          `CRITICAL: Sentinel ${node} is in TILT for ${duration} (past the ` +
          `${SENTINEL_TILT_TRIGGER_MS}ms trigger). TILT suppresses +sdown, so real failures go ` +
          `unactioned while it lasts. ${remediation} ${classification} ${writeup}`;
        break;
      }
      case 'timeout_wedge': {
        // We time INFO out on a socket that still looked up, but we do NOT actively
        // probe liveness here, so a host that died without resetting the socket, or a
        // network partition, reaches this path identically. Present the wedge as the
        // leading reading and tell the operator to corroborate before ruling out a
        // down node - do not assert "this is not a dead connection".
        message =
          `CRITICAL: Sentinel ${node} stopped answering INFO within ${this.infoTimeoutMs}ms while ` +
          `its TCP connection still appeared up. The likeliest cause is a fully wedged ` +
          `single-threaded event loop (worst-case loop starvation), but a host that died without ` +
          `resetting the socket, or a network partition, times out the same way from here. ` +
          `Confirm the host is alive (for example a PING or a fresh connect over a separate path) ` +
          `before treating this as a loop stall rather than a down node. ${remediation} ` +
          `${classification} ${writeup}`;
        break;
      }
      case 'rtt_stall': {
        const observed =
          finding.observedRttMs !== null ? `${Math.round(finding.observedRttMs)}ms` : 'elevated';
        const sev = finding.severity === 'critical' ? 'CRITICAL' : 'WARNING';
        message =
          `${sev}: Sentinel ${node} INFO round-trip is stalling (${finding.breachCount} of the ` +
          `last ${this.sentinelLoopStall.rttWindow} polls over ${this.sentinelLoopStall.warnRttMs}ms, ` +
          `worst ${observed}), approaching the ${SENTINEL_TILT_TRIGGER_MS}ms TILT trigger. This ` +
          `points to the single-threaded loop being starved. ${remediation} ${classification} ` +
          `${writeup}`;
        break;
      }
      case 'misdirected_resolution':
      default: {
        // We cannot tell a genuinely down master apart from an up-but-unreachably-
        // resolved one from INFO + SENTINEL MASTERS alone: both show +sdown with a
        // healthy loop. So present both possibilities instead of asserting the DNS
        // cause (which would send an operator to "fix DNS" during a real outage).
        // The sustained streak already rules out a normal in-progress failover.
        message =
          `WARNING: Sentinel ${node} has reported a monitored master down (+sdown) for a sustained ` +
          `window while its own event loop is healthy (no TILT, INFO latency flat). The loop is ` +
          `not the problem. Two causes look identical from here: the master is genuinely down, or ` +
          `- if this Sentinel resolves hostnames and the master is actually reachable - Sentinel is ` +
          `resolving the target to an address it cannot reach (misdirected/unreachable resolution, ` +
          `split-horizon). Confirm whether the master is up and whether its recorded address is ` +
          `reachable from Sentinel's network view; if it is reachable, reconcile the ` +
          `announced/monitored addresses. ${writeup}`;
        break;
      }
    }

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.SENTINEL_LOOP_STALL,
      anomalyType: AnomalyType.SPIKE,
      severity:
        finding.severity === 'critical' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
      value: finding.tiltDurationSeconds ?? finding.observedRttMs ?? 1,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: finding.kind === 'rtt_stall' ? this.sentinelLoopStall.warnRttMs : 0,
      message,
      resolved: false,
      connectionId: ctx.connectionId,
    };
  }

  /**
   * Polls between `ACL LIST` reads. ACLs change only when an operator (or their
   * controller) changes them, so re-reading every poll would spend a command per
   * second on a signal that moves on a scale of days. Drift is still EVALUATED
   * every poll — only the fetch is throttled.
   */
  private static readonly ACL_DRIFT_RECHECK_POLLS = 60;

  /**
   * How long a denied `ACL LIST` is left alone before retrying. Missing `+acl`
   * on the monitoring user is a configuration decision, so retrying on the poll
   * cadence would hammer the server and pollute its own ACL LOG for nothing.
   */
  private static readonly ACL_DENIED_BACKOFF_MS = 5 * 60_000;

  /**
   * Whether an `ACL LIST` failure is a permissions/support problem rather than a
   * transient one. Only these earn the long backoff: they will not resolve on
   * their own, whereas a LOADING or timeout will.
   */
  private static isAclPermissionError(message: string): boolean {
    const normalized = message.toUpperCase();
    return (
      isAuthErrorReply(message) ||
      normalized.includes('UNKNOWN COMMAND') ||
      normalized.includes('UNKNOWN SUBCOMMAND')
    );
  }

  /**
   * Reads this connection's ACL fingerprint into `aclSnapshot`, on the same slow
   * recheck countdown as the config snapshot. Returns the previous digest when
   * the ruleset changed this poll, so the caller can confirm a reload.
   *
   * A denied or failed `ACL LIST` DROPS this connection's slice. Keeping a stale
   * slice would be worse than useless: the group would be reported as consistent
   * on the strength of a reading we can no longer take. The node simply stops
   * participating in the comparison until the read succeeds again.
   *
   * A denial also opens a backoff window. The monitoring user lacking `+acl` is a
   * permanent misconfiguration, not a transient error, and without the window
   * every poll would re-issue a NOPERM `ACL LIST` — once a second by default.
   * Each denial writes an ACL LOG entry and bumps `acl_access_denied_cmd`, which
   * this very service then reports as ACL denials: a monitor manufacturing the
   * anomalies it alerts on.
   */
  private async refreshAclSnapshot(
    ctx: ConnectionContext,
    replid: string,
    clusterKey: string,
    timestamp: number,
  ): Promise<{ previousDigest: string | null } | null> {
    const deniedUntil = this.aclDeniedUntil.get(ctx.connectionId);
    if (deniedUntil !== undefined && timestamp < deniedUntil) {
      return null;
    }

    const groupKey = `replid:${replid}`;
    const cached = this.aclSnapshot.get(ctx.connectionId);
    const countdown = this.aclDriftRecheck.get(ctx.connectionId) ?? 0;
    const cacheUsable = cached !== undefined && cached.groupKey === groupKey;
    const effectiveClusterKey = clusterKey || cached?.clusterKey || '';

    if (cacheUsable && countdown > 0) {
      if (cached.clusterKey !== effectiveClusterKey) {
        this.aclSnapshot.set(ctx.connectionId, { ...cached, clusterKey: effectiveClusterKey });
      }
      this.aclDriftRecheck.set(ctx.connectionId, countdown - 1);
      return { previousDigest: null };
    }

    let aclList: string[];
    try {
      aclList = await ctx.client.getAclList();
    } catch (aclErr) {
      const message = aclErr instanceof Error ? aclErr.message : String(aclErr);

      // A transient failure (LOADING during a failover, a timeout) says nothing
      // about our permissions. Keep the last-known slice and retry on the normal
      // cadence, as refreshConfigSnapshot does — dropping it would clear active
      // drift and re-alert it as new once the node came back.
      if (!AnomalyService.isAclPermissionError(message)) {
        this.logger.debug(`ACL LIST failed for ${ctx.connectionName}: ${message}`);
        return null;
      }

      // No ACL read permission: the consistency check cannot run for this node.
      // Say so once rather than failing the poll or, worse, silently reporting a
      // group as consistent that we cannot see.
      if (!this.aclUnverified.has(ctx.connectionId)) {
        this.aclUnverified.add(ctx.connectionId);
        this.logger.warn(
          `ACL drift check unverified for ${ctx.connectionName}: ${message}. ` +
            `Grant the monitoring user permission to run ACL LIST to enable ACL consistency checks.`,
        );
      }
      this.aclSnapshot.delete(ctx.connectionId);
      this.aclDeniedUntil.set(ctx.connectionId, timestamp + AnomalyService.ACL_DENIED_BACKOFF_MS);
      return null;
    }

    this.aclUnverified.delete(ctx.connectionId);
    this.aclDeniedUntil.delete(ctx.connectionId);

    const { digest, userDigests } = nodeAclDigest(aclList);
    const previousDigest = cacheUsable && cached.digest !== digest ? cached.digest : null;

    this.aclSnapshot.set(ctx.connectionId, {
      groupKey,
      clusterKey: effectiveClusterKey,
      name: ctx.connectionName,
      digest,
      userDigests,
    });
    this.aclDriftRecheck.set(ctx.connectionId, AnomalyService.ACL_DRIFT_RECHECK_POLLS);
    return { previousDigest };
  }

  /**
   * ACL drift and live-reload confirmation (valkey-io/valkey#4355).
   *
   * Three findings share one metric — "is this node serving the ruleset I think it is?":
   *
   *  - **Shard drift** (WARNING): nodes in one replication group disagree.
   *  - **Cross-shard drift** (WARNING): shards of one cluster disagree, e.g. an
   *    `ACL LOAD` that missed a primary. Grouped by gossip-derived clusterKey so
   *    unrelated monitored clusters never compare against each other.
   *  - **Reload confirmation** (INFO): a single node's digest changed.
   *
   * Built the same "shared snapshot" way as config drift: no live fan-out to
   * sibling nodes, so a hung peer can never stall this poll.
   */
  private async detectAclDrift(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    clusterNodes?: ClusterNode[],
  ): Promise<void> {
    try {
      const replid = info['master_replid'];
      const roleStr = info['role'];
      const isReplicating = roleStr === 'master' || isReplicaRole(roleStr);
      const clusterKey =
        this.connectionClusterKeys.get(ctx.connectionId) ?? clusterKeyFromNodes(clusterNodes);

      if (!replid || !isReplicating) {
        this.aclSnapshot.delete(ctx.connectionId);
      } else {
        const refreshed = await this.refreshAclSnapshot(ctx, replid, clusterKey, timestamp);
        if (refreshed?.previousDigest) {
          await this.addAnomaly(
            this.buildAclReloadEvent(ctx, timestamp, refreshed.previousDigest),
            ctx,
          );
        }
      }

      const nodes: AclDriftNode[] = Array.from(this.aclSnapshot.entries()).map(
        ([connectionId, snap]) => {
          return {
            connectionId,
            name: snap.name,
            groupKey: snap.groupKey,
            clusterKey: snap.clusterKey,
            digest: snap.digest,
            userDigests: snap.userDigests,
          };
        },
      );

      const newDrifts = this.claimAclDrifts(
        detectAclDrift(nodes),
        aclDriftSignature,
        this.activeAclDriftSignatures,
      );
      await this.emitAclDrifts(
        newDrifts,
        (drift) => this.buildAclDriftEvent(timestamp, drift),
        aclDriftSignature,
        this.activeAclDriftSignatures,
        'replication',
      );

      const newClusterDrifts = this.claimAclDrifts(
        detectAclClusterDrift(nodes),
        aclClusterDriftSignature,
        this.activeAclClusterDriftSignatures,
      );
      await this.emitAclDrifts(
        newClusterDrifts,
        (drift) => this.buildAclClusterDriftEvent(timestamp, drift),
        aclClusterDriftSignature,
        this.activeAclClusterDriftSignatures,
        'cluster',
      );
    } catch (err) {
      this.logger.debug(
        `Failed to check ACL drift for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // Claims signatures synchronously (polls run concurrently on shared sets) and
  // sweeps cleared ones. Returns only newly-seen drifts.
  private claimAclDrifts<T>(
    drifts: T[],
    signature: (drift: T) => string,
    active: Set<string>,
  ): T[] {
    const current = new Set(drifts.map(signature));
    const fresh: T[] = [];
    for (const drift of drifts) {
      const sig = signature(drift);
      if (!active.has(sig)) {
        active.add(sig);
        fresh.push(drift);
      }
    }
    for (const sig of active) {
      if (!current.has(sig)) {
        active.delete(sig);
      }
    }
    return fresh;
  }

  private async emitAclDrifts<T extends { nodes: Array<{ connectionId: string }> }>(
    drifts: T[],
    buildEvent: (drift: T) => AnomalyEvent,
    signature: (drift: T) => string,
    active: Set<string>,
    scope: string,
  ): Promise<void> {
    for (const drift of drifts) {
      const event = buildEvent(drift);
      this.logger.warn(`Anomaly detected: ${event.message}`);
      // Attributed to the first node of the group, frequently NOT this poll's connection.
      const attributedCtx = this.buildConnectionContext(drift.nodes[0].connectionId);
      const sig = signature(drift);
      await this.addLatchedAnomaly(event, attributedCtx, `${scope}:${sig}`, () =>
        active.delete(sig),
      );
    }
  }

  /**
   * Cross-node ACL disagreement. Carries usernames and digests only — never rule
   * bodies, which would put key patterns and password hashes into the anomaly
   * store and webhook payloads.
   */
  private buildAclDriftEvent(timestamp: number, drift: AclDrift): AnomalyEvent {
    const nodeLabel = drift.nodes
      .map((node) => {
        return `${node.name ?? node.connectionId} = ${node.digest}`;
      })
      .join(', ');
    const userLabel =
      drift.usernames.length > 0 ? drift.usernames.join(', ') : 'no individually-named user';

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.ACL_DRIFT,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: drift.nodes.length,
      baseline: 1,
      zScore: 0,
      stdDev: 0,
      threshold: 1,
      message:
        `WARNING [shard-internal]: Nodes in the same replication group are serving different ACL rulesets ` +
        `(${nodeLabel}). Users that differ: ${userLabel}. An ACL LOAD or CONFIG-managed push ` +
        `applies per node, so one node can quietly keep an older ruleset (valkey#4355) — the ` +
        `divergence only surfaces as auth failures once a failover moves traffic to it. ` +
        `Re-run \`ACL LOAD\` on the lagging node, or reconcile its ACL file, then confirm the ` +
        `digests match.`,
      resolved: false,
      connectionId: drift.nodes[0].connectionId,
    };
  }

  /** Cross-shard ACL disagreement: shards of one cluster serve different rulesets. */
  private buildAclClusterDriftEvent(timestamp: number, drift: AclClusterDrift): AnomalyEvent {
    const nodeLabel = drift.nodes
      .map((node) => {
        return `${node.name ?? node.connectionId} = ${node.digest}`;
      })
      .join(', ');
    const userLabel =
      drift.usernames.length > 0 ? drift.usernames.join(', ') : 'no individually-named user';

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.ACL_DRIFT,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: drift.groupKeys.length,
      baseline: 1,
      zScore: 0,
      stdDev: 0,
      threshold: 1,
      message:
        `WARNING [cross-shard]: Shards in the same cluster are serving different ACL rulesets ` +
        `(${nodeLabel}). Users that differ: ${userLabel}. An ACL LOAD applies per node, so a push ` +
        `that missed a primary leaves its whole shard on the old ruleset (valkey#4355). ` +
        `Re-run \`ACL LOAD\` on every primary, or reconcile the ACL files, then confirm the ` +
        `digests match.`,
      resolved: false,
      connectionId: drift.nodes[0].connectionId,
    };
  }

  /** Single-node ACL revision change — the reload-confirmation half of #4355. */
  private buildAclReloadEvent(
    ctx: ConnectionContext,
    timestamp: number,
    previousDigest: string,
  ): AnomalyEvent {
    const current = this.aclSnapshot.get(ctx.connectionId)?.digest ?? 'unknown';
    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.ACL_DRIFT,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.INFO,
      value: 1,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message:
        `INFO: The ACL ruleset on this node changed (digest ${previousDigest} → ${current}). ` +
        `Expected right after an ACL LOAD or an ACL SETUSER; if nobody pushed a change, the ` +
        `node adopted a ruleset you did not intend. Compare the digest against the group's ` +
        `other nodes to confirm the whole group converged.`,
      resolved: false,
      connectionId: ctx.connectionId,
    };
  }

  /**
   * How often the audit store is scanned for an auth-failure burst. The poll
   * loop runs at ANOMALY_POLL_INTERVAL_MS (1s by default), which would mean a
   * storage query per second for a signal whose window is minutes wide.
   */
  private static readonly AUTH_FAILURE_SCAN_INTERVAL_MS = 30_000;

  /**
   * Authentication-failure / brute-force advisory (valkey-io/valkey#334):
   * repeated failed AUTHs from ONE client address, which the aggregate
   * `acl_access_denied_auth` counter cannot attribute.
   *
   * The source is the audit store, not a fresh `ACL LOG` call — `AuditService`
   * already polls, dedupes and persists that log every cycle, and reading its
   * output means this advisory inherits the capability gating, the ring-buffer
   * handling and the `ACL LOG RESET` tolerance already built there.
   */
  private async detectAuthFailureBurst(ctx: ConnectionContext, timestamp: number): Promise<void> {
    const lastScan = this.authFailureLastScan.get(ctx.connectionId);
    if (
      lastScan !== undefined &&
      timestamp - lastScan < AnomalyService.AUTH_FAILURE_SCAN_INTERVAL_MS
    ) {
      return;
    }
    this.authFailureLastScan.set(ctx.connectionId, timestamp);

    try {
      // No time filter on the query. `captured_at` records when the poller last
      // SAVED a row, and the upsert refreshes it on every save, so it tracks the
      // last time we observed the entry — NOT when the failures happened. The
      // server reports each ACL LOG entry's own age separately, and a restart or a
      // newly-added connection stamps every entry currently in the ring with the
      // current time, backfilling hours-old failures as if they were fresh.
      // Filtering on `captured_at` would therefore select on poller behaviour
      // rather than on attack activity. The detector windows on observed growth
      // instead, which is the only signal that reflects real in-window failures.
      //
      // That refresh is also what makes AUTH_FAILURE_QUERY_LIMIT safe: the store
      // orders by `captured_at DESC`, so entries still being written stay at the
      // top of the result set and an entry under active attack cannot be pushed
      // past the ceiling by a backlog of dormant ones.
      const entries = await this.storage.getAclEntries({
        connectionId: ctx.connectionId,
        limit: AUTH_FAILURE_QUERY_LIMIT,
      });
      let state = this.authFailureState.get(ctx.connectionId);
      if (state === undefined) {
        state = createAuthFailureState();
        this.authFailureState.set(ctx.connectionId, state);
      }

      const sources = observeAuthFailures(
        state,
        entries,
        timestamp,
        AUTH_FAILURE_WINDOW_MS,
        AUTH_FAILURE_MIN_COUNT,
      );
      for (const source of takeAlertable(state, sources, timestamp)) {
        const event = this.buildAuthFailureEvent(ctx, timestamp, source);
        this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
        await this.addAnomaly(event, ctx);
      }
    } catch (authErr) {
      this.logger.debug(
        `Failed to scan auth failures for ${ctx.connectionName}: ${authErr instanceof Error ? authErr.message : authErr}`,
      );
    }
  }

  /**
   * Builds the auth-failure event. Deliberately carries only the client address,
   * usernames, counts and reason breakdown — never the `object` field or the raw
   * `client-info`, which would push key names and command arguments into the
   * anomaly store and out through webhook payloads.
   */
  private buildAuthFailureEvent(
    ctx: ConnectionContext,
    timestamp: number,
    source: AuthFailureSource,
  ): AnomalyEvent {
    const windowMinutes = Math.round(AUTH_FAILURE_WINDOW_MS / 60_000);
    const users = source.usernames.slice(0, 5).join(', ');
    const moreUsers = source.usernames.length > 5 ? `, +${source.usernames.length - 5} more` : '';
    const otherReasons = Object.entries(source.reasonBreakdown)
      .filter(([reason]) => {
        return reason !== 'auth';
      })
      .map(([reason, count]) => {
        return `${reason}=${count}`;
      });
    const alsoDenied =
      otherReasons.length > 0
        ? ` The same address also hit other ACL denials (${otherReasons.join(', ')}), so it is ` +
          `probing beyond the login itself.`
        : '';
    const usernameNote =
      source.usernames.length > 1
        ? ` across ${source.usernames.length} usernames (${users}${moreUsers}) — credential guessing rather than one stale client`
        : ` against user '${users}'`;

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.AUTH_FAILURE_BURST,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: source.authFailures,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: AUTH_FAILURE_MIN_COUNT,
      message:
        `WARNING: ${source.authFailures} authentication failures recorded against ` +
        `${source.clientAddress} in the last ${windowMinutes} minutes${usernameNote}.${alsoDenied} ` +
        `ACL LOG groups failures by user and reason rather than by client, so treat the address as ` +
        `the client recorded on those failures. Identify the client behind ` +
        `that address; if it is not yours, restrict reachability (\`bind\`, firewall, security ` +
        `group) before anything else, and rotate any credential it may have guessed. If it IS ` +
        `yours, it is running with stale credentials and will keep retrying.`,
      resolved: false,
      connectionId: ctx.connectionId,
    };
  }

  /**
   * Curated CONFIG keys compared for cross-node drift (valkey-io/valkey#1193).
   * Deliberately excludes node-specific keys that legitimately differ (bind,
   * port, dir, replica-announce-ip/port, unixsocket, logfile, requirepass, …).
   */
  private static readonly CONFIG_DRIFT_KEYS = [
    ...DEFAULT_CONFIG_DRIFT_KEYS,
    ...ENCODING_THRESHOLD_CONFIG_DRIFT_KEYS,
  ];

  /**
   * Polls to skip before re-reading the config-drift allowlist. Mirrors
   * COB_LIMIT_RECHECK_POLLS / LARGE_REPLY_THRESHOLD_RECHECK_POLLS: these keys
   * only change when an operator deliberately changes them, so re-reading the
   * whole allowlist every poll spends a CONFIG GET per key on a signal that
   * moves on a scale of days.
   */
  private static readonly CONFIG_DRIFT_RECHECK_POLLS = 60;

  /**
   * Reads this connection's curated config subset into `configSnapshot`, on a
   * slow recheck countdown so the allowlist costs its CONFIG GETs once every
   * CONFIG_DRIFT_RECHECK_POLLS polls instead of on every poll. Drift is still
   * EVALUATED every poll — only the fetch is throttled, so a newly-registered
   * peer still surfaces an existing mismatch on its first poll.
   *
   * A replid change (failover) forces an immediate re-read rather than reusing
   * the cache: groupKey must never be rewritten without a matching fresh config
   * read, for the reason spelled out on `fetchedAny` below.
   */
  private async refreshConfigSnapshot(ctx: ConnectionContext, replid: string): Promise<void> {
    const groupKey = `replid:${replid}`;
    const cached = this.configSnapshot.get(ctx.connectionId);
    const countdown = this.configDriftRecheck.get(ctx.connectionId) ?? 0;
    const cacheUsable = cached !== undefined && cached.groupKey === groupKey;

    if (cacheUsable && countdown > 0) {
      this.configDriftRecheck.set(ctx.connectionId, countdown - 1);
      return;
    }

    // Bounded to the curated allowlist (not CONFIG GET '*'): all calls
    // race concurrently against this connection's OWN already-open
    // client (no fan-out to sibling nodes). Use getConfigValues (which
    // returns the parsed map) rather than getConfigValue (which collapses
    // an empty value to null): a key set to the EMPTY string — e.g.
    // `save ""` (RDB disabled) — must be recorded as "" and compared, not
    // dropped as if unsupported, since an empty-vs-non-empty `save` is
    // exactly the persistence drift we want to catch. A per-key failure
    // (unsupported on this version, or a transient error) omits that key.
    const entries = await Promise.all(
      AnomalyService.CONFIG_DRIFT_KEYS.map(async (key) => {
        try {
          const cfg = await ctx.client.getConfigValues(key);
          const value = cfg[key];
          return value !== undefined ? ([key, value] as const) : null;
        } catch {
          return null;
        }
      }),
    );
    // Only touch the snapshot when we actually read at least one key this
    // poll. An all-keys-failed poll must leave the snapshot ENTIRELY
    // unchanged — including its groupKey: a failover often changes
    // master_replid at the same time it triggers LOADING (which fails
    // these reads), so rewriting groupKey from the current replid on a
    // stale-config poll would move the node into a new replication group,
    // clear the old drift signature, and re-fire the same mismatch as a
    // brand-new alert. It also leaves the countdown at 0 so the next poll
    // retries rather than caching a gap for a full recheck window.
    const fetchedAny = entries.some((entry) => entry !== null);
    if (fetchedAny === false) {
      return;
    }

    // MERGE freshly-read keys onto the last-known snapshot rather than
    // replacing it, so a PARTIAL failure (some keys succeed, some fail)
    // doesn't drop the keys that failed — a dropped drifted key would
    // make the mismatch momentarily vanish and re-fire on recovery. A
    // key that failed this poll retains its prior value.
    const config: Record<string, string> = { ...(cached?.config ?? {}) };
    for (const entry of entries) {
      if (entry) {
        config[entry[0]] = entry[1];
      }
    }
    this.configSnapshot.set(ctx.connectionId, {
      groupKey,
      name: ctx.connectionName,
      config,
    });
    this.configDriftRecheck.set(ctx.connectionId, AnomalyService.CONFIG_DRIFT_RECHECK_POLLS);
  }

  /**
   * Detects a curated CRITICAL config key (maxmemory, maxmemory-policy, …)
   * disagreeing across nodes in the same replication group (valkey-io/
   * valkey#1193): `CONFIG SET` only ever applies to the node it's sent to, so
   * nodes can silently drift apart over time — a real source of incidents
   * (eviction behaving differently per node, one node not persisting, …).
   *
   * This is a two-part, cross-connection detector built the "shared snapshot"
   * way (no live fan-out to sibling nodes, so a hung peer can never stall this
   * poll): first it refreshes THIS connection's own slice of the shared
   * `configSnapshot` map — its curated config subset plus a replication-group
   * key (`master_replid`, shared by a primary and its attached replicas, and
   * — for a cluster shard — by that shard's primary and replicas). It then
   * hands the FULL snapshot (every connection's last-known slice) to the pure
   * `detectConfigDrift`, which does the actual grouping/comparison.
   *
   * Because every connection's poll calls this, the same global state may be
   * recomputed several times per tick; that's intentional idempotent
   * reconciliation, not redundant alerting — `activeConfigDriftSignatures` is
   * a single dedupe set (not per-connection, since a drift is a property of
   * the GROUP), so only a genuinely NEW mismatch pattern emits, and a
   * resolved one is dropped so a later recurrence re-alerts.
   */
  private async detectConfigDrift(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    try {
      const replid = info['master_replid'];
      const roleStr = info['role'];
      const isReplicating = roleStr === 'master' || isReplicaRole(roleStr);

      if (!replid || !isReplicating) {
        // Not (yet) part of a known replication group — drop any stale entry
        // so it can't linger as a phantom drift source.
        this.configSnapshot.delete(ctx.connectionId);
      } else {
        const capabilities = ctx.client.getCapabilities();
        if (!capabilities.hasConfig) {
          this.configSnapshot.delete(ctx.connectionId);
        } else {
          await this.refreshConfigSnapshot(ctx, replid);
        }
      }

      const nodes: ConfigDriftNode[] = Array.from(this.configSnapshot.entries()).map(
        ([connectionId, snap]) => ({
          connectionId,
          name: snap.name,
          groupKey: snap.groupKey,
          config: snap.config,
        }),
      );
      const drifts = detectConfigDrift(nodes, AnomalyService.CONFIG_DRIFT_KEYS);
      const currentSignatures = new Set(drifts.map(configDriftSignature));

      // This method runs from EVERY connection's poll and MultiConnectionPoller
      // runs those polls concurrently, all mutating the shared
      // activeConfigDriftSignatures set. Reconcile it SYNCHRONOUSLY here — with
      // no await in between — so the check-and-claim is atomic per poll: a
      // concurrent poll can neither double-emit the same new drift nor drop
      // another poll's still-active signature. Snapshots persist across polls
      // (a failed fetch keeps the last-known values, above), so every poll
      // computes the same currentSignatures rather than a partial view.
      const newDrifts: ConfigDrift[] = [];
      for (const drift of drifts) {
        const signature = configDriftSignature(drift);
        if (this.activeConfigDriftSignatures.has(signature)) continue; // already claimed/alerted
        this.activeConfigDriftSignatures.add(signature); // claim before the emit await
        newDrifts.push(drift);
      }
      // Drop only signatures that are genuinely no longer drifting, so a
      // resolved-then-recurring mismatch alerts again (targeted delete, not a
      // whole-set replace that a concurrent poll's claim could be lost to).
      for (const signature of this.activeConfigDriftSignatures) {
        if (!currentSignatures.has(signature)) this.activeConfigDriftSignatures.delete(signature);
      }

      for (const drift of newDrifts) {
        const signature = configDriftSignature(drift);

        const valuesLabel = drift.values
          .map((v) => `${v.name ?? v.connectionId} = ${v.value}`)
          .join(', ');

        // Encoding-threshold keys get their own rationale: the drift's harm is
        // not different runtime behavior but silent re-encoding on load.
        const message = isEncodingThresholdKey(drift.key)
          ? `WARNING: Encoding-threshold config '${drift.key}' differs across nodes in the ` +
            `same replication group: ${valuesLabel}. The same data re-encodes when loaded ` +
            `under different thresholds (e.g. listpack promoted to hashtable/skiplist), so ` +
            `an RDB reload, restore, or clone onto the divergent node can silently occupy ` +
            `far more memory than the source (valkey-io/valkey#3479). Align this value on ` +
            `every node in the group.`
          : `WARNING: Config key '${drift.key}' differs across nodes in the same replication ` +
            `group: ${valuesLabel}. valkey-io/valkey#1193 — CONFIG SET only applies to the node ` +
            `it's sent to, so this key must be reconciled on every node by hand until an ` +
            `in-engine cluster-wide CONFIG SET exists.`;

        const event: AnomalyEvent = {
          id: randomUUID(),
          timestamp,
          metricType: MetricType.CONFIG_DRIFT,
          anomalyType: AnomalyType.SPIKE,
          severity: AnomalySeverity.WARNING,
          value: new Set(drift.values.map((v) => v.value)).size,
          baseline: 1,
          zScore: 0,
          stdDev: 0,
          threshold: 1,
          message,
          resolved: false,
          // Attributed to the first drifting node — NOT necessarily ctx, whose
          // own poll may just be the one that happened to run this scan (this
          // method runs from every connection's poll; see class doc above).
          connectionId: drift.values[0].connectionId,
        };
        this.logger.warn(`Anomaly detected: ${event.message}`);
        // Resolve the ATTRIBUTED node's own context (host/port/name) so
        // Prometheus/OTLP labels and the stored sourceHost/sourcePort reflect
        // the drifting node rather than defaulting to `unknown`/database.host.
        // The attributed node is frequently NOT the connection whose poll ran
        // this scan, so we must not pass the polling ctx. Falls back to the
        // event's connectionId (storage-only) if the node isn't resolvable.
        const attributedCtx = this.buildConnectionContext(drift.values[0].connectionId);
        await this.addLatchedAnomaly(event, attributedCtx, signature, () => {
          this.activeConfigDriftSignatures.delete(signature);
        });
      }
    } catch (err) {
      this.logger.debug(
        `Failed to check config drift for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Builds a ConnectionContext for an arbitrary connection id from the registry,
   * so an event attributed to a node OTHER than the polling connection (e.g. a
   * config-drift member) carries that node's real host/port/name for telemetry
   * and storage. Returns undefined if the connection is no longer registered or
   * its client can't be resolved (a since-removed node) — the caller then falls
   * back to storage-only attribution via the event's connectionId.
   */
  private buildConnectionContext(connectionId: string): ConnectionContext | undefined {
    const info = this.connectionRegistry.list().find((c) => c.id === connectionId);
    if (!info) return undefined;
    let client: DatabasePort;
    try {
      client = this.connectionRegistry.get(connectionId);
    } catch {
      return undefined;
    }
    return {
      connectionId,
      connectionName: info.name,
      client,
      host: info.host,
      port: info.port,
    };
  }

  // Minimum replication-offset gap (bytes) for a lagging-promotion alert
  // (valkey#2587). Sibling-replica offsets are compared same-cycle from the last
  // poll snapshot; healthy co-replicas sit at near-identical offsets, so any real
  // gap is meaningful. Kept as a single tunable knob so poll-skew noise (should
  // it appear under heavy write load) can be dialed up without touching logic.
  private static readonly LAGGING_PROMOTION_MIN_GAP_BYTES = 1;

  /**
   * Emits a data-loss WARNING when a standalone node was just promoted to primary
   * (REPLICAOF NO ONE) while a sibling replica of the same primary was further
   * ahead in the replication stream (valkey-io/valkey#2587). Siblings are found
   * from the last-poll replication snapshots by matching the master replication
   * id; the byte gap is the data the ahead replica must discard on its forced
   * full resync. `promotedOffset` is the node's CURRENT offset at promotion, so a
   * coordinated FAILOVER (which fully catches the target up before promoting)
   * shows the promoted node at/above its siblings and never fires. No-op when no
   * sibling replica is visible to compare against.
   */
  private async detectLaggingPromotion(
    ctx: ConnectionContext,
    timestamp: number,
    replid: string,
    promotedOffset: number,
  ): Promise<void> {
    const peers: ReplPeer[] = [];
    for (const [connId, snap] of this.prevReplSnapshot) {
      if (connId === ctx.connectionId) continue;
      if (snap.role !== 'replica') continue;
      if (snap.replid !== replid) continue;
      peers.push({ connectionId: connId, offset: snap.offset, role: 'slave' });
    }

    const finding = detectLaggingPromotion(
      ctx.connectionId,
      promotedOffset,
      peers,
      AnomalyService.LAGGING_PROMOTION_MIN_GAP_BYTES,
    );
    if (!finding) return;

    const aheadName =
      this.connectionRegistry.list().find((c) => c.id === finding.aheadId)?.name ??
      finding.aheadId.substring(0, 8);

    const event: AnomalyEvent = {
      // Storage adapters (postgres) require UUID event ids.
      id: randomUUID(),
      timestamp,
      metricType: MetricType.LAGGING_PROMOTION,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: finding.lagBytes,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message:
        `WARNING: This node was promoted to primary while sibling replica '${aheadName}' was ` +
        `${finding.lagBytes} bytes ahead in the replication stream (offset ${finding.aheadOffset} vs ` +
        `${finding.promotedOffset}). An uncoordinated REPLICAOF NO ONE promotes a possibly-lagging ` +
        `replica, so those writes are lost and the more up-to-date replica must full-resync down to ` +
        `this node (valkey#2587). Prefer a coordinated FAILOVER, or promote the most up-to-date replica.`,
      resolved: false,
      connectionId: ctx.connectionId,
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    await this.addAnomaly(event, ctx);
  }

  private async detectErrorReplies(
    info: Record<string, string>,
    errorstats: ErrorStatsInfo | undefined,
    ctx: ConnectionContext,
    buffers: Map<MetricType, MetricBuffer>,
    detectors: Map<MetricType, SpikeDetector>,
    timestamp: number,
  ): Promise<void> {
    const currentErrors = this.parseNumber(info.total_error_replies);
    if (currentErrors === null) {
      this.lastErrorReplies.delete(ctx.connectionId);
      this.lastErrorstatCounts.delete(ctx.connectionId);
      return;
    }
    const lastErrors = this.lastErrorReplies.get(ctx.connectionId);
    this.lastErrorReplies.set(ctx.connectionId, { value: currentErrors, timestamp });

    const currentCounts = readErrorstatCounts(errorstats);
    const previousCounts = this.lastErrorstatCounts.get(ctx.connectionId);
    if (errorstats !== undefined) {
      this.lastErrorstatCounts.set(ctx.connectionId, { counts: currentCounts, timestamp });
    }

    if (lastErrors === undefined) {
      detectors.get(MetricType.ERROR_REPLIES)?.resetRun();
      return;
    }
    const errorsPerSec = errorRepliesPerSecond(
      Math.max(0, currentErrors - lastErrors.value),
      timestamp - lastErrors.timestamp,
      this.getIntervalMs(),
    );

    if (buffers.has(MetricType.ERROR_REPLIES) === false) {
      buffers.set(MetricType.ERROR_REPLIES, new MetricBuffer(MetricType.ERROR_REPLIES));
      detectors.set(
        MetricType.ERROR_REPLIES,
        new SpikeDetector(
          MetricType.ERROR_REPLIES,
          this.resolveSpikeConfig(MetricType.ERROR_REPLIES),
          {
            minValue: ERROR_REPLIES_MIN_PER_SEC,
            zScoreCritical: false,
            absoluteBelowMean: true,
          },
        ),
      );
    }

    const errorsBuffer = buffers.get(MetricType.ERROR_REPLIES)!;
    const errorsDetector = detectors.get(MetricType.ERROR_REPLIES)!;
    errorsBuffer.addSample(errorsPerSec, timestamp);
    const anomaly = errorsDetector.detect(errorsBuffer, errorsPerSec, timestamp);
    if (anomaly === null) {
      return;
    }
    anomaly.connectionId = ctx.connectionId;
    const polls =
      previousCounts === undefined
        ? 1
        : Math.round((timestamp - previousCounts.timestamp) / this.getIntervalMs());
    const breakdown = describeErrorstatDeltas(
      topErrorstatDeltas(previousCounts?.counts, currentCounts),
      polls,
    );
    if (breakdown !== null) {
      anomaly.message = `${anomaly.message} — ${breakdown}`;
    }
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${anomaly.message}`);
    await this.addSpikeAnomaly(anomaly, ctx);
  }

  /**
   * Detect event-loop SATURATION using the real-work busyness signal that raw
   * CPU% hides (valkey-io/valkey#2055). On a largely single-threaded server the
   * true busyness indicator is how much of wall-clock time the event loop
   * spends doing work, derived from INFO stats
   * `instantaneous_eventloop_duration_usec` * `instantaneous_eventloop_cycles_per_sec`.
   * Those fields are optional (older servers omit them), so this is a graceful
   * no-op when they are absent. State-based with hysteresis: emits only when
   * busyness escalates and re-arms on a drop; the passed cpuUtilization lets the
   * message point out when CPU% understates the load.
   */
  private async detectLoadSaturation(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    cpuUtilization: number | null,
  ): Promise<void> {
    let state = this.loadSaturationState.get(ctx.connectionId);
    if (state === undefined) {
      state = createLoadSaturationState();
      this.loadSaturationState.set(ctx.connectionId, state);
    }

    const finding = evaluateLoadSaturation(state, {
      eventloopDurationUsecPerCycle: this.parseNumber(info.instantaneous_eventloop_duration_usec),
      eventloopCyclesPerSec: this.parseNumber(info.instantaneous_eventloop_cycles_per_sec),
      cpuUtilizationPct: cpuUtilization,
      opsPerSec: this.parseNumber(info.instantaneous_ops_per_sec),
      timestamp,
    });
    if (finding === null) return;

    const severity =
      finding.level === 'critical' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING;
    const busyPct = finding.busyFraction * 100;
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.LOAD_SATURATION,
      anomalyType: AnomalyType.SPIKE,
      severity,
      value: busyPct,
      baseline: LOAD_WARN_FRACTION * 100,
      zScore: 0,
      stdDev: 0,
      threshold: (finding.level === 'critical' ? LOAD_CRIT_FRACTION : LOAD_WARN_FRACTION) * 100,
      message: finding.message,
      resolved: false,
      connectionId: ctx.connectionId,
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    await this.addLatchedAnomaly(event, ctx, ctx.connectionId, loadSaturationRearm(state));
    acknowledgeLoadSaturationFinding(state, finding);
  }

  private nodeConnectsPerSec(key: string, info: Record<string, string>, timestamp: number): number | null {
    const totalReceived = this.parseNumber(info.total_connections_received);
    const connectedClients = this.parseNumber(info.connected_clients);
    if (totalReceived === null || connectedClients === null) {
      this.retryNodeChurnReadings.delete(key);
      return null;
    }
    const reading = { totalReceived, connectedClients, timestamp };
    const sample = computeConnectionChurn(this.retryNodeChurnReadings.get(key), reading);
    this.retryNodeChurnReadings.set(key, reading);
    return sample.connectsPerSec;
  }

  private retryAmplificationKeysOf(connectionId: string): string[] {
    const keys = new Set<string>();
    for (const map of [
      this.retryAmplificationState,
      this.retryAmplificationReports,
      this.retryAmplificationClients,
      this.retryAmplificationDispatched,
      this.retryAmplificationContributors,
      this.retryAmplificationCapped,
      this.retryNodeChurnReadings,
    ]) {
      for (const key of map.keys()) {
        if (isTopologyStateKeyOf(key, connectionId)) keys.add(key);
      }
    }
    return [...keys];
  }

  private forgetRetryAmplification(key: string): void {
    this.retryAmplificationState.delete(key);
    this.retryAmplificationReports.delete(key);
    this.retryAmplificationClients.delete(key);
    this.retryAmplificationDispatched.delete(key);
    this.retryAmplificationContributors.delete(key);
    this.retryAmplificationCapped.delete(key);
    this.retryNodeChurnReadings.delete(key);
  }

  private async detectRetryAmplification(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    nodeAddr?: string,
  ): Promise<void> {
    const key = nodeAddr ? topologyStateKey(ctx.connectionId, nodeAddr) : ctx.connectionId;
    let state = this.retryAmplificationState.get(key);
    if (state === undefined) {
      state = createRetryAmplificationState();
      this.retryAmplificationState.set(key, state);
    }
    state.maxPollGapMs =
      ctx.connectionType === 'external'
        ? observePushCadence(state, timestamp, this.getIntervalMs())
        : retryAmplificationMaxPollGap(nodeAddr ? this.nodeReadIntervalMs(ctx.connectionId, key) : this.getIntervalMs());

    const connectionEvents = (nodeAddr ? [] : this.recentEventsOf(ctx.connectionId)).filter((a) => {
      const relativeCpuMove =
        a.metricType === MetricType.CPU_UTILIZATION && !isControlPlaneSaturationEvent(a);
      return a.timestamp <= timestamp && !relativeCpuMove;
    });
    const recentEvents = connectionEvents
      .filter((a) => {
        return timestamp - a.timestamp <= RETRY_AMP_WINDOW_MS;
      })
      .map((a) => {
        return { metricType: a.metricType, timestamp: a.timestamp };
      });
    const degraded = nodeAddr ? undefined : this.freshLatencyVerdict(ctx.connectionId);
    const stressActive =
      degraded === true ||
      (degraded === undefined &&
        connectionEvents.some((a) => {
          return (
            !a.resolved &&
            RETRY_AMP_STRESS_METRICS.includes(a.metricType) &&
            timestamp - a.timestamp <= RETRY_AMP_STRESS_HOLD_MS
          );
        }));
    const activeSaturation = new Set<MetricType>();
    for (const a of connectionEvents) {
      if (
        !a.resolved &&
        RETRY_AMP_HELD_SATURATION_METRICS.includes(a.metricType) &&
        timestamp - a.timestamp <= RETRY_AMP_SATURATION_HOLD_MS
      ) {
        activeSaturation.add(a.metricType);
      }
    }
    const loadLevel = nodeAddr ? undefined : this.loadSaturationState.get(ctx.connectionId)?.ackedLevel;
    if (loadLevel !== undefined && loadLevel !== 'none') {
      activeSaturation.add(MetricType.LOAD_SATURATION);
    }
    const clientLevel = nodeAddr ? undefined : this.clientSaturationLevel.get(ctx.connectionId);
    if (clientLevel !== undefined && clientLevel !== 'none') {
      activeSaturation.add(MetricType.CLIENT_SATURATION);
    }

    const opsPerSec = this.parseNumber(info.instantaneous_ops_per_sec);
    const connectsPerSec = nodeAddr
      ? this.nodeConnectsPerSec(key, info, timestamp)
      : (this.getConnectionChurnSample(ctx.connectionId)?.connectsPerSec ?? null);
    const finding = evaluateRetryAmplification(state, {
      timestamp,
      opsPerSec,
      connectedClients: this.parseNumber(info.connected_clients),
      totalCommands: this.parseNumber(info.total_commands_processed),
      totalErrorReplies: this.parseNumber(info.total_error_replies),
      connectsPerSec,
      recentEvents,
      stressActive,
      activeSaturation: [...activeSaturation],
    });
    if (!isReplicaRole(info.role)) this.publishRetrySignals(ctx, nodeAddr, state, connectsPerSec, opsPerSec);
    else this.clearRetrySignals(ctx.connectionId, nodeAddr ?? `${ctx.host}:${ctx.port}`);

    const clientSnapshots = nodeAddr ? [] : this.refreshClientSnapshots(ctx, state, info.run_id);
    if (finding === null) return;

    const attributionStart =
      latestEpisodeStart(state) ?? timestamp - RETRY_AMP_WINDOW_MS;
    const closedAt = state.hotRun.length === 0 ? state.lastEpisode?.endedAt : undefined;
    this.queueRetryAmplificationReport({
      ctx,
      key,
      nodeAddr,
      node: this.retryAmplificationNode(ctx.connectionId, nodeAddr, closedAt ?? timestamp),
      state,
      finding,
      clientSnapshots,
      attributionStart,
      closedAt,
      notBefore: precedingEpisodeEnd(state),
      timestamp,
      rearm: retryAmplificationRearm(state, finding),
    });
  }

  private publishRetrySignals(
    ctx: ConnectionContext,
    nodeAddr: string | undefined,
    state: RetryAmplificationState,
    connectsPerSec: number | null,
    opsPerSec: number | null,
  ): void {
    try {
      this.prometheusService.updateRetrySignals(ctx.connectionId, nodeAddr ?? `${ctx.host}:${ctx.port}`, {
        connectsPerSecond: connectsPerSec,
        churnPerOp: connectsPerSec === null ? null : connectsPerOp(connectsPerSec, opsPerSec),
        retryState: RETRY_STATE_GAUGE[describeRetryAmplificationState(state).classification],
      });
    } catch (err) {
      this.logger.debug(
        `Failed to update retry amplification gauges for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private retryAmplificationNode(
    connectionId: string,
    nodeAddr: string | undefined,
    timestamp: number,
  ): ClusterNodeRef | undefined {
    const measured = {
      metricType: MetricType.RETRY_AMPLIFICATION,
      timestamp,
      connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
    } as AnomalyEvent;
    return this.nodeInClusterView(measured, connectionId);
  }

  private queueRetryAmplificationReport(report: RetryAmplificationReport): void {
    const { key } = report;
    const tail = (this.retryAmplificationReports.get(key) ?? Promise.resolve())
      .then(() => this.reportRetryAmplification(report))
      .catch((error) => {
        this.logger.error(`Failed to report retry amplification for ${key}`, error);
      })
      .finally(() => {
        if (this.retryAmplificationReports.get(key) === tail) {
          this.retryAmplificationReports.delete(key);
        }
      });
    this.retryAmplificationReports.set(key, tail);
  }

  private async reportRetryAmplification({
    ctx,
    key,
    nodeAddr,
    node,
    state,
    finding,
    clientSnapshots,
    attributionStart,
    closedAt,
    notBefore,
    timestamp,
    rearm,
  }: RetryAmplificationReport): Promise<void> {
    const contributors = nodeAddr
      ? null
      : await this.attributeRetryAmplification(
          ctx,
          clientSnapshots,
          attributionStart,
          closedAt ?? timestamp,
          notBefore,
        );
    if (this.retryAmplificationState.get(key) !== state) return;
    this.retryAmplificationContributors.set(key, {
      episodeStart: attributionStart,
      contributors,
    });
    const capped = nodeAddr ? undefined : this.retryAmplificationCapped.get(ctx.connectionId);
    const spanNote =
      capped?.episodeStart === attributionStart && capped.coveredMs !== undefined
        ? ` ${describeAttributionSpan(capped.coveredMs)}`
        : '';

    const severity =
      finding.level === 'critical' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING;
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp: closedAt ?? timestamp,
      metricType: MetricType.RETRY_AMPLIFICATION,
      anomalyType: AnomalyType.SPIKE,
      severity,
      value: finding.loadRatio,
      baseline: 1,
      zScore: 0,
      stdDev: 0,
      threshold: RETRY_AMP_CMDS_PER_CLIENT_RATIO,
      message: `${finding.message} ${nodeAddr ? NODE_ATTRIBUTION_UNAVAILABLE : describeRetryAmplificationContributors(contributors)}${spanNote}`,
      relatedMetrics: finding.relatedMetrics,
      retryTrigger: finding.trigger,
      retryContributors: contributors,
      resolved: false,
      connectionId: ctx.connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
      ...(node ? { node } : {}),
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    this.anomalySaveHooks.set(event, () => {
      if (event.resolved) return;
      const sent = this.retryAmplificationDispatched.get(key);
      const sameEpisode = sent?.episodeStart === attributionStart;
      if (sameEpisode && sent?.level === 'critical' && finding.level === 'warning') return;
      this.retryAmplificationDispatched.set(key, {
        episodeStart: attributionStart,
        level: finding.level,
      });
      this.webhookEventsProService
        ?.dispatchRetryAmplificationDetected({
          level: finding.level,
          trigger: finding.trigger,
          windows: finding.windows,
          loadRatio: finding.loadRatio,
          pattern: finding.pattern,
          correlation: finding.correlation,
          topContributors: contributors,
          message: event.message,
          timestamp: event.timestamp,
          instance: { host: ctx.host, port: ctx.port },
          connectionId: ctx.connectionId,
          ...this.webhookNodeOf(event),
        })
        .catch((err) => {
          this.logger.error('Failed to dispatch retry_amplification.detected webhook', err);
        });
    });
    await this.addLatchedAnomaly(event, ctx, key, rearm);
  }

  private recentEventsOf(connectionId: string): AnomalyEvent[] {
    return this.recentAnomaliesByConnection.get(connectionId) ?? [];
  }

  private addRecentAnomaly(anomaly: AnomalyEvent, connectionId = anomaly.connectionId): void {
    this.addSummaryAnomaly(anomaly, connectionId || NO_CONNECTION_ID);

    this.recentAnomalies.push(anomaly);
    if (anomaly.connectionId !== undefined) {
      const events = this.recentAnomaliesByConnection.get(anomaly.connectionId);
      if (events === undefined) this.recentAnomaliesByConnection.set(anomaly.connectionId, [anomaly]);
      else events.push(anomaly);
    }
    const excess = this.recentAnomalies.length - this.maxRecentEvents;
    if (excess <= 0) return;
    for (const dropped of this.recentAnomalies.splice(0, excess)) {
      if (dropped.connectionId === undefined) continue;
      const events = this.recentAnomaliesByConnection.get(dropped.connectionId);
      events?.shift();
      if (events?.length === 0) this.recentAnomaliesByConnection.delete(dropped.connectionId);
    }
  }

  private keepRecentAnomalies(keep: (anomaly: AnomalyEvent) => boolean): void {
    this.recentAnomalies = this.recentAnomalies.filter(keep);
    const byConnection = new Map<string, AnomalyEvent[]>();
    for (const anomaly of this.recentAnomalies) {
      if (anomaly.connectionId === undefined) continue;
      const events = byConnection.get(anomaly.connectionId);
      if (events === undefined) byConnection.set(anomaly.connectionId, [anomaly]);
      else events.push(anomaly);
    }
    this.recentAnomaliesByConnection = byConnection;
    for (const [connectionId, events] of this.summaryAnomalies) {
      this.setSummaryEvents(connectionId, events.filter(keep));
    }
  }

  private addSummaryAnomaly(anomaly: AnomalyEvent, connectionId: string): void {
    let events = this.summaryAnomalies.get(connectionId);
    if (events === undefined) {
      events = [];
      this.summaryAnomalies.set(connectionId, events);
    }
    // Events arrive roughly in time order, so the expired ones are at the front.
    const oneHourAgo = Date.now() - 3600000;
    let dropped = 0;
    while (dropped < events.length && events[dropped].timestamp < oneHourAgo) dropped++;
    dropped = Math.max(dropped, events.length + 1 - this.maxRecentEvents);
    if (dropped > 0) events.splice(0, dropped);
    events.push(anomaly);
    this.summaryEventCount += 1 - dropped;

    while (this.summaryEventCount > this.maxSummaryEvents) {
      let largestId = connectionId;
      let largest = events;
      for (const [id, list] of this.summaryAnomalies) {
        if (list.length > largest.length) {
          largestId = id;
          largest = list;
        }
      }
      largest.shift();
      this.summaryEventCount--;
      if (largest.length === 0) this.summaryAnomalies.delete(largestId);
    }
  }

  private setSummaryEvents(connectionId: string, events: AnomalyEvent[]): void {
    this.summaryEventCount += events.length - (this.summaryAnomalies.get(connectionId)?.length ?? 0);
    if (events.length === 0) this.summaryAnomalies.delete(connectionId);
    else this.summaryAnomalies.set(connectionId, events);
  }

  private refreshClientSnapshots(
    ctx: ConnectionContext,
    state: RetryAmplificationState,
    runId: string | undefined,
  ): ClientCommandSnapshot[] {
    let history = this.retryAmplificationClients.get(ctx.connectionId);
    if (history === undefined) {
      history = { snapshots: [], readAt: null, runId };
      this.retryAmplificationClients.set(ctx.connectionId, history);
    }
    const capture = this.clientListCache?.latest(ctx.connectionId);
    if (runId !== undefined && history.runId !== runId) {
      const restarted = history.runId !== undefined;
      history.runId = runId;
      if (restarted) {
        const beforeRestart = history.snapshots;
        history.snapshots = [];
        history.readAt = capture?.takenAt ?? null;
        return beforeRestart;
      }
    }
    if (capture === undefined) return history.snapshots;
    if (history.readAt !== null && capture.takenAt - history.readAt < CLIENT_SNAPSHOT_MIN_GAP_MS) {
      return history.snapshots;
    }
    history.readAt = capture.takenAt;
    const snapshot = readClientCommandCounts(capture.clients, capture.takenAt);
    if (snapshot === null) return history.snapshots;
    history.snapshots = pushClientSnapshot(history.snapshots, snapshot, openEpisodeStart(state));
    return history.snapshots;
  }

  private async attributeRetryAmplification(
    ctx: ConnectionContext,
    clientSnapshots: ClientCommandSnapshot[],
    episodeStart: number,
    until: number,
    notBefore: number | null = null,
  ): Promise<RetryAmplificationContributor[] | null> {
    const snapshots = selectClientSnapshots(clientSnapshots, episodeStart, until, notBefore);
    let summary: ClientCaptureSummary = { captures: [], connections: [], truncated: false };
    let snapshotsLoaded = true;
    // The stored captures are read for at most the newest
    // RETRY_AMP_MAX_ATTRIBUTION_SPAN_MS of the episode and as long a span
    // before it, so the read does not grow with the episode; the captures in
    // between are skipped. For a shorter episode the two are contiguous.
    const fullSpan = Math.min(until - episodeStart, RETRY_AMP_MAX_ATTRIBUTION_SPAN_MS);
    let attributedSpan = fullSpan;
    let cappedSpan: number | null | undefined;
    const spanStart = (span: number) => episodeStart - Math.max(span, RETRY_AMP_WINDOW_MS);
    const readSpan = (span: number) =>
      this.storage.getClientCaptureSummary(ctx.connectionId, spanStart(span), until, {
        skipFrom: episodeStart,
        skipTo: until - span,
        maxRows: RETRY_AMP_MAX_CAPTURE_ROWS,
      });
    // One storage read spans the whole attribution range, so a connection
    // carries one identity (the name of its newest reading) in the baseline,
    // the episode and the newest capture alike; the span is split into
    // baseline and episode here. A read past RETRY_AMP_MAX_CAPTURE_ROWS stops
    // early; the rows per capture then give the longest span that fits, the
    // same on both sides, and that span is read instead. If the reads fail,
    // hang or not even the shortest span fits, the ranking by command rate
    // still stands. better-sqlite3 runs them synchronously, before the timeout
    // can fire, so the row bound is what keeps them short there.
    try {
      ({ summary, span: attributedSpan, capped: cappedSpan } = await withTimeout(
        (async () => {
          const full = await readSpan(fullSpan);
          if (!full.truncated) return { summary: full, span: fullSpan, capped: undefined };
          const counts = await this.storage.getClientCaptureRowCounts(
            ctx.connectionId,
            spanStart(fullSpan),
            until,
            { skipFrom: episodeStart, skipTo: until - fullSpan },
          );
          const span = fitAttributionSpan(counts, episodeStart, until, fullSpan, RETRY_AMP_MAX_CAPTURE_ROWS);
          if (span === null || span === fullSpan) return { summary: full, span: fullSpan, capped: null };
          const shortened = await readSpan(span);
          return { summary: shortened, span, capped: shortened.truncated ? null : span };
        })(),
        RETRY_AMP_ATTRIBUTION_TIMEOUT_MS,
      ));
    } catch (error) {
      snapshotsLoaded = false;
      this.logger.debug(`Client snapshots unavailable for ${ctx.connectionName}: ${String(error)}`);
    }
    this.noteAttributionCap(ctx, episodeStart, cappedSpan);
    const recentStart = until - attributedSpan;
    const fullBaselineStart = spanStart(attributedSpan);
    const baselineStart =
      notBefore === null ? fullBaselineStart : Math.max(fullBaselineStart, notBefore + 1);
    const baselineScale =
      (episodeStart - fullBaselineStart) / Math.max(episodeStart - baselineStart, 1);
    // Every capture lists the monitor's own connection, so a baseline with
    // client readings has a capture group in it.
    const baselineRead = summary.captures.some(
      (row) => row.capturedAt >= baselineStart && row.capturedAt < episodeStart,
    );
    const capture = latestCaptureGroups(summary, episodeStart);
    const reconnectsKnown =
      snapshotsLoaded &&
      !summary.truncated &&
      capture.length > 0 &&
      baselineRead &&
      baselineScale <= RETRY_AMP_MAX_BASELINE_SCALE;
    const ratesKnown = hasRatePair(snapshots);
    // The id growth between the last capture before the episode and the first
    // one in it is split by time between the baseline and the episode. After
    // skipped captures there is no such interval: the growth up to the first
    // capture read again is not the episode's newest span, so each side counts
    // only between its own captures. The baseline's id growth starts at its
    // first capture: before a cut baseline that interval holds the previous
    // episode's churn.
    const contiguous = recentStart === episodeStart;
    const episodeCaptures = contiguous
      ? summary.captures
      : summary.captures.filter((row) => row.capturedAt >= recentStart);
    const baselineCaptures = summary.captures.filter(
      (row) => row.capturedAt >= baselineStart && (contiguous || row.capturedAt < episodeStart),
    );
    const ranked = rankRetryAmplificationContributors({
      ...snapshots,
      capture,
      storedConnections: summary.connections,
      newConnections: reconnectsKnown
        ? estimateNewConnections(
            newConnectionsBetween(summary.connections, recentStart, until),
            episodeCaptures,
            recentStart,
            until,
          )
        : [],
      baselineConnections: reconnectsKnown
        ? estimateNewConnections(
            newConnectionsBetween(summary.connections, baselineStart, episodeStart - 1),
            baselineCaptures,
            baselineStart,
            episodeStart,
          ).map((group) => ({ ...group, count: group.count * baselineScale }))
        : [],
    });
    if (ranked.length > 0) return ranked;
    return reconnectsKnown && ratesKnown ? [] : null;
  }

  // `coveredMs` is the span the row cap shortened this attribution to, null
  // when no span fitted, undefined when the cap did not apply. The warning is
  // logged once per episode; the span of the newest attribution is kept for
  // the finding's message.
  private noteAttributionCap(
    ctx: ConnectionContext,
    episodeStart: number,
    coveredMs: number | null | undefined,
  ): void {
    const known = this.retryAmplificationCapped.get(ctx.connectionId);
    if (coveredMs === undefined) {
      if (known !== undefined) known.coveredMs = undefined;
      return;
    }
    if (known?.episodeStart !== episodeStart) {
      const cap = `Client captures for ${ctx.connectionName} exceed ${RETRY_AMP_MAX_CAPTURE_ROWS} rows`;
      this.logger.warn(
        coveredMs === null
          ? `${cap} even over the shortest span; reconnects not ranked for this retry amplification episode`
          : `${cap}; reconnects ranked over the newest ${attributionSpanMinutes(coveredMs)} min of this retry amplification episode and as long before it`,
      );
    }
    this.retryAmplificationCapped.set(ctx.connectionId, { episodeStart, coveredMs });
  }

  getRetryAmplificationContributors(connectionId: string): RetryAmplificationContributor[] | null {
    const state = this.retryAmplificationState.get(connectionId);
    const cached = this.retryAmplificationContributors.get(connectionId);
    if (state === undefined || cached === undefined) return null;
    return latestEpisodeStart(state) === cached.episodeStart ? cached.contributors : null;
  }

  getRetryAmplificationStatus(connectionId: string): RetryAmplificationStatus & {
    topContributors: RetryAmplificationContributor[] | null;
    nodes: (RetryAmplificationStatus & { node: string })[];
  } {
    const prefix = `${connectionId}@`;
    const nodes = [...this.retryAmplificationState.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, state]) => ({ node: key.slice(prefix.length), ...describeRetryAmplificationState(state) }))
      .sort((a, b) => a.node.localeCompare(b.node));
    return {
      ...describeRetryAmplificationState(this.retryAmplificationState.get(connectionId)),
      topContributors: this.getRetryAmplificationContributors(connectionId),
      nodes,
    };
  }

  /**
   * How often (in polls) the cached commandlog-reply-larger-than threshold is
   * re-read via CONFIG GET. Mirrors COB_LIMIT_RECHECK_POLLS: a slow-changing
   * config value doesn't need re-fetching on every ~1s poll, but a runtime
   * CONFIG SET should still be picked up eventually.
   */
  private static readonly LARGE_REPLY_THRESHOLD_RECHECK_POLLS = 60;

  /**
   * Large-reply commandlog throughput pressure (valkey-io/valkey#2926): warns
   * when a hot command is repeatedly producing replies that cross the
   * configured `commandlog-reply-larger-than` threshold, meaning it routinely
   * pays the LARGE-REPLY logging/copy path's cost — observed upstream to cost
   * up to ~25% GET throughput, and still unfixed (PR #3397 only raised the
   * default threshold).
   *
   * Entries come from `CommandLogAnalyticsService`'s cache, which is already
   * populated on its own ~30s poll cadence — this method issues NO extra
   * COMMANDLOG call. The threshold config is fetched via CONFIG GET only when
   * there is at least one cached entry to evaluate, and even then only on a
   * slow recheck cadence (like the COB limit triplet), so a connection that
   * never produces large replies costs nothing beyond the free cache read.
   *
   * State-based with per-offending-command dedupe (mirrors
   * detectEmptyShardPrimaries' activeTopologyConflicts): each distinct
   * offending command is alerted once, and dropping out of the current
   * offender set (recovery, or threshold raised past its replies) clears its
   * signature so a later recurrence alerts again.
   */
  private async detectLargeReplyPressure(ctx: ConnectionContext, timestamp: number): Promise<void> {
    try {
      const cachedEntries = this.commandLogAnalytics.getCachedEntries(
        'large-reply',
        ctx.connectionId,
      );

      if (cachedEntries.length === 0) {
        this.largeReplyHeld.delete(ctx.connectionId);
        // Nothing to evaluate this poll. Also clears any stale active
        // offenders (e.g. after COMMANDLOG RESET) so a future recurrence
        // re-alerts rather than staying suppressed by dedupe forever.
        if ((this.activeLargeReplyOffenders.get(ctx.connectionId)?.size ?? 0) > 0) {
          this.activeLargeReplyOffenders.set(ctx.connectionId, new Set());
        }
        return;
      }

      let thresholdBytes = this.largeReplyThresholdCache.get(ctx.connectionId) ?? null;
      const countdown = this.largeReplyThresholdRecheck.get(ctx.connectionId) ?? 0;
      if (countdown > 0) {
        this.largeReplyThresholdRecheck.set(ctx.connectionId, countdown - 1);
      } else {
        try {
          const raw = await ctx.client.getConfigValue('commandlog-reply-larger-than');
          const parsed = raw !== null ? parseInt(raw, 10) : NaN;
          if (Number.isFinite(parsed)) {
            thresholdBytes = parsed;
            this.largeReplyThresholdCache.set(ctx.connectionId, parsed);
          }
          this.largeReplyThresholdRecheck.set(
            ctx.connectionId,
            AnomalyService.LARGE_REPLY_THRESHOLD_RECHECK_POLLS,
          );
        } catch (cfgErr) {
          // A refused CONFIG is asked again on the same slow cadence; a
          // transient failure with no threshold known yet, on the next poll.
          if (isConfigRefusal(cfgErr) || thresholdBytes !== null) {
            this.largeReplyThresholdRecheck.set(
              ctx.connectionId,
              AnomalyService.LARGE_REPLY_THRESHOLD_RECHECK_POLLS,
            );
          }
          this.logger.debug(
            `CONFIG GET commandlog-reply-larger-than failed for ${ctx.connectionName}: ${cfgErr instanceof Error ? cfgErr.message : cfgErr}`,
          );
        }
      }

      // Threshold unknown (never successfully fetched) or negative (large-reply
      // logging disabled server-side) — nothing meaningful to compare against.
      // Clear any armed offenders too (as the empty-cache path does): cached
      // LARGE-REPLY entries can linger after logging is disabled, so without
      // this the re-arm reconcile below is skipped and prior command signatures
      // stay armed — suppressing recurrence alerts if logging is later
      // re-enabled, until a COMMANDLOG RESET or connection cleanup.
      if (thresholdBytes === null || thresholdBytes < 0) {
        this.largeReplyHeld.delete(ctx.connectionId);
        if ((this.activeLargeReplyOffenders.get(ctx.connectionId)?.size ?? 0) > 0) {
          this.activeLargeReplyOffenders.set(ctx.connectionId, new Set());
        }
        return;
      }

      const entries: LargeReplyEntry[] = cachedEntries.map((e) => {
        return {
          command: (e.command[0] ?? '').toUpperCase(),
          replyBytes: e.duration,
          timestamp: e.timestamp,
        };
      });

      const offenders = detectLargeReplyPressure(entries, thresholdBytes);
      // Log timestamps are in seconds.
      const recent = detectLargeReplyPressure(
        entries.filter((entry) => entry.timestamp * 1000 >= timestamp - LARGE_REPLY_RECENT_MS),
        thresholdBytes,
      );
      if (recent.length > 0) {
        this.largeReplyHeld.set(ctx.connectionId, {
          nodeAddr: `${ctx.host}:${ctx.port}`,
          thresholdBytes,
          worstBytes: Math.max(...recent.map((offender) => offender.worstBytes)),
          commands: recent.map((offender) => offender.command),
          at: timestamp,
        });
      } else {
        this.largeReplyHeld.delete(ctx.connectionId);
      }

      const active = this.connectionClaims(
        this.activeLargeReplyOffenders,
        ctx.connectionId,
        () => new Set<string>(),
      );
      const currentSignatures = new Set(offenders.map(largeReplyPressureSignature));

      for (const offender of offenders) {
        const signature = largeReplyPressureSignature(offender);
        if (active.has(signature)) continue; // already alerted for this command
        active.add(signature);

        const event: AnomalyEvent = {
          id: randomUUID(),
          timestamp,
          metricType: MetricType.LARGE_REPLY_PRESSURE,
          anomalyType: AnomalyType.SPIKE,
          severity: AnomalySeverity.WARNING,
          value: offender.crossings,
          baseline: 0,
          zScore: 0,
          stdDev: 0,
          threshold: thresholdBytes,
          message: offender.message,
          resolved: false,
          connectionId: ctx.connectionId,
        };
        this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
        await this.addLatchedAnomaly(event, ctx, `${ctx.connectionId}:${signature}`, () => {
          this.activeLargeReplyOffenders.get(ctx.connectionId)?.delete(signature);
        });
      }

      // Keep only signatures still offending so a resolved-then-recurring
      // command alerts again (mirrors activeTopologyConflicts).
      for (const signature of active) {
        if (!currentSignatures.has(signature)) active.delete(signature);
      }
    } catch (err) {
      this.logger.debug(
        `Failed to check large-reply commandlog pressure for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Detect fork-based-persistence copy-on-write (COW) memory blow-up / OOM risk
   * (valkey-io/valkey#3609). BGSAVE and AOF rewrite fork the server; writes
   * arriving while the child runs dirty COW-shared pages, so RSS climbs toward
   * used_memory + bytes-written-during-save and can cross available RAM, letting
   * the OOM killer terminate the server mid-save. Surfaces the LIVE risk while a
   * save runs and the PROJECTED risk (from the last save's COW) when write
   * pressure makes the next save imminent.
   *
   * State-based with escalation-only hysteresis (mirrors detectClientSaturation /
   * detectCobPressure): the finding is emitted on escalation and it re-arms once
   * the risk has stayed lower for FORK_REARM_MS, or reads lower after the user resolved it.
   */
  private async detectForkMemoryRisk(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    nodeAddr?: string,
    nodeId?: string,
  ): Promise<void> {
    const key = nodeAddr ? topologyStateKey(ctx.connectionId, nodeAddr) : ctx.connectionId;
    const state = this.forkMemoryState.get(key) ?? createForkMemoryState();
    this.forkMemoryState.set(key, state);

    // Current write rate from the per-poll delta of rdb_changes_since_last_save.
    // max(0, …) absorbs the counter reset on an RDB save (and server restart);
    // null on the first poll (no baseline yet) so the projected path stays quiet
    // until a rate can be measured.
    let writeRatePerSec: number | null = null;
    let rateBaselineMissing = false;
    const currentChanges = this.parseNumber(info.rdb_changes_since_last_save);
    if (currentChanges !== null) {
      const prev = this.forkMemLastChanges.get(key);
      rateBaselineMissing = prev === undefined;
      if (prev !== undefined) {
        const dtSec = (timestamp - prev.ts) / 1000;
        if (dtSec > 0) {
          writeRatePerSec = Math.max(0, currentChanges - prev.changes) / dtSec;
        }
      }
      this.forkMemLastChanges.set(key, { changes: currentChanges, ts: timestamp });
    }

    const usedMemoryRss = this.parseNumber(info.used_memory_rss);
    const usedMemory = this.parseNumber(info.used_memory) ?? usedMemoryRss;
    if (usedMemory === null) return;
    const saving = info.rdb_bgsave_in_progress === '1' || info.aof_rewrite_in_progress === '1';
    if (rateBaselineMissing && !saving) return;

    // The node's memory limit, when the connection or the platform gives one: in a container
    // total_system_memory is the host's RAM, not what the kernel kills at. A valkey-proxy read
    // sums used_memory_rss over its shards and has no total_system_memory, so the limit of one
    // node is not taken for it and the check stays off.
    const systemMemory = this.parseNumber(info.total_system_memory);
    const limitAddr = nodeAddr ?? `${ctx.host}:${ctx.port}`;
    let memoryLimit =
      !nodeAddr && isProxyClient(ctx.client)
        ? null
        : this.connectionRegistry.knownMemoryLimit(ctx.connectionId, limitAddr, nodeId);
    // The kernel kills a server whose data passes its limit, so a platform's limit below that is
    // another container's: a TCP proxy's in front of it. The resident set alone does not say so:
    // it counts pages of the binary that are charged to another container, and reads above the
    // limit on a server that is only close to it.
    const usedByData = this.parseNumber(info.used_memory);
    if (
      memoryLimit?.basis === 'platform' &&
      usedByData !== null &&
      usedMemoryRss !== null &&
      memoryLimit.bytes < Math.min(usedByData, usedMemoryRss)
    ) {
      this.connectionRegistry.rejectPlatformMemoryLimit(
        ctx.connectionId,
        limitAddr,
        memoryLimit.bytes,
      );
      memoryLimit = null;
    }
    if (
      memoryLimitLooksMissing(memoryLimit !== null, this.parseNumber(info.maxmemory), systemMemory)
    ) {
      this.forkMemoryOnSharedHost.set(key, true);
    } else {
      this.forkMemoryOnSharedHost.delete(key);
    }

    const finding = evaluateForkMemoryRisk(state, {
      bgsaveInProgress: info.rdb_bgsave_in_progress === '1',
      aofRewriteInProgress: info.aof_rewrite_in_progress === '1',
      currentCowSize: this.parseNumber(info.current_cow_size),
      rdbLastCowSize: this.parseNumber(info.rdb_last_cow_size),
      aofLastCowSize: this.parseNumber(info.aof_last_cow_size),
      latestForkUsec: this.parseNumber(info.latest_fork_usec),
      usedMemory,
      usedMemoryRss,
      totalSystemMemory: systemMemory,
      memoryLimit,
      writeRatePerSec,
      timestamp,
    });

    if (finding === null) return;

    // The memory at which the projected peak sits at 70%, ten points under the
    // 80% warning: RAM on the host basis, the node's memory limit otherwise.
    const values = [
      {
        setting: forkLimitSetting(finding.basis),
        current: megabytes(finding.limitBytes, false),
        target: megabytes(
          (finding.projectedFraction * finding.limitBytes) / (FORK_OOM_WARN_FRACTION - 0.1),
          true,
        ),
        unit: 'MB',
      },
    ];
    const isCritical = finding.level === 'critical';
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.FORK_MEMORY_RISK,
      anomalyType: AnomalyType.SPIKE,
      severity: isCritical ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
      value: Math.round(finding.projectedFraction * 100),
      baseline: Math.round(FORK_OOM_WARN_FRACTION * 100),
      zScore: 0,
      stdDev: 0,
      // Report the boundary actually crossed, not always the WARN fraction.
      threshold: Math.round((isCritical ? FORK_OOM_CRIT_FRACTION : FORK_OOM_WARN_FRACTION) * 100),
      values,
      message: `${isCritical ? 'CRITICAL' : 'WARNING'}: ${finding.message}`,
      resolved: false,
      connectionId: ctx.connectionId,
      dedupeKey: finding.kind,
      ...(nodeAddr ? { nodeAddr } : {}),
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    if (nodeAddr) this.trackFanoutNodeEvent(key, event.id, `${event.metricType}:${event.dedupeKey}`);
    // Acknowledged ahead of the save: the user can resolve the event while it runs.
    const rearm = forkMemoryRearm(state);
    acknowledgeForkMemoryFinding(state, finding, event.id);
    await this.addLatchedAnomaly(event, ctx, key, rearm, () =>
      this.untrackFanoutNodeEvent(key, event.id),
    );
  }

  /**
   * Whether client-buffer eviction is active for this connection. Cached once from
   * `maxmemory-clients` (getConfigValue): a value of "0" means eviction is disabled
   * so evicted_clients can't climb and we skip the detector. On an unreadable or
   * absent config we default to enabled (better to arm than to miss a real storm).
   */
  private async clientEvictionEnabled(ctx: ConnectionContext): Promise<boolean> {
    let limit = this.clientEvictionLimit.get(ctx.connectionId);
    if (limit === undefined) {
      try {
        limit = (await ctx.client.getConfigValue('maxmemory-clients')) ?? '';
      } catch {
        limit = '';
      }
      this.clientEvictionLimit.set(ctx.connectionId, limit);
    }
    return limit.trim() !== '0';
  }

  /**
   * Message for a client-eviction spike. Surfaces the maxmemory-clients limit and
   * current client-buffer memory so operators can tell the justified case (real
   * client-buffer pressure) from the over-aggressive one (valkey#4151), where the
   * same eviction happens with comfortable headroom below the limit.
   */
  private describeClientEviction(
    delta: number,
    info: Record<string, string>,
    connectionId: string,
    severity: AnomalySeverity,
  ): string {
    const limit = this.clientEvictionLimit.get(connectionId)?.trim() || 'unset';
    const memClients = info['mem_clients_normal'];
    // mem_clients_normal is sampled in the same poll that already saw the eviction,
    // i.e. AFTER eviction freed buffers — it reflects post-reclaim memory, not the
    // pressure that triggered the eviction. Surface it with that caveat rather than
    // letting a low reading be misread as headroom (a false over-aggressive signal).
    const memPart = memClients
      ? ` Post-eviction client-buffer memory ~${memClients} bytes (sampled after buffers were ` +
        `reclaimed, so it understates the pre-eviction peak).`
      : '';
    return (
      `${severity.toUpperCase()}: ${delta} Valkey client${delta === 1 ? '' : 's'} disconnected by ` +
      `maxmemory-clients eviction in the last interval (maxmemory-clients=${limit}).${memPart} ` +
      `Eviction has already freed buffers, so this snapshot alone can't separate an over-aggressive ` +
      `eviction from a justified one: if evictions recur while the limit sits well above steady-state ` +
      `client memory, eviction may be over-aggressive (valkey#4151); if they cluster with rising ` +
      `client-buffer memory, it is genuine pressure — raise maxmemory-clients or investigate large ` +
      `client output buffers (pub/sub, MONITOR, oversized replies).`
    );
  }

  private static readonly COB_LIMIT_RECHECK_POLLS = 60;

  private cobLimitRecheckReads(key: string): number {
    const connectionId = connectionOfStateKey(key);
    const readPolls = key === connectionId ? 1 : this.nodeReadPolls(connectionId, key);
    return Math.ceil(AnomalyService.COB_LIMIT_RECHECK_POLLS / readPolls);
  }

  /**
   * Replication output-buffer pressure (valkey-io/valkey#3963). Standalone
   * primaries and primaries with zero replicas (and no pending state) add no
   * command overhead. CLIENT LIST being unavailable degrades to the
   * mem_clients_slaves aggregate (which still needs the limit triplet for a
   * ratio); CONFIG GET being unavailable degrades further, to the
   * growth-gated sync_full delta alone. Neither crashes the poll. The limit
   * triplet is cached and re-read on a slow cadence so a runtime CONFIG SET
   * is eventually picked up. A read the server refuses is repeated on that
   * same slow cadence; a read that fails another way with no limit known yet
   * retries next poll.
   */
  private async detectCobPressure(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    nodeAddr?: string,
    reads: CobReads = this.seedCobReads(ctx),
  ): Promise<void> {
    const key = nodeAddr ? topologyStateKey(ctx.connectionId, nodeAddr) : ctx.connectionId;
    if (info.role !== 'master') {
      this.cobHeld.delete(key);
      const hadState = this.cobState.delete(key);
      this.cobLastSyncFull.delete(key);
      if (hadState && !nodeAddr) {
        try {
          this.prometheusService.updateReplBufferPressure(ctx.connectionId, []);
        } catch (promErr) {
          this.logger.debug(
            `Failed to clear repl buffer gauge for ${ctx.connectionName}: ${promErr instanceof Error ? promErr.message : promErr}`,
          );
        }
      }
      return;
    }

    const connectedSlaves = this.parseNumber(info.connected_slaves) ?? 0;

    let syncFullDelta = 0;
    const syncFull = this.parseNumber(info.sync_full);
    if (syncFull !== null) {
      const prev = this.cobLastSyncFull.get(key);
      if (prev !== undefined && syncFull > prev) {
        syncFullDelta = syncFull - prev;
      }
      this.cobLastSyncFull.set(key, syncFull);
    }

    const state = this.cobState.get(key) ?? createCobConnectionState();
    this.cobState.set(key, state);

    if (connectedSlaves === 0 && state.replicas.size === 0 && syncFullDelta === 0) {
      // A replica cut off in the loop may stay away for minutes before its next sync: the hold
      // goes only once its gap has passed.
      const held = this.cobHeld.get(key);
      if (held && timestamp - held.lastAt > cobHoldGap(held)) this.cobHeld.delete(key);
      return;
    }

    let limit = this.cobLimitCache.get(key) ?? null;
    const countdown = this.cobLimitRecheck.get(key) ?? 0;
    if (countdown > 0) {
      this.cobLimitRecheck.set(key, countdown - 1);
    } else {
      try {
        const parsed = parseSlaveOutputBufferLimit(await reads.limit());
        if (parsed !== null) {
          limit = parsed;
          this.cobLimitCache.set(key, parsed);
        }
        // An answer without a replica class is an answer: asked again slowly.
        this.cobLimitRecheck.set(key, this.cobLimitRecheckReads(key));
      } catch (cobErr) {
        // A server that refuses CONFIG (every managed one) was asked on every
        // poll, and each refusal is an error reply on the server being
        // watched: it is asked again no sooner than after a success. A timeout
        // or a dropped read with no limit known yet is retried on the next
        // poll, since that is when the limit is needed.
        if (isConfigRefusal(cobErr) || limit !== null) {
          this.cobLimitRecheck.set(key, this.cobLimitRecheckReads(key));
        }
        this.logger.debug(
          `CONFIG GET client-output-buffer-limit failed for ${ctx.connectionName}: ${cobErr instanceof Error ? cobErr.message : cobErr}`,
        );
      }
    }

    let replicas: ReplicaObservation[] | null = [];
    if (connectedSlaves > 0) {
      try {
        replicas = await reads.replicas();
      } catch (listErr) {
        this.logger.debug(
          `CLIENT LIST TYPE replica failed for ${ctx.connectionName}: ${listErr instanceof Error ? listErr.message : listErr}`,
        );
        replicas = null;
      }
    }

    const restored = this.restoredCobLevel.get(key);
    if (restored && applyRestoredCobLevels(state, restored, replicas !== null, timestamp)) {
      this.restoredCobLevel.delete(key);
    }

    if (!nodeAddr) {
      const hardBytes = limit !== null ? limit.hardBytes : 0;
      const gaugeEntries =
        replicas !== null && hardBytes > 0
          ? replicas.map((r) => {
              return { replica: r.addr, ratio: r.omem / hardBytes };
            })
          : [];
      try {
        this.prometheusService.updateReplBufferPressure(ctx.connectionId, gaugeEntries);
      } catch (promErr) {
        this.logger.debug(
          `Failed to update repl buffer gauge for ${ctx.connectionName}: ${promErr instanceof Error ? promErr.message : promErr}`,
        );
      }
    }

    const findings = evaluateCobPressure(state, {
      replicas,
      limit,
      memClientsSlaves: this.parseNumber(info.mem_clients_slaves),
      connectedSlaves,
      syncFullDelta,
      timestamp,
    });

    for (const finding of findings) {
      // Twice the replica's observed buffer, so the same burst sits at 50% of
      // the limit, under the 60% warning. A hard-limit finding also raises the
      // soft limit when this buffer is already past the soft warning, because
      // the hard check runs first and would otherwise hide that disconnect.
      // Aggregate and resync-loop findings have no per-replica buffer.
      const omem = replicas?.find((r) => r.addr === finding.replicaAddr)?.omem;
      const values =
        limit !== null && omem !== undefined && finding.ratio !== null
          ? outputBufferValues(limit, omem, finding.kind)
          : undefined;
      const isCritical = finding.level === 'critical';
      const event: AnomalyEvent = {
        id: randomUUID(),
        timestamp,
        metricType: MetricType.REPL_BUFFER_PRESSURE,
        anomalyType: AnomalyType.SPIKE,
        severity: isCritical ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
        value: finding.ratio !== null ? Math.round(finding.ratio * 100) : 0,
        baseline:
          finding.kind === 'soft-sustained' ? (limit?.softBytes ?? 0) : (limit?.hardBytes ?? 0),
        zScore: 0,
        stdDev: 0,
        threshold: Math.round(COB_WARN_RATIO * 100),
        ...(values ? { values } : {}),
        message: `${isCritical ? 'CRITICAL' : 'WARNING'}: ${finding.message}`,
        resolved: false,
        connectionId: ctx.connectionId,
        dedupeKey: cobPressureLatch(finding),
        ...(nodeAddr ? { nodeAddr } : {}),
      };
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
      if (nodeAddr) this.trackFanoutNodeEvent(key, event.id, `${event.metricType}:${event.dedupeKey}`);
      await this.addLatchedAnomaly(
        event,
        ctx,
        `${key}:${event.dedupeKey}`,
        cobPressureRearm(state, finding),
        () => this.untrackFanoutNodeEvent(key, event.id),
      );
      acknowledgeCobFinding(state, finding);
    }
    this.noteCobHeld(key, nodeAddr ?? `${ctx.host}:${ctx.port}`, state, limit, timestamp);
  }

  // A replica seen this poll whose buffer is at CRITICAL, or over the soft limit itself, or a
  // pressured replica cut off, shows the pressure config_tune is for; config_tune also needs
  // the cut-offs themselves, so short bursts that never get a replica cut off do not count. The server cuts such a replica off within the soft
  // seconds and it syncs again, so the hold lasts while the pressure is seen again within
  // COB_HOLD_GAP_MS, or COB_LOOP_GAP_MS once a cut-off was seen, not only while one replica
  // stays over. It starts again when the limit it is judged against changes.
  private noteCobHeld(
    key: string,
    nodeAddr: string,
    state: CobConnectionState,
    limit: SlaveOutputBufferLimit | null,
    timestamp: number,
  ): void {
    const previous = this.cobHeld.get(key);
    const cutOff = state.lastCutOffAt === timestamp;
    const pressured =
      limit !== null &&
      (cutOff ||
        [...state.replicas.values()].some(
          (replica) =>
            replica.lastSeenAt === timestamp &&
            (replica.ackedLevel === 'critical' || replica.softOverSince != null),
        ));
    if (!pressured) {
      if (previous && timestamp - previous.lastAt > cobHoldGap(previous)) this.cobHeld.delete(key);
      return;
    }
    const judged = { hard: limit.hardBytes, soft: limit.softBytes, seconds: limit.softSeconds };
    const going =
      previous !== undefined &&
      timestamp - previous.lastAt <= cobHoldGap(previous) &&
      previous.limit.hard === judged.hard &&
      previous.limit.soft === judged.soft &&
      previous.limit.seconds === judged.seconds;
    this.cobHeld.set(key, {
      nodeAddr,
      since: going ? previous.since : timestamp,
      lastAt: timestamp,
      cutOffs: (going ? previous.cutOffs : 0) + (cutOff ? 1 : 0),
      limit: judged,
    });
  }

  /**
   * Primaries of this connection's cluster (the seed and its members) whose replica output
   * buffer is held at CRITICAL, or past the soft limit for its seconds, with when that began
   * and the replica limit it was judged against, in bytes.
   */
  cobPressure(connectionId: string): CobHeld[] {
    const peers = new Set(this.slotMovePeersOf(connectionId));
    // A primary not read for longer than the gap, or whose pressure was last seen that long
    // ago, holds nothing.
    const now = Date.now();
    return [...this.cobHeld]
      .filter(([key, held]) => peers.has(connectionOfStateKey(key)) && now - held.lastAt <= cobHoldGap(held))
      .map(([, held]) => ({ ...held, limit: { ...held.limit } }));
  }

  // A primary whose INFO persistence reads rdb_last_bgsave_status:err is held from the first
  // such read; ok, or the node read as a replica, ends the hold. A read without the field
  // (a Sentinel, a proxy) leaves it as it was.
  private noteFailedSnapshot(
    key: string,
    nodeAddr: string,
    info: Record<string, string>,
    timestamp: number,
  ): void {
    const status = info['rdb_last_bgsave_status'];
    if (status === undefined || status === '') return;
    if (status !== 'err' || info['role'] !== 'master') {
      this.failedSnapshotHeld.delete(key);
      return;
    }
    const previous = this.failedSnapshotHeld.get(key);
    const going =
      previous !== undefined &&
      previous.nodeAddr === nodeAddr &&
      timestamp - previous.lastAt <= FAILED_SNAPSHOT_SEEN_MS;
    this.failedSnapshotHeld.set(key, {
      nodeAddr,
      since: going ? previous.since : timestamp,
      lastAt: timestamp,
    });
  }

  /**
   * Primaries of this connection's cluster (the seed and its members), or the standalone node,
   * whose last snapshot failed, with when that was first read.
   */
  failedSnapshots(connectionId: string): FailedSnapshotHeld[] {
    const peers = new Set(this.slotMovePeersOf(connectionId));
    const now = Date.now();
    return [...this.failedSnapshotHeld]
      .filter(
        ([key, held]) =>
          peers.has(connectionOfStateKey(key)) && now - held.lastAt <= FAILED_SNAPSHOT_SEEN_MS,
      )
      .map(([, held]) => ({ ...held }));
  }

  // A jemalloc node whose allocator_frag_ratio and allocator_frag_bytes are both past the
  // thresholds is held from the first such read; a read under either ends the hold. A read
  // without the fields (a proxy, an allocator that does not report them) leaves it as it was.
  private noteFragmentation(
    key: string,
    nodeAddr: string,
    info: Record<string, string>,
    timestamp: number,
  ): void {
    const ratio = this.parseNumber(info['allocator_frag_ratio']);
    const fragBytes = this.parseNumber(info['allocator_frag_bytes']);
    const allocator = info['mem_allocator'] ?? '';
    if (ratio === null || fragBytes === null) return;
    if (
      !allocator.startsWith('jemalloc') ||
      ratio < FRAGMENTED_RATIO_MIN ||
      fragBytes < FRAGMENTED_BYTES_MIN
    ) {
      this.fragmentedHeld.delete(key);
      return;
    }
    const previous = this.fragmentedHeld.get(key);
    const going =
      previous !== undefined &&
      previous.nodeAddr === nodeAddr &&
      timestamp - previous.lastAt <= FRAGMENTED_SEEN_MS;
    this.fragmentedHeld.set(key, {
      nodeAddr,
      since: going ? previous.since : timestamp,
      lastAt: timestamp,
      ratio,
      fragBytes,
      usedMemory: this.parseNumber(info['used_memory']) ?? 0,
      rss: this.parseNumber(info['used_memory_rss']) ?? 0,
      allocator,
    });
  }

  /**
   * Nodes of this connection's cluster (the seed and its members, and the primaries the fan-out
   * reads) whose allocator holds much more than their live data, with when that was first read.
   */
  fragmentedNodes(connectionId: string): FragmentedHeld[] {
    const peers = new Set(this.slotMovePeersOf(connectionId));
    const now = Date.now();
    return [...this.fragmentedHeld]
      .filter(
        ([key, held]) =>
          peers.has(connectionOfStateKey(key)) && now - held.lastAt <= FRAGMENTED_SEEN_MS,
      )
      .map(([, held]) => ({ ...held }));
  }

  /**
   * Whether a CPU or load check of this connection's cluster is at CRITICAL now: a load level
   * held at critical, a control-plane saturation episode still running (its event is raised once
   * per episode), or a CRITICAL load_saturation or absolute (control-plane) cpu_utilization
   * event in the last 10 minutes. A relative CPU spike is not saturation, and those events stay
   * open until someone resolves them, so older ones do not count.
   */
  cpuCritical(connectionId: string): boolean {
    const now = Date.now();
    return this.slotMovePeersOf(connectionId).some(
      (peer) =>
        this.loadSaturationState.get(peer)?.ackedLevel === 'critical' ||
        this.controlPlaneState.get(peer)?.episodeActive === true ||
        this.recentEventsOf(peer).some(
          (event) =>
            !event.resolved &&
            event.severity === AnomalySeverity.CRITICAL &&
            now - event.timestamp <= CPU_CRITICAL_RECENT_MS &&
            (event.metricType === MetricType.LOAD_SATURATION ||
              (event.metricType === MetricType.CPU_UTILIZATION &&
                isControlPlaneSaturationEvent(event))),
        ),
    );
  }

  /**
   * Whether the fork memory check of the node at this address is at CRITICAL, as read by this
   * connection's cluster (the seed and its members): through the fan-out, or as a member's own
   * node. False when no connection reads that node.
   */
  forkRiskCritical(connectionId: string, nodeAddr: string): boolean {
    return this.slotMovePeersOf(connectionId).some((peer) => {
      const config = this.connectionRegistry.getConfig(peer);
      const keys = [
        topologyStateKey(peer, nodeAddr),
        ...(config && `${config.host}:${config.port}` === nodeAddr ? [peer] : []),
      ];
      return keys.some((key) => this.forkMemoryState.get(key)?.level === 'critical');
    });
  }

  /**
   * Whether the fork memory check of the node at this address, with no known memory limit, is
   * judged against the host's RAM while its maxmemory suggests a container with a lower limit,
   * so that it may read lower than it is. Looked up as forkRiskCritical does.
   */
  forkRiskOnSharedHost(connectionId: string, nodeAddr: string): boolean {
    return this.slotMovePeersOf(connectionId).some((peer) => {
      const config = this.connectionRegistry.getConfig(peer);
      const keys = [
        topologyStateKey(peer, nodeAddr),
        ...(config && `${config.host}:${config.port}` === nodeAddr ? [peer] : []),
      ];
      return keys.some((key) => this.forkMemoryOnSharedHost.has(key));
    });
  }

  private seedCobReads(ctx: ConnectionContext): CobReads {
    return {
      limit: () => ctx.client.getConfigValue('client-output-buffer-limit'),
      replicas: async () =>
        (await ctx.client.getClients({ type: 'replica' })).map((c) => {
          return { addr: c.addr, omem: c.omem };
        }),
    };
  }

  private cobReadsNeeded(key: string, info: Record<string, string>): { limit: boolean; replicas: boolean } {
    if (info.role !== 'master') return { limit: false, replicas: false };
    const connectedSlaves = this.parseNumber(info.connected_slaves) ?? 0;
    const syncFull = this.parseNumber(info.sync_full);
    const lastSyncFull = this.cobLastSyncFull.get(key);
    const active =
      connectedSlaves > 0 ||
      (this.cobState.get(key)?.replicas.size ?? 0) > 0 ||
      (syncFull !== null && lastSyncFull !== undefined && syncFull > lastSyncFull);
    return {
      limit: active && (this.cobLimitRecheck.get(key) ?? 0) === 0,
      replicas: connectedSlaves > 0,
    };
  }

  private async readFanoutCob(
    client: { call(...args: string[]): Promise<unknown> },
    socket: FanoutSocket,
    key: string,
    addr: string,
    info: Record<string, string>,
  ): Promise<CobReads> {
    const needed = this.cobReadsNeeded(key, info);
    const send = <T>(suffix: string, what: string, read: () => Promise<T>): Promise<T> =>
      this.fanoutRead(
        socket,
        `${key}#${suffix}`,
        AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
        `${what} to ${addr} timed out`,
        read,
      );
    const [limit, replicas] = await Promise.allSettled([
      needed.limit
        ? send('cob-limit', 'CONFIG GET', async () => {
            const raw = await client.call('CONFIG', 'GET', 'client-output-buffer-limit');
            return MetricsParser.parseConfigGet(raw as string[])['client-output-buffer-limit'] ?? null;
          })
        : Promise.resolve(null),
      needed.replicas
        ? send('replicas', 'CLIENT LIST', async () => {
            const raw = String(await client.call('CLIENT', 'LIST', 'TYPE', 'replica'));
            return raw.trim()
              ? MetricsParser.parseClientList(raw).map((c) => {
                  return { addr: c.addr, omem: c.omem };
                })
              : [];
          })
        : Promise.resolve([]),
    ]);
    const settled = <T>(result: PromiseSettledResult<T>): Promise<T> =>
      result.status === 'fulfilled' ? Promise.resolve(result.value) : Promise.reject(result.reason);
    return { limit: () => settled(limit), replicas: () => settled(replicas) };
  }

  private trackFanoutNodeEvent(key: string, id: string, latch: string): void {
    const events = this.fanoutNodeEventIds.get(key) ?? new Map<string, string>();
    events.set(id, latch);
    const latest = new Map([...events].map(([eventId, eventLatch]) => [eventLatch, eventId]));
    for (const [eventId, eventLatch] of [...events]) {
      if (events.size <= AnomalyService.FANOUT_NODE_EVENT_LIMIT) break;
      if (latest.get(eventLatch) === eventId) continue;
      events.delete(eventId);
      this.closeLater(eventId);
    }
    this.fanoutNodeEventIds.set(key, events);
  }

  private untrackFanoutNodeEvent(key: string, id: string): void {
    const ids = this.fanoutNodeEventIds.get(key);
    if (!ids?.delete(id)) return;
    if (ids.size === 0) this.fanoutNodeEventIds.delete(key);
  }

  /**
   * Detect non-dataset memory overhead consuming the maxmemory budget
   * (valkey-io/valkey#1792). Operational overhead (used_memory_overhead minus
   * the fixed startup baseline) is charged against the same maxmemory budget as
   * user data, so when it grows it shrinks the room for the dataset and, under
   * an eviction policy, drives eviction of keys that would otherwise fit.
   *
   * State-based with escalation-only hysteresis (mirrors detectClientSaturation
   * and detectCobPressure): the finding is emitted only when the level escalates
   * above the acknowledged level.
   */
  private async detectMemoryOverhead(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    // evicted_keys is a lifetime counter, so feed the per-poll delta. max(0, …)
    // absorbs a counter reset (server restart), like the rejected_connections
    // block above. Tracked BEFORE the maxmemory gate so a stretch with
    // maxmemory unset keeps the baseline current — otherwise the first poll
    // after maxmemory is restored would absorb every eviction from the gap as a
    // single spike and flip the eviction-driven CRITICAL.
    const currentEvicted = this.parseNumber(info.evicted_keys);
    let evictedKeysDelta = 0;
    if (currentEvicted !== null) {
      const lastEvicted = this.memOverheadLastEvictedKeys.get(ctx.connectionId);
      evictedKeysDelta = Math.max(0, currentEvicted - (lastEvicted ?? currentEvicted));
      this.memOverheadLastEvictedKeys.set(ctx.connectionId, currentEvicted);
    }

    const maxmemory = this.parseNumber(info.maxmemory);
    // No eviction budget → the pure detector returns null anyway; skip early.
    if (maxmemory === null || maxmemory <= 0) return;

    const usedMemory = this.parseNumber(info.used_memory);
    const usedMemoryOverhead = this.parseNumber(info.used_memory_overhead);
    const usedMemoryStartup = this.parseNumber(info.used_memory_startup);
    if (usedMemory === null || usedMemoryOverhead === null || usedMemoryStartup === null) {
      return;
    }

    const state = this.memoryOverheadState.get(ctx.connectionId) ?? createMemoryOverheadState();
    this.memoryOverheadState.set(ctx.connectionId, state);

    const finding = evaluateMemoryOverhead(state, {
      usedMemory,
      usedMemoryOverhead,
      usedMemoryStartup,
      usedMemoryDataset: this.parseNumber(info.used_memory_dataset) ?? 0,
      usedMemoryDatasetPerc: this.parseNumber(info.used_memory_dataset_perc),
      maxmemory,
      maxmemoryPolicy: info.maxmemory_policy ?? 'noeviction',
      components: {
        clientsNormal: this.parseNumber(info.mem_clients_normal) ?? 0,
        clientsSlaves: this.parseNumber(info.mem_clients_slaves) ?? 0,
        replBacklog: this.parseNumber(info.mem_replication_backlog) ?? 0,
        replBuffers: this.parseNumber(info.mem_total_replication_buffers) ?? 0,
        aofBuffer: this.parseNumber(info.mem_aof_buffer) ?? 0,
        scriptsFunctions:
          (this.parseNumber(info.used_memory_scripts) ?? 0) +
          (this.parseNumber(info.used_memory_functions) ?? 0),
        clusterLinks: this.parseNumber(info.mem_cluster_links) ?? 0,
      },
      evictedKeysDelta,
      timestamp,
    });

    if (finding === null) return;

    let severity = AnomalySeverity.INFO;
    if (finding.level === 'critical') {
      severity = AnomalySeverity.CRITICAL;
    } else if (finding.level === 'warning') {
      severity = AnomalySeverity.WARNING;
    }
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.MEMORY_OVERHEAD,
      anomalyType: AnomalyType.SPIKE,
      severity,
      value: finding.overheadBytes,
      baseline: maxmemory,
      zScore: 0,
      stdDev: 0,
      // Boundary actually crossed (the detector distinguishes the fraction vs
      // eviction-driven CRITICAL), so value stays consistent with threshold.
      threshold: Math.round(maxmemory * finding.thresholdFraction),
      message: finding.message,
      resolved: false,
      connectionId: ctx.connectionId,
    };
    if (severity === AnomalySeverity.INFO) {
      this.logger.log(`Advisory for ${ctx.connectionName}: ${event.message}`);
    } else {
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    }
    await this.addLatchedAnomaly(
      event,
      ctx,
      `${ctx.connectionId}:${finding.level === 'info' ? 'note' : 'level'}`,
      memoryOverheadRearm(state, finding),
    );
    acknowledgeMemoryOverheadFinding(state, finding);
  }

  /**
   * Control-plane saturation (valkey-io/valkey#3927): sustained ≥90% CPU
   * paired with control-plane impact evidence — probe RTT spike, replica
   * drops (a lone single drop needs a second signal; see the detector), or a
   * recent replication/cluster/COB anomaly. Emits one synthetic
   * CRITICAL CPU_UTILIZATION event per episode; the correlator maps its
   * structural marker to CONTROL_PLANE_SATURATION. CPU alone never fires.
   */
  private async detectControlPlaneSaturation(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    cpuUtilization: number | null,
    probeRttMs: number | null,
    cpuCounterReset: boolean,
  ): Promise<void> {
    const state = this.controlPlaneState.get(ctx.connectionId) ?? createControlPlaneState();
    this.controlPlaneState.set(ctx.connectionId, state);

    const connectedSlaves = this.parseNumber(info.connected_slaves);
    let replicaDropCount = 0;
    if (connectedSlaves !== null) {
      const prev = this.cpSatLastConnectedSlaves.get(ctx.connectionId);
      if (prev !== undefined && connectedSlaves < prev) {
        replicaDropCount = prev - connectedSlaves;
      }
      this.cpSatLastConnectedSlaves.set(ctx.connectionId, connectedSlaves);
    }

    const recentControlPlaneEvents = [...this.recentAnomalies, ...this.fleetSpikes.pendingOf(ctx.connectionId)]
      .filter((a) => {
        return (
          a.connectionId === ctx.connectionId &&
          !a.nodeAddr &&
          timestamp - a.timestamp <= SATURATION_CORROBORATION_WINDOW_MS &&
          CONTROL_PLANE_CORROBORATING_METRICS.includes(a.metricType) &&
          isControlPlaneSaturationEvent(a) === false
        );
      })
      .map((a) => {
        return { metricType: a.metricType as string, timestamp: a.timestamp };
      });

    const finding = evaluateControlPlaneSaturation(state, {
      cpuUtilization,
      cpuCounterReset,
      probeRttMs,
      replicaDropCount,
      recentControlPlaneEvents,
      timestamp,
    });
    if (finding === null) {
      return;
    }

    const event = createControlPlaneSaturationEvent(
      finding,
      randomUUID(),
      timestamp,
      ctx.connectionId,
    );
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    await this.addLatchedAnomaly(event, ctx, ctx.connectionId, controlPlaneSaturationRearm(state));
    acknowledgeSaturationFinding(state, timestamp);
  }

  private static readonly RAFT_CHURN_WINDOW_MS = 60_000;
  private static readonly RAFT_CHURN_MIN_ELECTIONS = 3;
  // The leaderless windows are derived from cluster-node-timeout (see
  // raftLeaderlessWindows): a quorum-lost node re-enters candidate/pre-candidate
  // within ~1 election timeout (randomised up to ~2x node-timeout), so the
  // recovery window must exceed that to avoid closing between the seeks of an
  // oscillating outage, while still being short enough that a one-off blip
  // settles and clears before the (larger) fire window elapses.
  private static readonly RAFT_DEFAULT_NODE_TIMEOUT_MS = 15_000;
  private static readonly RAFT_RECOVERED_FLOOR_MS = 30_000;
  private static readonly RESHARD_P99_LOOKBACK_MS = 120_000;
  private static readonly RESHARD_P99_REFRESH_MS = 30_000;
  // Clamp the node-timeout used for sizing (not the derived window): the recovery
  // window must stay 3x node-timeout to exceed the ~2x inter-seek gap, so bounding
  // the *input* keeps that invariant for every realistic tuning (this covers up to
  // a 5-minute node-timeout) while still bounding worst-case detection latency.
  private static readonly RAFT_MAX_NODE_TIMEOUT_MS = 300_000;
  private static readonly RAFT_FIRE_MARGIN_MS = 10_000;
  // When cluster-node-timeout is unreadable we fall back to the default window but
  // keep retrying the lookup every this-many polls — so we neither hammer CONFIG on
  // every poll (an ACL-restricted read) nor pin the wrong default forever if the
  // read only fails transiently at startup on a cluster with a larger real timeout.
  private static readonly RAFT_NODE_TIMEOUT_RECHECK_POLLS = 60;

  /**
   * Health of a Valkey Raft cluster (Cluster V2, `cluster-protocol raft`), from
   * the connected node's `CLUSTER INFO`. No-op in gossip mode. Two signals,
   * calibrated against a live 3-node Raft cluster (majority killed, sampled 60s):
   *
   * - **Leaderless / quorum loss (CRITICAL):** the node repeatedly seeks a
   *   leader (`candidate`/`pre-candidate`) it cannot elect while the commit index
   *   stays frozen. `cluster_state` is deliberately NOT used — a surviving
   *   replica keeps reporting `cluster_state:ok` through a majority outage. A
   *   watch opens when seeking begins and fires only if the node keeps failing to
   *   settle for the fire window. The watch closes (no alert) when a leader
   *   emerges, the commit index advances, or the node stops seeking for the
   *   recovery window — so a one-off election blip that re-hears its leader on an
   *   idle cluster (commit never advances, role never becomes leader) settles and
   *   clears instead of firing a false CRITICAL. Both windows are derived from
   *   cluster-node-timeout (see raftLeaderlessWindows) so the recovery window
   *   always exceeds one flap period regardless of how the cluster is tuned.
   * - **Election churn (WARNING):** the term advancing repeatedly in a short
   *   window. The pre-vote protocol means the term only rises on a *completed*
   *   election, so rapid term growth = genuine flapping leadership (with quorum),
   *   distinct from the term-frozen seeking of an outage.
   */
  /**
   * Leaderless watch windows, scaled to the cluster's `cluster-node-timeout`
   * (fetched once per connection, cached). A quorum-lost node re-seeks within
   * ~1 election timeout — randomised up to ~2x node-timeout — so the recovery
   * window is 3x node-timeout (comfortably above the max inter-seek gap) and the
   * fire window is one more timeout beyond that, guaranteeing a one-off blip
   * recovers before it could fire while an oscillating outage never settles.
   */
  private async raftLeaderlessWindows(
    ctx: ConnectionContext,
  ): Promise<{ recoveredMs: number; fireMs: number }> {
    let nodeTimeout = this.raftNodeTimeoutMs.get(ctx.connectionId);
    // nodeTimeout is only ever cached once a REAL positive value is read. While
    // it's unknown we retry the lookup, but only every RECHECK_POLLS polls so an
    // unreadable CONFIG isn't hammered — falling back to the default window in the
    // meantime and picking up the real value as soon as CONFIG becomes readable.
    if (nodeTimeout === undefined) {
      const countdown = this.raftNodeTimeoutRecheck.get(ctx.connectionId) ?? 0;
      if (countdown > 0) {
        this.raftNodeTimeoutRecheck.set(ctx.connectionId, countdown - 1);
      } else {
        let fetched: number | undefined;
        try {
          const raw = await ctx.client.getConfigValue('cluster-node-timeout');
          const n = raw != null ? parseInt(raw, 10) : NaN;
          if (Number.isFinite(n) && n > 0) fetched = n;
        } catch {
          // fetched stays undefined
        }
        if (fetched !== undefined) {
          nodeTimeout = fetched;
          this.raftNodeTimeoutMs.set(ctx.connectionId, nodeTimeout);
          this.raftNodeTimeoutRecheck.delete(ctx.connectionId);
        } else {
          // Back off before the next attempt; keep using the default until then.
          this.raftNodeTimeoutRecheck.set(
            ctx.connectionId,
            AnomalyService.RAFT_NODE_TIMEOUT_RECHECK_POLLS,
          );
        }
      }
    }
    const effective = Math.min(
      AnomalyService.RAFT_MAX_NODE_TIMEOUT_MS,
      nodeTimeout ?? AnomalyService.RAFT_DEFAULT_NODE_TIMEOUT_MS,
    );
    const recoveredMs = Math.max(AnomalyService.RAFT_RECOVERED_FLOOR_MS, 3 * effective);
    const fireMs = recoveredMs + Math.max(AnomalyService.RAFT_FIRE_MARGIN_MS, effective);
    return { recoveredMs, fireMs };
  }

  /**
   * The connection's currently-active CRITICAL raft_health incidents, from the
   * SAME authoritative (storage-backed) feed the panel/banner read. Using this
   * rather than the in-memory ring makes "is the outage still pinned?" agree with
   * what the UI shows: an event evicted from the ring but still unresolved in
   * storage counts as live (no duplicate emit), and one resolved/removed from the
   * ring counts as gone (re-emit to keep the pin).
   */
  private async getActiveRaftOutages(connectionId: string): Promise<AnomalyEvent[]> {
    try {
      return await this.readRecentAnomalies(
        undefined,
        undefined,
        AnomalySeverity.CRITICAL,
        MetricType.RAFT_HEALTH,
        100,
        connectionId,
        true,
        {},
      );
    } catch {
      // Storage unavailable — fall back to the in-memory cache. This must NOT
      // pretend an outage is pinned when nothing is: with storage down and an
      // empty cache we return [], so a first quorum loss still emits a CRITICAL
      // (which the cache holds and the webhook delivers); an already-emitted one
      // is still in the cache, so we don't duplicate it.
      return this.recentAnomalies.filter(
        (e) =>
          !e.resolved &&
          e.severity === AnomalySeverity.CRITICAL &&
          e.metricType === MetricType.RAFT_HEALTH &&
          e.connectionId === connectionId,
      );
    }
  }

  /**
   * Resolve every active CRITICAL raft_health incident for the connection,
   * except a grouped leader that a live member still holds open.
   * Returns true only when all were resolved (or there were none), so callers can
   * retry on the next poll.
   */
  private async resolveRaftOutages(connectionId: string, cascade = true): Promise<boolean> {
    if (this.raftOutagePending(connectionId)) return false;
    const active = await this.getActiveRaftOutages(connectionId);
    const ordered = [...active.filter((ev) => ev.fleetEpisodeId), ...active.filter((ev) => !ev.fleetEpisodeId)];
    let allResolved = true;
    const leaders = new Set<string>();
    for (const ev of ordered) {
      const outcome = ev.fleetEpisodeId ? await this.resolveRaftRow(ev.id) : await this.closeRaftLeader(ev.id);
      if (outcome === 'resolved' && ev.fleetEpisodeId) leaders.add(ev.fleetEpisodeId);
      if (outcome === 'retry') this.noteRaftClose(ev.id, connectionId, ev.fleetEpisodeId);
      if (outcome !== 'resolved') allResolved = false;
    }
    if (cascade) {
      for (const leaderId of leaders) await this.recheckRaftLeader(leaderId, connectionId);
    }
    return allResolved;
  }

  private async recheckRaftLeader(leaderId: string, memberConnectionId: string): Promise<void> {
    if (await this.resolveRaftLeader(leaderId, memberConnectionId)) this.raftLeaderChecks.delete(leaderId);
    else this.raftLeaderChecks.set(leaderId, memberConnectionId);
  }

  private async resolveRaftRow(id: string): Promise<'resolved' | 'retry' | 'gone'> {
    try {
      return await this.resolveAnomalyOutcome(id);
    } catch {
      return 'retry';
    }
  }

  private async closeRaftLeader(
    leaderId: string,
    write: () => Promise<'resolved' | 'retry' | 'gone'> = () => this.resolveAnomalyOutcome(leaderId),
  ): Promise<'resolved' | 'held' | 'retry' | 'gone'> {
    this.fleetSpikes.pauseHoldLedBy(leaderId);
    const closing = this.raftClosing.get(leaderId) ?? { depth: 0, late: [] };
    closing.depth += 1;
    this.raftClosing.set(leaderId, closing);
    let outcome: 'resolved' | 'held' | 'retry' | 'gone';
    try {
      const live = await this.liveMemberOf(leaderId);
      outcome = live === undefined ? 'retry' : live ? 'held' : await write();
    } catch {
      outcome = 'retry';
    }
    closing.depth -= 1;
    if (closing.depth === 0) this.raftClosing.delete(leaderId);
    if (outcome === 'resolved') await this.raiseLateMembers(closing.late.splice(0));
    else if (closing.depth === 0) closing.late.length = 0;
    if (outcome === 'resolved') this.fleetSpikes.endOutageLedBy(leaderId);
    this.fleetSpikes.resumeHoldLedBy(leaderId);
    return outcome;
  }

  private async raiseLateMembers(late: RaftLateMember[]): Promise<void> {
    for (const { event, ctx, rows } of late) {
      if (!this.connectionRegistry.isListed(ctx.connectionId)) continue;
      for (const id of rows) await this.resolveAnomalyOutcome(id).catch(() => undefined);
      if (!this.connectionRegistry.isListed(ctx.connectionId)) continue;
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
      await this.addSpikeAnomaly(event, ctx);
    }
  }

  private raiseAfterLeaderClose(leaderId: string, event: AnomalyEvent, ctx: ConnectionContext, rows: string[]): void {
    const late = this.raftClosing.get(leaderId)?.late;
    if (!late || late.some((member) => member.ctx.connectionId === ctx.connectionId)) return;
    late.push({ event, ctx, rows });
  }

  private forgetLateRaftMember(connectionId: string): void {
    for (const { late } of this.raftClosing.values()) {
      const kept = late.filter(({ ctx }) => ctx.connectionId !== connectionId);
      late.splice(0, late.length, ...kept);
    }
  }

  private noteRaftClose(id: string, connectionId: string, leaderId?: string): void {
    for (const noted of this.raftCloses.keys()) {
      if (!this.persistenceOutbox.has(noted)) this.raftCloses.delete(noted);
    }
    if (this.persistenceOutbox.has(id)) this.raftCloses.set(id, { connectionId, leaderId });
  }

  private async closeLanded(id: string): Promise<void> {
    this.endHoldOfClosed(id);
    this.noteForkResolved(id);
    const close = this.raftCloses.get(id);
    this.raftCloses.delete(id);
    if (close?.leaderId) await this.recheckRaftLeader(close.leaderId, close.connectionId);
  }

  private async resolveRaftLeader(leaderId: string, memberConnectionId: string): Promise<boolean> {
    const leader = await this.openRaftLeader(leaderId);
    if (leader === undefined) return false;
    if (leader === null) {
      this.fleetSpikes.endOutageLedBy(leaderId);
      return true;
    }
    const connectionId = leader.connectionId;
    if (!connectionId || connectionId === memberConnectionId) return true;
    const recoveryUnseen = this.raftLeaderlessSince.has(connectionId) || !this.raftObserved.has(connectionId);
    if (this.isLiveRaftNode(connectionId) && recoveryUnseen) return true;
    if (await this.resolveRaftOutages(connectionId, false)) return true;
    return (await this.liveMemberOf(leaderId)) === true;
  }

  private async retryRaftLeaderChecks(): Promise<void> {
    for (const [leaderId, memberConnectionId] of [...this.raftLeaderChecks]) {
      await this.recheckRaftLeader(leaderId, memberConnectionId);
    }
  }

  private raftOutagePending(connectionId: string): boolean {
    return this.fleetSpikes.hasPending(connectionId, MetricType.RAFT_HEALTH, AnomalyType.DROP);
  }

  private async orphanedRaftMembers(events: AnomalyEvent[]): Promise<AnomalyEvent[]> {
    const orphans: AnomalyEvent[] = [];
    for (const event of events) {
      if (event.fleetEpisodeId && !(await this.raftLeaderOpen(event.fleetEpisodeId))) orphans.push(event);
    }
    return orphans;
  }

  private async raftLeaderOpen(leaderId: string): Promise<boolean> {
    return (await this.openRaftLeader(leaderId)) !== null;
  }

  private async openRaftLeader(leaderId: string): Promise<AnomalyEvent | null | undefined> {
    try {
      const leader = await this.readRecentAnomalies(
        undefined,
        undefined,
        undefined,
        MetricType.RAFT_HEALTH,
        1,
        undefined,
        true,
        { excludeFleetMembers: true, fleetEpisodeId: leaderId },
      );
      return leader.find((e) => e.id === leaderId) ?? null;
    } catch {
      return undefined;
    }
  }

  private async heldByLiveMember(leaderId: string): Promise<boolean> {
    return (await this.liveMemberOf(leaderId)) !== false;
  }

  private async liveMemberOf(leaderId: string): Promise<boolean | undefined> {
    const holds = (e: { fleetEpisodeId?: string; connectionId?: string }) =>
      e.fleetEpisodeId === leaderId && e.connectionId !== undefined && this.isLiveRaftNode(e.connectionId);
    const read = new Set<string>();
    const readMembers = new Set<string>();
    let after: AnomalyEventCursor | undefined;
    try {
      for (;;) {
        const page = await this.storage.getAnomalyEvents({
          metricType: MetricType.RAFT_HEALTH,
          resolved: false,
          fleetEpisodeId: leaderId,
          order: 'asc',
          limit: FLEET_MEMBER_PAGE_SIZE,
          after,
        });
        if (page.some(holds)) return true;
        for (const row of page) {
          read.add(row.id);
          if (row.fleetEpisodeId === leaderId && row.connectionId) readMembers.add(row.connectionId);
        }
        if (page.length < FLEET_MEMBER_PAGE_SIZE) break;
        after = page[page.length - 1];
      }
    } catch {
      return undefined;
    }
    return (
      [...readMembers].some((connectionId) => this.isLiveRaftNode(connectionId)) ||
      [...this.recentAnomalies, ...this.persistenceOutbox.unsavedAnomalies()].some(
        (e) => !e.resolved && !read.has(e.id) && holds(e),
      )
    );
  }

  private isLiveRaftNode(connectionId: string): boolean {
    return (
      this.isLiveConnection(connectionId) &&
      (!this.raftMode.has(connectionId) || this.raftMode.get(connectionId) === true)
    );
  }

  private isLiveConnection(connectionId: string): boolean {
    if (!this.connectionRegistry.isListed(connectionId)) return false;
    const since = Date.now() - 3 * this.getIntervalMs();
    const polledAt = this.lastPolledAt.get(connectionId);
    return (polledAt ?? this.pollingStartedAt ?? Date.now()) >= since;
  }

  private async settleRaftFlappingEvents(connectionId: string): Promise<void> {
    const ids = this.raftFlappingEventIds.get(connectionId);
    if (ids) {
      const pending: string[] = [];
      for (const id of ids) {
        if (await this.heldByLiveMember(id)) {
          pending.push(id);
          continue;
        }
        if ((await this.resolveAnomalyOutcome(id)) === 'retry') pending.push(id);
        else this.fleetSpikes.endHoldLedBy(id);
      }
      if (pending.length > 0) this.raftFlappingEventIds.set(connectionId, pending);
      else this.raftFlappingEventIds.delete(connectionId);
    }
    if (!this.raftFlappingEventIds.has(connectionId)) this.raftLastElectionAt.delete(connectionId);
  }

  private async detectRaftHealth(
    clusterInfo: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    const state = parseRaftState(clusterInfo);
    if (!state) {
      // Gossip mode — clear any stale Raft state so a later switch re-arms cleanly.
      this.raftPrevTerm.delete(ctx.connectionId);
      this.raftTermChanges.delete(ctx.connectionId);
      this.raftLeaderlessSince.delete(ctx.connectionId);
      this.raftWatchCommit.delete(ctx.connectionId);
      this.raftLastSeeking.delete(ctx.connectionId);
      await this.settleRaftFlappingEvents(ctx.connectionId);
      // If an outage was open, resolve its incident(s) before the protocol switch
      // so nothing stays stuck active; keep the flag to retry on a resolve failure.
      if (this.raftLeaderlessActive.get(ctx.connectionId)) {
        if (await this.resolveRaftOutages(ctx.connectionId)) {
          this.raftLeaderlessActive.set(ctx.connectionId, false);
        }
      }
      return;
    }

    // --- Election churn ---
    // Record any new election (aging out old ones), persist BEFORE emitting, and
    // re-check the threshold every poll — not only on a term transition. That way
    // an addAnomaly failure doesn't drop the election (it stays in the window) and
    // the WARNING is retried on the next poll even after leadership stabilises.
    const prevTerm = this.raftPrevTerm.get(ctx.connectionId);
    this.raftPrevTerm.set(ctx.connectionId, state.currentTerm);
    const churnCutoff = timestamp - AnomalyService.RAFT_CHURN_WINDOW_MS;
    const isNewElection = prevTerm !== undefined && state.currentTerm > prevTerm;
    if (isNewElection && this.raftFlappingEventIds.has(ctx.connectionId)) {
      this.raftLastElectionAt.set(ctx.connectionId, timestamp);
    }
    const recent = [
      ...(this.raftTermChanges.get(ctx.connectionId) ?? []),
      ...(isNewElection ? [timestamp] : []),
    ].filter((t) => t >= churnCutoff);
    this.raftTermChanges.set(ctx.connectionId, recent);
    if (recent.length >= AnomalyService.RAFT_CHURN_MIN_ELECTIONS) {
      const event: AnomalyEvent = {
        id: randomUUID(),
        timestamp,
        metricType: MetricType.RAFT_HEALTH,
        anomalyType: AnomalyType.SPIKE,
        severity: AnomalySeverity.WARNING,
        value: state.currentTerm,
        baseline: 0,
        zScore: 0,
        stdDev: 0,
        threshold: AnomalyService.RAFT_CHURN_MIN_ELECTIONS,
        message:
          `WARNING: Raft leadership is flapping — ${recent.length} elections in ` +
          `${Math.round(AnomalyService.RAFT_CHURN_WINDOW_MS / 1000)}s (now term ${state.currentTerm}). ` +
          `Investigate an unstable/overloaded primary or a split network in the Valkey Cluster V2 (Raft) group.`,
        resolved: false,
        connectionId: ctx.connectionId,
      };
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
      await this.addSpikeAnomaly(event, ctx);
      this.raftTermChanges.set(ctx.connectionId, []); // dedupe: clear only after a successful emit
      this.raftFlappingEventIds.set(ctx.connectionId, [
        ...(this.raftFlappingEventIds.get(ctx.connectionId) ?? []),
        event.id,
      ]);
      this.raftLastElectionAt.set(ctx.connectionId, timestamp);
    } else if (
      timestamp - (this.raftLastElectionAt.get(ctx.connectionId) ?? timestamp) >=
      AnomalyService.RAFT_CHURN_WINDOW_MS
    ) {
      await this.settleRaftFlappingEvents(ctx.connectionId);
    }

    // --- Leaderless / quorum loss ---
    // A leader only holds office with a majority, so `role:leader` is proof of
    // quorum. Otherwise we run a "leaderless watch": it opens the moment the node
    // starts seeking (candidate/pre-candidate) and stays open while it keeps
    // seeking OR sits as a follower that makes no commit progress (during an
    // outage the role oscillates follower↔pre-candidate with the commit index
    // frozen). `raftLastSeeking` tracks the last poll the node was actually
    // seeking. The watch closes — quorum is fine — when the node becomes a
    // leader, the commit index advances past where the watch started (a leader
    // emerged and committed), OR the node has stopped seeking for
    // RAFT_RECOVERED_MS (it settled back under a live leader). That last clause is
    // what distinguishes a real outage (keeps re-seeking every ~node-timeout,
    // never settles) from a one-off blip on an idle cluster (seeks once, then
    // stays a quiet follower with an unchanged commit index).
    const { recoveredMs, fireMs } = await this.raftLeaderlessWindows(ctx);
    const seeking = isRaftSeeking(state);
    if (seeking) this.raftLastSeeking.set(ctx.connectionId, timestamp);
    const watching = this.raftLeaderlessSince.has(ctx.connectionId);
    const watchCommit = this.raftWatchCommit.get(ctx.connectionId);
    const madeProgress = watching && watchCommit !== undefined && state.commitIndex > watchCommit;
    const lastSeeking = this.raftLastSeeking.get(ctx.connectionId);
    const settled =
      watching && !seeking && lastSeeking !== undefined && timestamp - lastSeeking >= recoveredMs;

    // An active outage this poll = the node is seeking (or watching an already-open
    // outage) with no recovery signal. Anything else is treated as healthy.
    const recovered = state.role === 'leader' || madeProgress || settled;
    if (!recovered && (seeking || watching)) {
      // Seeking a leader, or already watching an unresolved outage.
      if (!watching) {
        this.raftLeaderlessSince.set(ctx.connectionId, timestamp);
        this.raftWatchCommit.set(ctx.connectionId, state.commitIndex);
      }
      const since = this.raftLeaderlessSince.get(ctx.connectionId)!;
      // Keep exactly one active CRITICAL incident present for the whole outage:
      // (re-)emit only when the authoritative feed currently has none for this
      // connection. That feed (storage-backed, same as the UI) treats an evicted-
      // but-unresolved event as still live (so we don't duplicate) and a
      // dismissed/removed one as gone (so we re-emit and the pin comes back).
      //
      // The FIRST fire is gated on the node actively seeking: the fire clock runs
      // from watch-open (`since`) but recovery (`settled`) runs from the last seek,
      // so a node that sought for a while then quietly recovered into an idle
      // follower must not trip a CRITICAL in the gap before `settled` closes the
      // watch. Once the outage is confirmed (raftLeaderlessActive set), we keep the
      // pin alive on EVERY poll regardless of the follower↔pre-candidate flap — so
      // a dismiss landing on a follower beat is re-pinned immediately, not left
      // green until the next seek.
      const outageConfirmed = this.raftLeaderlessActive.get(ctx.connectionId) === true;
      if (timestamp - since >= fireMs && (seeking || outageConfirmed)) {
        const active = await this.getActiveRaftOutages(ctx.connectionId);
        const orphans = await this.orphanedRaftMembers(active);
        const closing = active.filter(
          (ev) => ev.fleetEpisodeId && !orphans.includes(ev) && this.raftClosing.has(ev.fleetEpisodeId),
        );
        // Mark the outage active regardless (so recovery knows to resolve later),
        // then emit only when nothing is currently pinned.
        this.raftLeaderlessActive.set(ctx.connectionId, true);
        if (active.length === orphans.length + closing.length && !this.raftOutagePending(ctx.connectionId)) {
          for (const orphan of orphans) {
            if (orphan.fleetEpisodeId) this.fleetSpikes.endOutageLedBy(orphan.fleetEpisodeId);
            await this.resolveAnomalyOutcome(orphan.id).catch(() => undefined);
          }
          const heldMs = timestamp - since;
          const event: AnomalyEvent = {
            id: randomUUID(),
            timestamp,
            metricType: MetricType.RAFT_HEALTH,
            anomalyType: AnomalyType.DROP,
            severity: AnomalySeverity.CRITICAL,
            value: 0,
            baseline: 1,
            zScore: 0,
            stdDev: 0,
            threshold: 0,
            message:
              `CRITICAL: Valkey Cluster V2 (Raft) has no reachable leader — this node has been ` +
              `unable to elect one for ${Math.round(heldMs / 1000)}s ` +
              `(role=${state.role}, term=${state.currentTerm}, commit index frozen at ${state.commitIndex}). ` +
              `A majority of Raft voters is unreachable — the commit log is frozen and writes are refused ` +
              `(CLUSTERDOWN). Note cluster_state may still read "ok" on this node. ` +
              `Restore quorum by recovering the failed node(s).`,
            resolved: false,
            connectionId: ctx.connectionId,
          };
          const closingLeader = closing[0]?.fleetEpisodeId;
          if (closingLeader) {
            this.raiseAfterLeaderClose(closingLeader, event, ctx, closing.map((ev) => ev.id));
          } else {
            this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
            await this.addSpikeAnomaly(event, ctx);
          }
        }
      }
    } else {
      // Healthy this poll (a leader, committed progress, a node that settled after
      // it stopped seeking, or a plain follower with a live leader). Close the watch
      // and, if an outage was flagged, resolve its incident(s). Gated on
      // raftLeaderlessActive so a healthy connection that never had an outage doesn't
      // hit storage every poll; the flag clears only once the resolve durably
      // succeeds, so it's retried on every healthy poll — including a follower
      // recovery, whose watch state is already gone — until a storage blip clears.
      this.raftLeaderlessSince.delete(ctx.connectionId);
      this.raftWatchCommit.delete(ctx.connectionId);
      this.raftLastSeeking.delete(ctx.connectionId);
      if (this.raftLeaderlessActive.get(ctx.connectionId)) {
        if (await this.resolveRaftOutages(ctx.connectionId)) {
          this.raftLeaderlessActive.set(ctx.connectionId, false);
        }
      }
    }
    this.raftObserved.add(ctx.connectionId);
  }

  /**
   * Detect a stalled or failed persistence fork child (BGSAVE / AOF rewrite).
   *
   * This is state-based rather than statistical: a stuck fork shows the in-progress
   * flag set with its elapsed time climbing while save-key progress stays frozen
   * (see valkey-io/valkey#2322). Signals come from the INFO persistence section.
   */
  private async detectPersistenceStall(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    const state = this.lastPersistenceState.get(ctx.connectionId) ?? {};

    await this.evaluatePersistenceChild(
      'rdb',
      {
        inProgress: info['rdb_bgsave_in_progress'] === '1',
        elapsedSec: this.parseNumber(info['rdb_current_bgsave_time_sec']),
        // These two counters are intentionally NOT rdb_-prefixed in INFO persistence.
        processed: this.parseNumber(info['current_save_keys_processed']),
        total: this.parseNumber(info['current_save_keys_total']),
        lastStatus: info['rdb_last_bgsave_status'],
      },
      state,
      ctx,
      timestamp,
    );

    await this.evaluatePersistenceChild(
      'aof',
      {
        inProgress: info['aof_rewrite_in_progress'] === '1',
        elapsedSec: this.parseNumber(info['aof_current_rewrite_time_sec']),
        // AOF rewrite exposes no per-key progress counter, so frozen-progress
        // stall detection does not apply; it relies on the elapsed-time ceiling.
        processed: null,
        total: null,
        lastStatus: info['aof_last_bgrewrite_status'],
      },
      state,
      ctx,
      timestamp,
    );

    this.lastPersistenceState.set(ctx.connectionId, state);
  }

  private async evaluatePersistenceChild(
    kind: 'rdb' | 'aof',
    signals: {
      inProgress: boolean;
      elapsedSec: number | null;
      processed: number | null;
      total: number | null;
      lastStatus: string | undefined;
    },
    state: ConnectionPersistenceState,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    // Completed-status error (e.g. failed BGSAVE — the case #2322 users disable
    // stop-writes-on-bgsave-error around). Level-triggered, not edge-triggered:
    // fire whenever the status is err rather than only on an ok->err transition,
    // so a pre-existing error at monitor/connection start (no prior ok baseline)
    // is caught on the first poll. A latch keeps a persisting err from re-firing
    // every poll; a later non-err (ok) sample re-arms it for the next failure.
    const status = signals.lastStatus;
    if (status !== undefined && status !== '') {
      const errorReported = kind === 'rdb' ? state.rdbErrorReported : state.aofErrorReported;
      if (status === 'err') {
        if (!errorReported) {
          await this.addLatchedAnomaly(
            this.buildPersistenceEvent(kind, 'error', 0, signals, timestamp, ctx),
            ctx,
            `${ctx.connectionId}:${kind}:error`,
            () => {
              if (kind === 'rdb') state.rdbErrorReported = false;
              else state.aofErrorReported = false;
            },
          );
          if (kind === 'rdb') state.rdbErrorReported = true;
          else state.aofErrorReported = true;
        }
      } else if (errorReported) {
        if (kind === 'rdb') state.rdbErrorReported = false;
        else state.aofErrorReported = false;
      }
    }

    if (!signals.inProgress) {
      // Episode ended (or never started) — clear per-episode tracking.
      if (kind === 'rdb') delete state.rdb;
      else delete state.aof;
      return;
    }

    // INFO reports -1 for elapsed when no child is running; clamp to 0.
    const elapsedSec =
      signals.elapsedSec !== null && signals.elapsedSec >= 0 ? signals.elapsedSec : 0;

    let track = kind === 'rdb' ? state.rdb : state.aof;
    if (!track) {
      // First observation of this episode — establish a baseline to measure progress against.
      track = {
        startedAt: timestamp,
        lastProcessed: signals.processed ?? 0,
        lastAdvanceTs: timestamp,
        lastElapsedSec: elapsedSec,
        warnedLong: false,
        reportedStall: false,
      };
      if (kind === 'rdb') state.rdb = track;
      else state.aof = track;
      return;
    }

    // A running child's elapsed time and processed-key count are both
    // monotonic within a single episode and reset when a new fork starts.
    // Episode boundaries are otherwise inferred only from observing an idle
    // (in_progress = 0) sample, which is missed when a new child begins
    // between polls (tight save cadence, slow interval, or a failed poll).
    // Without this guard the prior track would be reused — misreporting the
    // fresh child as a stalled episode (stale lastAdvanceTs) or suppressing
    // its alerts (carried-over reportedStall/warnedLong). Detect the restart
    // via a regression in either signal and re-baseline, mirroring the
    // first-observation branch above.
    const elapsedRegressed = elapsedSec < track.lastElapsedSec;
    const processedRegressed =
      signals.processed !== null && signals.processed < track.lastProcessed;
    if (elapsedRegressed || processedRegressed) {
      track.startedAt = timestamp;
      track.lastProcessed = signals.processed ?? 0;
      track.lastAdvanceTs = timestamp;
      track.lastElapsedSec = elapsedSec;
      track.warnedLong = false;
      track.reportedStall = false;
      return;
    }
    track.lastElapsedSec = elapsedSec;

    // Advance tracking (RDB only exposes processed-keys progress).
    if (signals.processed !== null && signals.processed > track.lastProcessed) {
      track.lastProcessed = signals.processed;
      track.lastAdvanceTs = timestamp;
    }

    const stalledForMs = timestamp - track.lastAdvanceTs;
    // Frozen key progress only means "stuck" while there are still keys left to write.
    // Once all keys are serialized (processed === total) the child stays in_progress
    // through the RDB flush/fsync/rename tail, during which processed is frozen at N/N —
    // on a large save over a slow disk that tail can exceed persistenceStallSec and would
    // otherwise trip a false "appears stuck (processed N/N keys)". A genuine hang in that
    // tail is still caught by the elapsed-time ceiling (tooLong).
    //
    // We can only assert "keys remain" when the total is known. If current_save_keys_total
    // is absent (processed reported without a total) we can't tell the completion tail from a
    // real stall, so we skip frozen-progress detection entirely and rely on the elapsed-time
    // thresholds — consistent with not raising a CRITICAL we can't substantiate.
    const progressIncomplete = signals.total !== null && signals.processed! < signals.total;
    const frozenStall =
      signals.processed !== null &&
      progressIncomplete &&
      stalledForMs >= this.persistenceStallSec * 1000;
    const tooLong = elapsedSec >= this.persistenceCritSec;

    if (!track.reportedStall && (frozenStall || tooLong)) {
      track.reportedStall = true;
      // Frozen key progress and the elapsed-time ceiling are distinct failures
      // with different thresholds and messages. Prefer the frozen-progress
      // reason when both trip (a stuck child is the more actionable signal).
      const reason = frozenStall ? 'stall' : 'exceeded';
      await this.addLatchedAnomaly(
        this.buildPersistenceEvent(kind, reason, elapsedSec, signals, timestamp, ctx),
        ctx,
        `${ctx.connectionId}:${kind}:stall`,
        () => {
          track.reportedStall = false;
        },
      );
      return;
    }

    if (!track.reportedStall && !track.warnedLong && elapsedSec >= this.persistenceWarnSec) {
      track.warnedLong = true;
      await this.addLatchedAnomaly(
        this.buildPersistenceEvent(kind, 'long', elapsedSec, signals, timestamp, ctx),
        ctx,
        `${ctx.connectionId}:${kind}:long`,
        () => {
          track.warnedLong = false;
        },
      );
    }
  }

  private buildPersistenceEvent(
    kind: 'rdb' | 'aof',
    reason: 'error' | 'stall' | 'exceeded' | 'long',
    elapsedSec: number,
    signals: { processed: number | null; total: number | null },
    timestamp: number,
    ctx: ConnectionContext,
  ): AnomalyEvent {
    const label =
      kind === 'rdb'
        ? { name: 'RDB save', op: 'BGSAVE' }
        : { name: 'AOF rewrite', op: 'BGREWRITEAOF' };
    const progress =
      signals.processed !== null && signals.total !== null
        ? ` (processed ${signals.processed}/${signals.total} keys)`
        : '';
    let severity: AnomalySeverity;
    let message: string;
    let threshold: number;

    if (reason === 'error') {
      severity = AnomalySeverity.CRITICAL;
      threshold = 0;
      message = `CRITICAL: last ${label.name} (${label.op}) reported an error — persistence may be failing`;
    } else if (reason === 'stall') {
      // Key progress frozen for persistenceStallSec while the child keeps running.
      severity = AnomalySeverity.CRITICAL;
      threshold = this.persistenceStallSec;
      message = `CRITICAL: ${label.name} (${label.op}) appears stuck — running ${elapsedSec}s with no progress${progress}`;
    } else if (reason === 'exceeded') {
      // Elapsed time crossed the persistenceCritSec ceiling; keys may still be
      // advancing, so this is a duration breach, not a frozen-progress stall.
      severity = AnomalySeverity.CRITICAL;
      threshold = this.persistenceCritSec;
      message = `CRITICAL: ${label.name} (${label.op}) exceeded the ${this.persistenceCritSec}s time ceiling — running ${elapsedSec}s${progress}`;
    } else {
      severity = AnomalySeverity.WARNING;
      threshold = this.persistenceWarnSec;
      message = `WARNING: ${label.name} (${label.op}) running long — ${elapsedSec}s elapsed`;
    }

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.PERSISTENCE_CHILD,
      anomalyType: AnomalyType.SPIKE,
      severity,
      value: elapsedSec,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold,
      message,
      resolved: false,
      connectionId: ctx.connectionId,
    };
  }

  /**
   * Detects a primary that owns no slots in the same shard as the primary that owns the shard's
   * slots (valkey-io/valkey#2261), from this connection's `CLUSTER SHARDS` and `CLUSTER NODES`.
   * Emits one WARNING per empty primary once it has lasted EMPTY_SHARD_PRIMARY_MIN_PERSIST_MS, and
   * closes it on the first read without it, so a recurrence alerts again. While its event is open
   * no second one is raised, also across a missed read or a restart; an event resolved by hand is
   * raised again. Without `CLUSTER SHARDS` this poll judges nothing and keeps the state as it was.
   * The findings are kept, with when each was first seen, for primary_demote.
   */
  private async detectEmptyShardPrimaries(
    ctx: ConnectionContext,
    readerId: string,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
    shards: ClusterShard[] | undefined,
  ): Promise<void> {
    if (!shards) return;
    try {
      const findings = detectEmptyShardPrimaries(nodes, shards);

      const active = this.connectionClaims(this.activeTopologyConflicts, scope, () => new Set<string>());
      const activeAtStart = [...active];
      const currentSignatures = new Set(findings.map((f) => emptyShardPrimarySignature(f)));
      const held = this.liveScopeState(
        this.connectionClaims(this.emptyShardPrimaryFindings, scope, () => new Map<string, EmptyShardPrimary>()),
      );
      const firstSeen = this.liveScopeState(
        this.connectionClaims(this.emptyShardPrimaryFirstSeen, scope, () => new Map<string, number>()),
      );
      const eventIds = this.connectionClaims(this.emptyShardPrimaryEventIds, scope, () => new Map<string, string>());
      this.takeOverEmptyShardPrimaryEvents(readerId, ctx.connectionId, this.liveScopeState(eventIds));
      held.clear();
      for (const signature of [...firstSeen.keys()]) {
        if (!currentSignatures.has(signature)) firstSeen.delete(signature);
      }

      for (const finding of findings) {
        const signature = emptyShardPrimarySignature(finding);
        held.set(signature, finding);
        if (!firstSeen.has(signature)) firstSeen.set(signature, timestamp);

        // One open event per node: a tracked event that is still open is kept, also after a
        // missed read or a restart. One resolved by hand, or whose save was dropped, is let go so
        // the node is raised again.
        const trackedId = this.liveScopeState(eventIds).get(signature);
        if (trackedId !== undefined) {
          const owner = this.emptyShardPrimaryEventOwners.get(trackedId) ?? ctx.connectionId;
          if (await this.isTrackedEventOpen(trackedId, owner, MetricType.CLUSTER_TOPOLOGY)) {
            this.liveScopeState(active).add(signature);
            continue;
          }
          const tracked = this.liveScopeState(eventIds);
          if (tracked.get(signature) === trackedId) tracked.delete(signature);
          this.emptyShardPrimaryEventOwners.delete(trackedId);
          this.liveScopeState(active).delete(signature);
        }
        const alerted = this.liveScopeState(active);
        if (alerted.has(signature)) continue;
        // A normal failover recovery can show the old primary empty beside the new one for a
        // poll or two, until it takes the update and becomes a replica.
        const seenAt = this.liveScopeState(firstSeen).get(signature) ?? timestamp;
        if (timestamp - seenAt < AnomalyService.EMPTY_SHARD_PRIMARY_MIN_PERSIST_MS) continue;
        alerted.add(signature);

        const node = canonicalEndpoint(finding.address) || finding.address;
        const owner = canonicalEndpoint(finding.ownerAddress) || finding.ownerAddress;
        const event: AnomalyEvent = {
          id: randomUUID(),
          timestamp,
          metricType: MetricType.CLUSTER_TOPOLOGY,
          anomalyType: AnomalyType.SPIKE,
          severity: AnomalySeverity.WARNING,
          value: 2,
          baseline: 1,
          zScore: 0,
          stdDev: 0,
          threshold: 1,
          message:
            `WARNING: ${node} (${finding.nodeId.substring(0, 8)}) is a primary with no slots in the same shard as ` +
            `${owner} (${finding.ownerId.substring(0, 8)}), which owns the shard's slots ` +
            '(valkey#2261, seen with `cluster-allow-replica-migration no`). ' +
            `It stays that way until it is made a replica: run \`CLUSTER REPLICATE ${finding.ownerId}\` on ${node}.`,
          dedupeKey: `${EMPTY_SHARD_PRIMARY_KEY}${signature}`,
          resolved: false,
          connectionId: ctx.connectionId,
          nodeSubject: { nodeId: finding.nodeId, address: finding.address },
        };

        this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
        this.liveScopeState(eventIds).set(signature, event.id);
        this.emptyShardPrimaryEventOwners.set(event.id, ctx.connectionId);
        await this.addLatchedAnomaly(event, ctx, `${scope}:${signature}`, () => {
          this.liveScopeState(active).delete(signature);
          const tracked = this.liveScopeState(eventIds);
          if (tracked.get(signature) === event.id) tracked.delete(signature);
          this.emptyShardPrimaryEventOwners.delete(event.id);
        });
      }

      // A node that is no longer an empty primary beside its shard's owner, as after
      // primary_demote, closes its event. A storage blip keeps the id to try again on the next
      // poll; a resolved or gone event drops it.
      for (const [signature, id] of [...this.liveScopeState(eventIds)]) {
        if (currentSignatures.has(signature)) continue;
        let outcome: 'resolved' | 'retry' | 'gone' = 'retry';
        try {
          outcome = await this.resolveAnomalyOutcome(id);
        } catch {
          outcome = 'retry';
        }
        if (outcome === 'retry') continue;
        const event = this.eventInMemory(id);
        if (event) this.releaseLatch(event);
        const tracked = this.liveScopeState(eventIds);
        if (tracked.get(signature) === id) tracked.delete(signature);
        this.emptyShardPrimaryEventOwners.delete(id);
      }

      // Keep only signatures still present so one that goes and comes back alerts again.
      const stillActive = this.liveScopeState(active);
      for (const signature of activeAtStart) {
        if (!currentSignatures.has(signature)) stillActive.delete(signature);
      }
    } catch (topologyErr) {
      this.logger.debug(
        `Failed to check cluster topology for ${ctx.connectionName}: ${topologyErr instanceof Error ? topologyErr.message : topologyErr}`,
      );
    }
  }

  /**
   * How long an empty primary beside its shard's owner must persist before it is alerted. A
   * normal failover recovery can show the old primary that way until it takes the update and
   * becomes a replica; valkey#2261 stays that way for good.
   */
  private static readonly EMPTY_SHARD_PRIMARY_MIN_PERSIST_MS = 30_000;

  /**
   * How long an orphaned (replica, primary) pair must persist before it is
   * alerted, to exclude the transient orphaned window of a normal failover. A
   * healthy failover promotes/re-points the replica well within a few cluster
   * node timeouts; a stuck replica (valkey#2090) stays orphaned indefinitely.
   */
  private static readonly STUCK_REPLICA_MIN_PERSIST_MS = 30_000;

  private async detectReshardPressure(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    nodes: ClusterNode[],
    cpuUtilization: number | null,
  ): Promise<void> {
    try {
      const self = nodes.find((n) => n.flags.includes('myself'));
      const clusterKey =
        this.connectionClusterKeys.get(ctx.connectionId) ?? clusterKeyFromNodes(nodes);
      if (self) this.claimAdoptedReshardEvent(ctx.connectionId, self.id);
      const intervalMs = this.getIntervalMs();
      let seed: ReshardShardSnapshot | null = null;
      if (self?.flags.includes('master')) {
        seed = this.reshardShardSnapshot(ctx.connectionId, clusterKey, self, info, cpuUtilization, timestamp);
        this.reshardSnapshot.set(ctx.connectionId, seed);
      } else {
        this.reshardSnapshot.delete(ctx.connectionId);
      }
      const { fresh: nodeSnapshots, unread, missed } = this.reshardNodeSnapshots(
        ctx.connectionId,
        clusterKey,
        timestamp,
        intervalMs,
      );
      const findings: ReshardSkewFinding[] = [];
      const readAt = new Map<string, number>();
      const nodeAddrs = new Map<string, string>();
      const entries = this.freshReshardEntries(clusterKey, timestamp, intervalMs);
      const shards = entries.map(([, shard]) => shard);
      const judged = seed !== null || nodeSnapshots.length > 0;
      const windowOpen = judged && this.isReshardActiveAmong(entries, timestamp, intervalMs);
      if (windowOpen) {
        if (shards.length < RESHARD_MIN_PRIMARIES) {
          if (!this.reshardThinViewLogged.has(ctx.connectionId)) {
            this.reshardThinViewLogged.add(ctx.connectionId);
            this.logger.warn(
              `Reshard skew skipped for ${ctx.connectionName}: only ${shards.length} of the cluster's primaries could be read`,
            );
          }
        } else {
          this.reshardThinViewLogged.delete(ctx.connectionId);
          let view = shards;
          if (seed) {
            const measured = {
              ...seed,
              writeP99Us: await this.latestWriteP99(ctx.connectionId, timestamp),
            };
            this.reshardSnapshot.set(ctx.connectionId, measured);
            view = shards.map((s) => (s.shardId === measured.shardId ? measured : s));
            const finding = evaluateReshardSkew(measured, view);
            if (finding) {
              findings.push(finding);
              readAt.set(reshardSkewSignature(finding), measured.timestamp);
            }
          }
          for (const [nodeAddr, snapshot] of nodeSnapshots) {
            const finding = evaluateReshardSkew(snapshot, view);
            if (!finding) continue;
            findings.push(finding);
            readAt.set(reshardSkewSignature(finding), snapshot.timestamp);
            nodeAddrs.set(finding.shardId, nodeAddr);
          }
        }
      }
      const primaries = nodes.filter((n) => n.flags.includes('master')).length;
      const stallStart = timestamp - RESHARD_MARKER_STALL_MS;
      if (!this.reshardWatchedSince.has(ctx.connectionId)) this.reshardWatchedSince.set(ctx.connectionId, timestamp);
      const unjudgeable =
        shards.length < RESHARD_MIN_PRIMARIES &&
        primaries >= RESHARD_MIN_PRIMARIES &&
        (this.reshardWatchedSince.get(ctx.connectionId)! > stallStart ||
          this.reshardPeerSeenSince(ctx.connectionId, clusterKey, stallStart));
      const reads =
        this.reshardSkewReads.get(ctx.connectionId) ?? new Map<string, { readAt: number; reads: number }>();
      this.reshardSkewReads.set(ctx.connectionId, reads);
      for (const [signature, at] of readAt) {
        const seen = reads.get(signature);
        if (seen?.readAt !== at) reads.set(signature, { readAt: at, reads: (seen?.reads ?? 0) + 1 });
      }
      await this.applyTopologyPersistenceGate({
        ctx,
        timestamp,
        findings,
        signatureOf: (finding) => reshardSkewSignature(finding),
        firstSeenByConn: this.reshardSkewFirstSeen,
        activeByConn: this.activeReshardSkews,
        minPersistMs: (RESHARD_PERSIST_POLLS - 1) * intervalMs,
        isConfirmed: (finding) =>
          (reads.get(reshardSkewSignature(finding))?.reads ?? 0) >= RESHARD_PERSIST_POLLS,
        eventIdsByConn: this.reshardSkewEventIds,
        metricType: MetricType.RESHARD_SHARD_SKEW,
        preserveSignature: (signature) =>
          (unjudgeable && judged) || unread.has(signature) || (missed && !windowOpen),
        contextOf: (finding) => this.nodeContext(ctx, nodeAddrs.get(finding.shardId)),
        buildEvent: (finding) =>
          this.buildReshardSkewEvent(ctx, timestamp, finding, nodeAddrs.get(finding.shardId)),
      });
      const pending = this.reshardSkewFirstSeen.get(ctx.connectionId);
      for (const signature of [...reads.keys()]) {
        if (!pending?.has(signature)) reads.delete(signature);
      }
    } catch (err) {
      this.logger.warn(
        `Reshard pressure check failed for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private async detectHotShards(
    ctx: ConnectionContext,
    timestamp: number,
    nodes: ClusterNode[] | undefined,
  ): Promise<void> {
    if (!this.shardLoad) return;
    const connectionId = ctx.connectionId;
    const selfId = nodes?.find((node) => node.flags.includes('myself'))?.id;
    try {
      const sample = nodes ? this.shardLoad.getLatest(connectionId) : null;
      if (!sample || !this.isNewShardLoad(connectionId, sample, timestamp)) {
        const blocked =
          nodes &&
          (this.rebalanceTopologyBlocker(sample, nodes) ??
            (this.isReshardWindowOpen(connectionId, timestamp) ? 'migration_running' : undefined));
        if (blocked) this.holdRebalance(connectionId, blocked);
        const judgedAt = this.hotShardJudgedAt.get(connectionId);
        if (judgedAt === undefined) this.hotShardJudgedAt.set(connectionId, timestamp);
        else if (timestamp - judgedAt > HOT_SHARD_BLIND_MS && this.tracksHotShards(connectionId)) {
          await this.applyHotShardGate(ctx, timestamp, timestamp, [], new Map(), new Map(), selfId);
          this.rememberHotShards(connectionId, timestamp, [], new Map(), new Map());
        }
        return;
      }
      this.hotShardSampleAt.set(connectionId, sample.timestamp);
      this.hotShardJudgedAt.set(connectionId, timestamp);

      const shardIds = sample.shards.map((shard) => shard.nodeId);
      await this.forgetResolvedHotShards(connectionId, shardIds);
      if (this.shardLoad.getLatest(connectionId) !== sample) return;
      const eventIds = this.hotShardEventIds.get(connectionId);
      const open = new Set(shardIds.filter((nodeId) => eventIds?.has(hotShardSignature(nodeId))));
      const resharding = this.isReshardWindowOpen(connectionId, timestamp);
      const findings = resharding ? null : judgeHotShards(sample, open);
      const topSlots = new Map(
        (findings ?? []).map((finding) => [
          finding.shardId,
          this.hotShardTopSlots(connectionId, finding),
        ]),
      );
      const slots = new Map(
        (findings ?? []).map((finding) => [
          finding.shardId,
          this.shardLoad?.getSlots(connectionId, finding.shardId) ?? [],
        ]),
      );
      const migration =
        findings === null
          ? 'running'
          : await this.slotMigrationBeforeRaise(connectionId, sample.timestamp, findings);
      if (findings === null || migration !== 'none') {
        this.restartHotShardHold(connectionId);
        if (migration === 'running') {
          this.holdRebalance(
            connectionId,
            findings === null && !resharding ? 'settling' : 'migration_running',
          );
        }
        return;
      }
      await this.refreshHotShardKeys(ctx, timestamp, sample.timestamp, findings, topSlots);
      const judged = await this.withoutHotShardsResolvedSince(connectionId, findings, open);
      await this.refreshRebalance(ctx, timestamp, sample, judged, nodes ?? [], slots);
      await this.applyHotShardGate(
        ctx,
        timestamp,
        sample.timestamp,
        judged,
        topSlots,
        slots,
        selfId,
      );
      this.rememberHotShards(connectionId, sample.timestamp, judged, topSlots, slots);
    } catch (err) {
      this.logger.warn(
        `Hot shard check failed for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private tracksHotShards(connectionId: string): boolean {
    return (
      (this.hotShardEventIds.get(connectionId)?.size ?? 0) > 0 ||
      (this.hotShardFirstSeen.get(connectionId)?.size ?? 0) > 0
    );
  }

  private async forgetResolvedHotShards(connectionId: string, shardIds: string[]): Promise<void> {
    const eventIds = this.hotShardEventIds.get(connectionId);
    if (!eventIds) return;
    for (const shardId of shardIds) {
      const signature = hotShardSignature(shardId);
      const eventId = eventIds.get(signature);
      if (eventId === undefined) continue;
      if (await this.isTrackedEventOpen(eventId, connectionId, MetricType.HOT_SHARD)) continue;
      eventIds.delete(signature);
      this.activeHotShards.get(connectionId)?.delete(signature);
      this.hotShardDetails.get(connectionId)?.delete(signature);
      this.hotShardKeys.get(connectionId)?.delete(signature);
      this.hotShardRebalance.get(connectionId)?.delete(signature);
    }
  }

  private async withoutHotShardsResolvedSince(
    connectionId: string,
    findings: HotShardFinding[],
    open: ReadonlySet<string>,
  ): Promise<HotShardFinding[]> {
    await this.forgetResolvedHotShards(connectionId, [...open]);
    const eventIds = this.hotShardEventIds.get(connectionId);
    return findings.filter(
      (finding) =>
        !open.has(finding.shardId) || eventIds?.has(hotShardSignature(finding.shardId)) === true,
    );
  }

  private isReshardWindowOpen(connectionId: string, timestamp: number): boolean {
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    if (clusterKey === undefined) return false;
    const intervalMs = this.getIntervalMs();
    return this.isReshardActiveAmong(
      this.freshReshardEntries(clusterKey, timestamp, intervalMs),
      timestamp,
      intervalMs,
    );
  }

  private async slotMigrationBeforeRaise(
    connectionId: string,
    sampledAt: number,
    findings: HotShardFinding[],
  ): Promise<SlotMigrationState> {
    if (!findings.some((finding) => this.isHotShardAboutToRaise(connectionId, sampledAt, finding))) {
      return 'none';
    }
    return this.readSlotMigrationState(connectionId);
  }

  private async readSlotMigrationState(connectionId: string): Promise<SlotMigrationState> {
    if (!this.clusterMetrics) return 'none';
    return this.slotMigrationStateOf(
      connectionId,
      await this.clusterMetrics.checkSlotMigrations(connectionId),
    );
  }

  private slotMigrationStateOf(
    connectionId: string,
    check: { migrations: Array<{ jobName?: string }>; complete: boolean },
  ): SlotMigrationState {
    const watch = this.slotMigrationWatch.get(connectionId);
    const running = check.migrations.filter(
      (migration) =>
        migration.jobName === undefined || !isStuckFailingImport(watch, migration.jobName),
    );
    if (running.length > 0) return 'running';
    return check.complete ? 'none' : 'unknown';
  }

  private isHotShardAboutToRaise(
    connectionId: string,
    sampledAt: number,
    finding: HotShardFinding,
  ): boolean {
    const signature = hotShardSignature(finding.shardId);
    const seenAt = this.hotShardFirstSeen.get(connectionId)?.get(signature);
    return (
      seenAt !== undefined &&
      !this.hotShardEventIds.get(connectionId)?.has(signature) &&
      sampledAt - seenAt >= HOT_SHARD_HOLD_MS
    );
  }

  private async refreshHotShardKeys(
    ctx: ConnectionContext,
    timestamp: number,
    sampledAt: number,
    findings: HotShardFinding[],
    topSlots: ReadonlyMap<string, HotShardSlot[]>,
  ): Promise<void> {
    const connectionId = ctx.connectionId;
    const eventIds = this.hotShardEventIds.get(connectionId);
    const known = this.hotShardKeys.get(connectionId);
    const kept = new Map<string, HotShardKeyEntry>();
    const due: Array<{ signature: string; shardId: string; last?: HotShardKeyEntry }> = [];
    for (const finding of findings) {
      const signature = hotShardSignature(finding.shardId);
      const wanted =
        eventIds?.has(signature) || this.isHotShardAboutToRaise(connectionId, sampledAt, finding);
      if (!wanted) continue;
      const last = known?.get(signature);
      if (last && timestamp - last.checkedAt < HOT_KEY_REFRESH_MS) kept.set(signature, last);
      else due.push({ signature, shardId: finding.shardId, last });
    }
    const reads = await Promise.all(
      due.map(({ shardId }) =>
        this.readHotShardKeys(connectionId, shardId, topSlots.get(shardId) ?? []),
      ),
    );
    for (const [index, { signature, last }] of due.entries()) {
      const { keys, hashTags } = reads[index];
      this.logHotKeySource(ctx, keys);
      kept.set(signature, {
        detail: hotKeysAfterRead(last?.detail, keys, timestamp),
        hashTags: hashTagsAfterRead(last?.hashTags, hashTags, timestamp),
        checkedAt: timestamp,
      });
    }
    if (kept.size > 0) this.hotShardKeys.set(connectionId, kept);
    else this.hotShardKeys.delete(connectionId);
  }

  setRebalancePolicyResolver(resolve: (seedId: string) => Promise<RebalancePolicy>): void {
    this.rebalancePolicyResolver = resolve;
  }

  setClusterNodesObserver(
    observe: ((connectionId: string, nodes: readonly ClusterNode[], at: number) => void) | null,
  ): void {
    this.clusterNodesObserver = observe;
  }

  private async rebalancePolicyFor(connectionId: string): Promise<RebalancePolicy> {
    if (!this.rebalancePolicyResolver) return DEFAULT_REBALANCE_POLICY;
    return this.rebalancePolicyResolver(this.seedIdOf(connectionId) ?? connectionId);
  }

  private warnRebalancePolicy(connectionId: string, message: string): void {
    if (this.rebalancePolicyWarned.get(connectionId) === message) return;
    this.rebalancePolicyWarned.set(connectionId, message);
    this.logger.warn(message);
  }

  private holdRebalance(connectionId: string, reason: RebalanceNoPlanReason): void {
    this.hotShardRebalance.delete(connectionId);
    const details = this.hotShardDetails.get(connectionId);
    if (!details) return;
    for (const [signature, detail] of details) {
      details.set(signature, { ...detail, rebalance: noRebalancePlan(reason) });
    }
  }

  private holdRebalanceOnTopology(
    connectionId: string,
    timestamp: number,
    sample: ShardLoadSample,
    findings: HotShardFinding[],
    nodes: ClusterNode[],
  ): void {
    const blocker = this.rebalanceTopologyBlocker(sample, nodes);
    if (blocker) this.holdTrackedRebalance(connectionId, timestamp, findings, blocker);
  }

  private holdTrackedRebalance(
    connectionId: string,
    timestamp: number,
    findings: HotShardFinding[],
    blocker: RebalanceNoPlanReason,
  ): void {
    const eventIds = this.hotShardEventIds.get(connectionId);
    const held = new Map(
      findings
        .map((finding) => hotShardSignature(finding.shardId))
        .filter(
          (signature) =>
            eventIds?.has(signature) || this.hotShardRebalance.get(connectionId)?.has(signature),
        )
        .map((signature) => [
          signature,
          { verdict: noRebalancePlan(blocker), computedAt: timestamp, ownership: '' },
        ]),
    );
    if (held.size > 0) this.hotShardRebalance.set(connectionId, held);
    else this.hotShardRebalance.delete(connectionId);
  }

  private async refreshRebalance(
    ctx: ConnectionContext,
    timestamp: number,
    sample: ShardLoadSample,
    findings: HotShardFinding[],
    nodes: ClusterNode[],
    slots: ReadonlyMap<string, SlotLoadRate[]>,
  ): Promise<void> {
    const connectionId = ctx.connectionId;
    let stored: RebalancePolicy;
    try {
      stored = await this.rebalancePolicyFor(connectionId);
      this.rebalancePolicyWarned.delete(connectionId);
    } catch (err) {
      const unreadable = err instanceof PlacementPolicyUnreadableError;
      this.warnRebalancePolicy(
        connectionId,
        unreadable
          ? `No slot moves are planned for ${connectionId}: ${errorText(err)}`
          : `Could not read the placement policy of ${connectionId}, so the last rebalance verdicts stand: ${errorText(err)}`,
      );
      if (unreadable)
        this.holdTrackedRebalance(connectionId, timestamp, findings, 'policy_unreadable');
      else this.holdRebalanceOnTopology(connectionId, timestamp, sample, findings, nodes);
      return;
    }
    const eventIds = this.hotShardEventIds.get(connectionId);
    const known = this.hotShardRebalance.get(connectionId);
    // Which shards are tracked has to be known before the module reads. Those
    // reads change the ownership a kept plan is compared against, and a
    // balanced sample has no plan to compare, so the reads are skipped then.
    // A primary that does not answer holds the check for the command timeout.
    let migrationsChecked = false;
    const tracked: Array<{ signature: string; shardId: string }> = [];
    for (const finding of findings) {
      const signature = hotShardSignature(finding.shardId);
      const raising = this.isHotShardAboutToRaise(connectionId, sample.timestamp, finding);
      if (!eventIds?.has(signature) && !raising) continue;
      if (raising) migrationsChecked = true;
      tracked.push({ signature, shardId: finding.shardId });
    }
    const unhealthy = this.unhealthySlotOwners(sample, nodes).map(
      (node) => `${node.id}:${clusterNodeState(node.flags)}`,
    );
    const shards = this.rebalanceShards(sample, nodes, findings);
    const byNode = new Map(nodes.map((node) => [node.id, node]));
    // A primary the policy already excludes cannot become a target, so a read
    // that does not answer must not hold the refresh. One that is not excluded
    // is still read, so it can be taken again once its modules answer.
    const excluded = excludedPrimaryIds(stored.excludedShardIds, nodes);
    const leftOut = await this.unreadableEmptyPrimaries(
      connectionId,
      tracked.length === 0
        ? []
        : shards
            .filter((shard) => {
              if (shard.slotCount !== 0 || shard.state !== 'healthy') return false;
              if (excluded.includes(shard.shardId)) return false;
              const node = byNode.get(shard.shardId);
              return !!node && node.flags.includes('master') && node.slots.length === 0;
            })
            .map((shard) => shard.shardId),
    );
    const added = leftOut.filter((id) => !excluded.includes(id));
    const policy: RebalancePolicy = {
      ...stored,
      excludedShardIds: added.length === 0 ? excluded : [...excluded, ...added],
    };
    const ownership = [
      ...shards.map((shard) => `${shard.shardId}:${shard.slotCount}`),
      ...unhealthy,
      `policy:${JSON.stringify(policy)}`,
    ]
      .sort()
      .join(',');
    const hot = new Set(findings.map((finding) => finding.shardId));
    const isCurrent = (last: { verdict: RebalanceVerdict; ownership: string }) =>
      !isTransientNoPlan(last.verdict) &&
      last.ownership === ownership &&
      !(
        last.verdict.kind === 'plan' &&
        last.verdict.moves.some((move) => hot.has(move.targetShardId))
      );
    const kept = new Map<
      string,
      { verdict: RebalanceVerdict; computedAt: number; ownership: string }
    >();
    const due: Array<{ signature: string; shardId: string }> = [];
    const topologyBlocker = this.rebalanceTopologyBlocker(sample, nodes);
    for (const { signature } of tracked) {
      const last = known?.get(signature);
      if (
        !topologyBlocker &&
        last &&
        isCurrent(last) &&
        timestamp - last.computedAt < REBALANCE_REFRESH_MS
      ) {
        kept.set(signature, last);
      }
    }
    const plannedWith = (verdict: RebalanceVerdict): string[] =>
      verdict.kind === 'plan'
        ? verdict.plannedAfter
        : [...(verdict.coveredBy ?? []), ...(verdict.conflictsWith ?? [])].map(
            (shard) => shard.shardId,
          );
    const dropOrphans = () => {
      let settled = false;
      while (!settled) {
        settled = true;
        for (const [signature, last] of [...kept]) {
          if (
            plannedWith(last.verdict).some(
              (shardId) => kept.get(hotShardSignature(shardId))?.verdict.kind !== 'plan',
            )
          ) {
            kept.delete(signature);
            settled = false;
          }
        }
      }
    };
    dropOrphans();
    due.push(...tracked.filter(({ signature }) => !kept.has(signature)));
    const withdrawable = [...kept]
      .filter(([, last]) => last.verdict.kind === 'plan' || plannedWith(last.verdict).length > 0)
      .map(([signature]) => signature);
    if (withdrawable.length > 0 || due.length > 0) {
      const migration =
        topologyBlocker || migrationsChecked ? 'none' : await this.slotMigrationState(ctx);
      const blocked = topologyBlocker ?? (migration === 'none' ? undefined : 'migration_running');
      if (migration === 'unknown') {
        for (const { signature } of due) {
          const last = known?.get(signature);
          if (last && isCurrent(last)) kept.set(signature, last);
        }
        dropOrphans();
      }
      if (blocked) {
        const held =
          migration === 'unknown'
            ? due.filter(({ signature }) => !kept.has(signature)).map((plan) => plan.signature)
            : [...withdrawable, ...due.map((plan) => plan.signature)];
        for (const signature of held) {
          kept.set(signature, {
            verdict: noRebalancePlan(blocked),
            computedAt: timestamp,
            ownership,
          });
        }
      } else {
        const earlier = [...kept.values()].map((last) => last.verdict);
        const verdicts = await this.withShardFacts(
          ctx,
          planRebalances(
            due.map(({ shardId }) => ({ hotShardId: shardId, slots: slots.get(shardId) ?? [] })),
            shards,
            earlier,
            policy,
          ),
          earlier,
        );
        for (const [index, verdict] of verdicts.entries()) {
          kept.set(due[index].signature, { verdict, computedAt: timestamp, ownership });
        }
      }
    }
    if (kept.size > 0) this.hotShardRebalance.set(connectionId, kept);
    else this.hotShardRebalance.delete(connectionId);
  }

  private async withShardFacts(
    ctx: ConnectionContext,
    verdicts: RebalanceVerdict[],
    earlier: readonly RebalanceVerdict[],
  ): Promise<RebalanceVerdict[]> {
    const plans = verdicts.filter((verdict) => verdict.kind === 'plan');
    const applied = [...earlier, ...verdicts].filter((verdict) => verdict.kind === 'plan');
    const countedBy = new Map(
      plans.map((plan) => [
        plan,
        applied.filter(
          (other) =>
            plan.plannedAfter.includes(other.sourceShardId) &&
            other.moves.some((move) =>
              plan.moves.some((mine) => mine.targetShardId === move.targetShardId),
            ),
        ),
      ]),
    );
    const shardIds = [
      ...new Set(
        plans.flatMap((plan) => [
          plan.sourceShardId,
          ...plan.moves.map((move) => move.targetShardId),
          ...(countedBy.get(plan) ?? []).map((other) => other.sourceShardId),
        ]),
      ),
    ];
    const readings = await Promise.all(
      shardIds.map((shardId) => this.readShardInfo(ctx.connectionId, shardId)),
    );
    const memory = new Map<string, ShardMemory>();
    const servers = new Map<string, ShardServer>();
    for (const [index, info] of readings.entries()) {
      const reading = info && shardMemoryFromInfo(info);
      const server = info && shardServerFromInfo(info);
      if (reading) memory.set(shardIds[index], reading);
      if (server) servers.set(shardIds[index], server);
    }
    const managedBuild = readings.find((info) => isManagedProviderBuild(info?.server));
    const providerManaged = managedPlacementProvider(ctx.host, managedBuild?.server) !== null;
    return verdicts.map((verdict) =>
      verdict.kind === 'plan'
        ? withCommands(
            {
              ...verdict,
              warnings: [
                ...verdict.warnings,
                ...memoryWarnings(verdict, memory, countedBy.get(verdict) ?? []),
              ],
            },
            servers,
            providerManaged,
          )
        : verdict,
    );
  }

  async readPlacementPrimaries(connectionId: string): Promise<PlacementPrimaryRead[] | null> {
    const discovery = this.clusterDiscovery;
    if (!discovery || !this.dialsDataNodes(connectionId)) return null;
    let nodes: DiscoveredNode[];
    try {
      nodes = await discovery.discoverNodes(connectionId);
    } catch {
      return null;
    }
    return readPlacementPrimaryFacts(nodes, {
      info: (nodeId) => this.readShardInfo(connectionId, nodeId),
      migrateSlotsInfo: (nodeId) =>
        this.readShard(
          connectionId,
          nodeId,
          'reading COMMAND INFO on the shard timed out',
          (client) => client.call('COMMAND', 'INFO', 'CLUSTER|MIGRATESLOTS'),
        ),
      modules: (nodeId) =>
        this.readShard(connectionId, nodeId, 'reading INFO modules on the shard timed out', (client) =>
          client.info('modules'),
        ),
    });
  }

  placementPlans(connectionId: string): RebalancePlan[] {
    return [...(this.hotShardRebalance.get(connectionId)?.values() ?? [])].flatMap((kept) =>
      kept.verdict.kind === 'plan'
        ? [{ ...kept.verdict, execution: this.rebalanceExecution(connectionId, kept.verdict) }]
        : [],
    );
  }

  placementNoPlan(connectionId: string, shardId: string): RebalanceNoPlanReason | null {
    const kept = this.hotShardRebalance.get(connectionId)?.get(hotShardSignature(shardId));
    return kept?.verdict.kind === 'no_plan' ? kept.verdict.reason : null;
  }

  private observedNodeOf(connectionId: string): string | null {
    return (
      this.connectionRegistry.getObservedNodeId(connectionId) ??
      this.connectionRegistry.getConfig(connectionId)?.membership?.nodeId ??
      null
    );
  }

  async placementOpenEvents(connectionId: string): Promise<PlacementGateSignal[]> {
    const wanted = new Set<string>(PLACEMENT_GATE_EVENT_TYPES);
    const reads = await Promise.all(
      this.scopeConnectionIds(connectionId).map((source) => this.placementUnresolvedOf(source)),
    );
    return reads.flatMap((events) =>
      withoutRecoveredClusterState(events.filter((event) => wanted.has(event.metricType))).map(
        (event) => this.placementSignalOf(event),
      ),
    );
  }

  private placementUnresolvedOf(source: string): Promise<PlacementUnresolvedEvent[]> {
    const reading = this.placementUnresolvedReading.get(source);
    if (reading) return reading;
    const unsavedBefore = this.unsavedUnresolvedEvents(source);
    const read: Promise<PlacementUnresolvedEvent[]> = this.storedUnresolvedEvents(source)
      .then((stored) => {
        const held = new Set(stored.map((event) => event.id));
        const events: PlacementUnresolvedEvent[] = stored.map((event) => ({
          ...event,
          connectionId: source,
        }));
        for (const event of [...unsavedBefore, ...this.unsavedUnresolvedEvents(source)]) {
          if (held.has(event.id) || event.resolved) continue;
          held.add(event.id);
          events.push({ ...event, connectionId: source });
        }
        return events;
      })
      .finally(() => {
        if (this.placementUnresolvedReading.get(source) === read) {
          this.placementUnresolvedReading.delete(source);
        }
      });
    this.placementUnresolvedReading.set(source, read);
    return read;
  }

  private placementSignalOf(event: PlacementSignalSource): PlacementGateSignal {
    const address =
      event.metricType === MetricType.REPLICATION_DIVERGENCE && !event.node
        ? (event.replicaAddr ?? event.nodeAddr)
        : event.nodeAddr;
    return {
      metricType: event.metricType,
      nodeId: event.node?.nodeId ?? (address ? null : this.observedNodeOf(event.connectionId)),
      ...(address ? { address } : {}),
      openedAt: event.timestamp,
    };
  }

  private async storedUnresolvedEvents(source: string): Promise<StoredAnomalyEvent[]> {
    const stored: StoredAnomalyEvent[] = [];
    let after: AnomalyEventCursor | undefined;
    for (;;) {
      const page = await this.storage.getAnomalyEvents({
        connectionId: source,
        resolved: false,
        limit: OPEN_EVENT_PAGE_SIZE,
        after,
      });
      stored.push(...page);
      if (page.length < OPEN_EVENT_PAGE_SIZE) return stored;
      after = page[page.length - 1];
    }
  }

  private unsavedUnresolvedEvents(source: string): AnomalyEvent[] {
    const held = new Map(
      [
        ...this.recentAnomalies,
        ...this.persistenceOutbox.unsavedAnomalies(),
        ...this.fleetSpikes.pendingOf(source),
      ].map((event) => [
        event.id,
        event,
      ]),
    );
    return [...held.values()].filter(
      (event) => !event.persisted && !event.resolved && event.connectionId === source,
    );
  }

  placementIncidents(connectionId: string): Promise<PlacementIncidentsRead> {
    const reading = this.placementIncidentsReading.get(connectionId);
    if (reading) return reading;
    const read: Promise<PlacementIncidentsRead> = this.readPlacementIncidents(connectionId)
      .then(({ incidents, memory }) => {
        if (this.placementIncidentsReading.get(connectionId) === read) {
          this.placementIncidentReads.set(connectionId, memory);
        }
        return incidents;
      })
      .finally(() => {
        if (this.placementIncidentsReading.get(connectionId) === read) {
          this.placementIncidentsReading.delete(connectionId);
        }
      });
    this.placementIncidentsReading.set(connectionId, read);
    return read;
  }

  private async readPlacementIncidents(
    connectionId: string,
  ): Promise<{ incidents: PlacementIncidentsRead; memory: PlacementIncidentMemory }> {
    const now = Date.now();
    const hourAgo = now - 60 * 60_000;
    const monthAgo = now - MAX_INCIDENT_LOOKBACK_MS;
    const scope = this.scopeConnectionIds(connectionId);
    const remembered = this.placementIncidentReads.get(connectionId);
    const earlier =
      remembered && scope.every((id) => remembered.scope.includes(id)) ? remembered : undefined;
    const unresolved = Promise.all(scope.map((source) => this.placementUnresolvedOf(source)));
    unresolved.catch(() => undefined);
    const from = earlier
      ? Math.max(monthAgo, Math.min(hourAgo, earlier.since ?? hourAgo))
      : monthAgo;
    const scan: IncidentScanCut = { cutAt: null };
    const incidents = await this.readIncidentTimelines(
      connectionId,
      from,
      undefined,
      Number.MAX_SAFE_INTEGER,
      scan,
    );
    const visible = incidents
      .filter(
        (incident) =>
          incident.recovery.status !== 'recovered' &&
          (incident.recovery.openSignals.length > 0 || incident.lastEventAt >= hourAgo),
      )
      .map((incident) => this.countedPlacementIncident(incident));
    const readFrom = scan.cutAt ?? (from > monthAgo ? from : null);
    const events = readFrom !== null ? await unresolved : [];
    const rescued =
      scan.cutAt !== null
        ? this.placementIncidentsRescued(
            earlier?.counted ?? [],
            scan.cutAt,
            visible,
            events,
            hourAgo,
          )
        : [];
    const counted = [...visible, ...rescued];
    const loose =
      readFrom !== null
        ? this.placementLooseIncidents(events, readFrom, counted, { now, hourAgo, monthAgo })
        : [];
    const kept =
      earlier?.historyGap &&
      earlier.historyGap.to >= monthAgo &&
      (scan.cutAt !== null || from > earlier.historyGap.from)
        ? earlier.historyGap
        : null;
    const raised =
      scan.cutAt === null
        ? null
        : !earlier
          ? { from: monthAgo, to: scan.cutAt }
          : scan.cutAt > earlier.readAt
            ? { from: earlier.readAt, to: scan.cutAt }
            : null;
    const historyGap =
      kept && raised
        ? { from: Math.min(kept.from, raised.from), to: Math.max(kept.to, raised.to) }
        : (kept ?? raised);
    const dayAgo = now - PLACEMENT_LEVEL_REMEMBER_MS;
    // The incident scan may start only an hour back, and a scan that hits the
    // event cap keeps only its newest events. Openings in the part it did not
    // keep still decide the quiet window, for up to a day, including ones that
    // recovered. Once that day has been read, a later read keeps the openings.
    // Another monitor can insert a recovered firing after that, and the firing's
    // own time can already be outside the hour the next scan reads. The later
    // read asks for rows saved since the last one, across the whole day. A
    // capped scan is a hole, and so is a late-save read that stops early: the
    // day stays uncovered until that read finishes.
    const timelineFrom = scan.cutAt ?? from;
    // The timeline keeps an incident only when it lasts until `from`. A scan
    // cut older than that drops what it did load in between, so the firing
    // read continues to `from`. A newer cut still stops the read there.
    const gapEnd = Math.max(from, timelineFrom);
    const cappedHole = scan.cutAt !== null && scan.cutAt > from;
    const previousTo = earlier?.levelScannedTo ?? null;
    const previouslyCovered =
      !cappedHole &&
      earlier?.levelCoveredFrom != null &&
      earlier.levelCoveredFrom <= dayAgo &&
      previousTo !== null;
    const loadFrom = dayAgo;
    const savedAfter =
      previouslyCovered && previousTo !== null
        ? previousTo - PLACEMENT_LEVEL_LATE_MS
        : undefined;
    const gapCut: IncidentScanCut = { cutAt: null };
    const gap =
      loadFrom < gapEnd
        ? await this.loadIncidentEvents(connectionId, loadFrom, gapEnd, gapCut, savedAfter)
        : [];
    const scannedFrom = gapCut.cutAt ?? (loadFrom < gapEnd ? loadFrom : gapEnd);
    const levelCoveredFrom =
      gapCut.cutAt !== null
        ? gapCut.cutAt
        : scannedFrom <= dayAgo || previouslyCovered
          ? dayAgo
          : scannedFrom;
    const firings = this.placementLevelFirings(
      incidents,
      [...gap, ...this.cachedIncidentEvents(connectionId, dayAgo, gapEnd)],
      earlier?.firings ?? [],
      dayAgo,
    );
    return {
      incidents: {
        incidents: [...counted.map((each) => each.incident), ...loose],
        historyFrom: historyGap?.to ?? null,
        firings,
        // Absent once the day is covered. A newer value is the oldest moment
        // the read actually saw, and the gate must not settle past it.
        ...(levelCoveredFrom > dayAgo ? { levelCoveredFrom } : {}),
      },
      memory: {
        since: counted.length > 0 ? Math.min(...counted.map((each) => each.startedAt)) : null,
        historyGap,
        readAt: now,
        scope,
        counted,
        firings,
        levelCoveredFrom: levelCoveredFrom <= dayAgo ? dayAgo : null,
        levelScannedTo: levelCoveredFrom <= dayAgo ? now : null,
      },
    };
  }

  // Events still in memory. The storage read of a later pass only asks for
  // rows saved since the last one, so a firing that has not been saved yet is
  // in here.
  private cachedIncidentEvents(
    connectionId: string,
    loadFrom: number,
    endTime: number,
  ): AnomalyEvent[] {
    const scope = this.scopeFilter(connectionId);
    const members = new Set(scope.connectionIds);
    return [...this.recentAnomalies, ...this.persistenceOutbox.unsavedAnomalies()].filter(
      (event) =>
        event.timestamp >= loadFrom &&
        event.timestamp <= endTime &&
        (event.scopeId === scope.id ||
          (event.connectionId !== undefined && members.has(event.connectionId))),
    );
  }

  private placementLevelFirings(
    incidents: readonly IncidentTimeline[],
    events: readonly AnomalyEvent[],
    remembered: readonly PlacementGateSignal[],
    since: number,
  ): PlacementGateSignal[] {
    const latest = new Map<string, PlacementGateSignal>();
    const note = (signal: PlacementGateSignal) => {
      if (typeof signal.openedAt !== 'number' || signal.openedAt < since) return;
      const key = `${signal.nodeId ?? ''}\0${signal.address ?? ''}\0${signal.metricType}`;
      const prev = latest.get(key);
      if (!prev || signal.openedAt >= prev.openedAt) latest.set(key, signal);
    };
    for (const signal of remembered) note(signal);
    for (const incident of incidents) {
      for (const entry of incident.entries) note(this.placementSignalOf(entry));
    }
    for (const event of events) {
      const connectionId = event.connectionId;
      if (!connectionId || typeof event.timestamp !== 'number') continue;
      note(this.placementSignalOf({ ...event, connectionId }));
    }
    return [...latest.values()].sort((a, b) => {
      const metric = a.metricType.localeCompare(b.metricType);
      if (metric !== 0) return metric;
      const node = (a.nodeId ?? a.address ?? '').localeCompare(b.nodeId ?? b.address ?? '');
      return node !== 0 ? node : a.openedAt - b.openedAt;
    });
  }

  private countedPlacementIncident(incident: IncidentTimeline): CountedPlacementIncident {
    return {
      startedAt: incident.startedAt,
      lastEventAt: incident.lastEventAt,
      anomalyIds: incident.entries.map((entry) => entry.anomalyId).filter(Boolean),
      openIds: incident.entries
        .filter((entry) => entry.recoveryState === 'open' && entry.anomalyId)
        .map((entry) => entry.anomalyId),
      signalIds: incident.entries
        .filter((entry) => entry.recoveryState !== 'recovered')
        .map((entry) => entry.anomalyId),
      incident: this.placementIncidentOf(incident),
    };
  }

  private placementIncidentsRescued(
    earlier: readonly CountedPlacementIncident[],
    cutAt: number,
    visible: readonly CountedPlacementIncident[],
    unresolved: readonly PlacementUnresolvedEvent[][],
    hourAgo: number,
  ): CountedPlacementIncident[] {
    const seen = new Set(visible.flatMap((each) => each.anomalyIds));
    const open = new Set(unresolved.flat().map((event) => event.id));
    return earlier
      .filter(
        (each) =>
          each.startedAt < cutAt &&
          (each.openIds.length > 0
            ? each.openIds.some((id) => !seen.has(id) && open.has(id))
            : !each.anomalyIds.some((id) => seen.has(id)) && each.lastEventAt >= hourAgo),
      )
      .map((each) => {
        if (each.openIds.length === 0) return each;
        const kept = each.signalIds.map((id) => !id || open.has(id));
        return {
          ...each,
          signalIds: each.signalIds.filter((_, index) => kept[index]),
          incident: {
            ...each.incident,
            signals: each.incident.signals.filter((_, index) => kept[index]),
          },
        };
      });
  }

  private placementLooseIncidents(
    unresolved: readonly PlacementUnresolvedEvent[][],
    readFrom: number,
    counted: readonly CountedPlacementIncident[],
    at: { now: number; hourAgo: number; monthAgo: number },
  ): PlacementGateIncident[] {
    const seen = new Set(counted.flatMap((each) => each.anomalyIds));
    return unresolved
      .flatMap((events) => withoutRecoveredClusterState(events))
      .filter(
        (event) =>
          event.timestamp >= at.monthAgo &&
          event.timestamp < readFrom &&
          !seen.has(event.id) &&
          (event.timestamp >= at.hourAgo ||
            this.incidentHistoryProbe({
              connectionId: event.connectionId,
              metricType: event.metricType as MetricType,
              since: event.timestamp,
              until: null,
              baseline: event.baseline,
              stdDev: event.stdDev,
              threshold: event.threshold,
              now: at.now,
              kind: event.kind,
            }) === null),
      )
      .map((event) => ({
        recovery: 'unknown',
        patterns: [],
        signals: [this.placementSignalOf(event)],
      }));
  }

  private placementIncidentOf(incident: IncidentTimeline): PlacementGateIncident {
    return {
      recovery: incident.recovery.status,
      patterns: [
        ...incident.matchedPatterns,
        ...incident.sequenceMatches.map((match) => match.pattern),
      ],
      signals: incident.entries
        .filter((entry) => entry.recoveryState !== 'recovered')
        .map((entry) => this.placementSignalOf(entry)),
    };
  }

  async readPlacementNodeFacts(
    connectionId: string,
    shardIds: string[],
  ): Promise<PlacementNodeFacts> {
    const discovery = this.clusterDiscovery;
    if (!discovery || !this.dialsDataNodes(connectionId)) {
      throw new Error('the monitor does not connect to the cluster nodes directly');
    }
    const timeout = AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
    const [discovered, report, clusterInfo] = await Promise.all([
      discovery.discoverNodesIsolated(connectionId, timeout),
      this.clusterMetrics?.readSlotMigrations(connectionId).catch(() => null) ??
        Promise.resolve(null),
      withTimeout(
        this.connectionRegistry.get(connectionId).getClusterInfo(),
        timeout,
        'CLUSTER INFO timed out',
      ).catch(() => null),
    ]);
    const nodes = discovered.map((node) => {
      const observer = this.connectionRegistry.findIdObservingNode(node.id);
      return {
        id: node.id,
        address: node.address,
        role: node.role,
        state: node.state,
        shardId: node.role === 'master' ? node.id : (node.masterId ?? node.id),
        collected: observer !== null && !this.connectionRegistry.isOutsideCluster(observer),
        configEpoch: node.configEpoch,
      };
    });
    const wanted = new Set(shardIds);
    const read = nodes.filter((node) => wanted.has(node.shardId));
    const persistence: PlacementNodeFacts['persistence'] = {};
    const replication: PlacementNodeFacts['replication'] = {};
    const pingP50Ms: PlacementNodeFacts['pingP50Ms'] = {};
    const memory: PlacementNodeFacts['memory'] = {};
    await Promise.all(
      read.map(async (node) => {
        const [info, ping] = await Promise.all([
          this.readShard(connectionId, node.id, 'reading INFO on the node timed out', (client) =>
            client.info('persistence', 'replication', 'memory'),
          )
            .then(
              (raw) => InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>,
            )
            .catch(() => null),
          this.readShard(connectionId, node.id, 'PING on the node timed out', (client) =>
            pingP50(client),
          ).catch(() => null),
        ]);
        pingP50Ms[node.id] = ping;
        persistence[node.id] = info ? forkOf(info.persistence) : null;
        memory[node.id] = info ? memoryOf(info.memory) : null;
        if (node.role === 'master') {
          const listed = nodes.filter(
            (each) => each.role === 'replica' && each.shardId === node.id,
          ).length;
          replication[node.id] = info ? replicasInSyncOf(info.replication, listed) : null;
        }
      }),
    );
    const running = this.slotMoveFollower?.stepRunning(connectionId) ?? false;
    const migration = report ? this.slotMigrationStateOf(connectionId, report) : 'unknown';
    return {
      nodes,
      clusterStateOk: clusterInfo ? clusterInfo.cluster_state === 'ok' : null,
      migrations: running ? 'running' : migration,
      persistence,
      replication,
      pingP50Ms,
      memory,
    };
  }

  private readonly exportLimitCache = new Map<
    string,
    { at: number; limit: ExportBufferLimit | null }
  >();

  /** The replica-class output buffer limit a slot export link is held to, as the server applies it. */
  async readExportLimit(connectionId: string, nodeId: string): Promise<ExportBufferLimit | null> {
    const key = `${connectionId}:${nodeId}`;
    const cached = this.exportLimitCache.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.limit;
    try {
      const [config, replication] = await Promise.all([
        this.readShard(connectionId, nodeId, 'CONFIG GET on the node timed out', async (client) => {
          const raw = await client.call('CONFIG', 'GET', 'client-output-buffer-limit');
          return MetricsParser.parseConfigGet(raw as string[])['client-output-buffer-limit'] ?? null;
        }),
        this.readShard(connectionId, nodeId, 'reading INFO replication timed out', (client) =>
          client.info('replication'),
        ),
      ]);
      const backlog = Number(
        (InfoParser.parse(replication) as Record<string, Record<string, string> | undefined>)
          .replication?.repl_backlog_size,
      );
      const limit = exportLimitFrom(config, Number.isFinite(backlog) ? backlog : null);
      this.exportLimitCache.set(key, { at: Date.now(), limit });
      return limit;
    } catch (err) {
      this.logger.debug(
        `Export buffer limit read failed for ${nodeId}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  private readonly writeStreams = new Map<
    string,
    {
      connectionId: string;
      nodeId: string;
      askedAt: number;
      readAt: number;
      stream: WriteStream | null;
      /** The last read found the replication backlog inactive. */
      inactive?: boolean;
      reading: Promise<void> | null;
    }
  >();

  /**
   * Whether the last read of the node's replication stream found its backlog inactive, so that its
   * write stream cannot be measured however long it is watched.
   */
  writeStreamUnavailable(connectionId: string, nodeId: string): boolean {
    return this.writeStreams.get(`${connectionId}:${nodeId}`)?.inactive === true;
  }

  /**
   * Bytes per second the node adds to its replication stream, which is its write stream, smoothed
   * as the slot rates are. The first call starts the series and the polls keep it going for 10
   * minutes after the last call. null until the series covers 30 s, after a gap, and for a node with
   * no backlog: its offset stands still whatever is written.
   */
  async readReplicationRate(connectionId: string, nodeId: string): Promise<number | null> {
    const key = `${connectionId}:${nodeId}`;
    const askedAt = Date.now();
    const watched = this.writeStreams.get(key) ?? {
      connectionId,
      nodeId,
      askedAt,
      readAt: 0,
      stream: null,
      reading: null,
    };
    watched.askedAt = askedAt;
    this.writeStreams.set(key, watched);
    if (!watched.stream || askedAt - watched.stream.at >= 1_000) await this.readWriteStream(watched);
    // A failed read leaves the last one, which says nothing about now once it is old.
    const { stream } = watched;
    return stream && Date.now() - stream.at <= WRITE_STREAM_POLL_MS ? writeStreamRate(stream) : null;
  }

  private pollWriteStreams(connectionId: string): void {
    const now = Date.now();
    for (const [key, watched] of this.writeStreams) {
      if (watched.connectionId !== connectionId) continue;
      if (now - watched.askedAt > WRITE_STREAM_WATCH_MS) this.writeStreams.delete(key);
      else if (now - watched.readAt >= WRITE_STREAM_POLL_MS) void this.readWriteStream(watched);
    }
  }

  private readWriteStream(watched: {
    connectionId: string;
    nodeId: string;
    readAt: number;
    stream: WriteStream | null;
    inactive?: boolean;
    reading: Promise<void> | null;
  }): Promise<void> {
    watched.reading ??= (async () => {
      watched.readAt = Date.now();
      try {
        const raw = await this.readShard(
          watched.connectionId,
          watched.nodeId,
          'reading INFO replication timed out',
          (client) => client.info('replication'),
        );
        const replication = (
          InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>
        ).replication;
        const offset = Number(replication?.master_repl_offset);
        watched.inactive = replication !== undefined && replication.repl_backlog_active !== '1';
        watched.stream =
          replication?.repl_backlog_active === '1' && Number.isFinite(offset)
            ? observeWriteStream(watched.stream, offset, Date.now())
            : null;
      } catch (err) {
        this.logger.debug(
          `Replication offset read failed for ${watched.nodeId}: ${err instanceof Error ? err.message : err}`,
        );
      } finally {
        watched.reading = null;
      }
    })();
    return watched.reading;
  }

  /** The source's slot export buffer and its count of closes for passing a buffer limit. */
  async readExportState(
    connectionId: string,
    nodeId: string,
  ): Promise<{ bufferBytes: number | null; disconnections: number | null } | null> {
    try {
      const raw = await this.readShard(
        connectionId,
        nodeId,
        'reading INFO memory and stats timed out',
        (client) => client.info('memory', 'stats'),
      );
      const info = InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>;
      const number = (value: string | undefined) =>
        value !== undefined && Number.isFinite(Number(value)) ? Number(value) : null;
      return {
        bufferBytes: number(info.memory?.mem_cluster_slot_export),
        disconnections: number(info.stats?.client_output_buffer_limit_disconnections),
      };
    } catch (err) {
      this.logger.debug(
        `Export state read failed for ${nodeId}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  async pingNode(
    connectionId: string,
    nodeId: string,
    timeoutMs: number,
  ): Promise<number | null | 'unlisted' | 'no_slot' | 'not_kept' | 'in_flight'> {
    const discovery = this.clusterDiscovery;
    if (!discovery) return null;
    return discovery.pingNodeAlone(nodeId, connectionId, timeoutMs);
  }

  keepPingClients(nodes: ReadonlyArray<{ connectionId: string; nodeId: string }>): void {
    this.clusterDiscovery?.keepPingClients(nodes);
  }

  async readPrimaryCpu(
    connectionId: string,
  ): Promise<Record<
    string,
    { cpuSec: number; at: number; moved?: number; commands?: number }
  > | null> {
    const discovery = this.clusterDiscovery;
    if (!discovery || !this.dialsDataNodes(connectionId)) return null;
    const nodes = await withTimeout(
      discovery.discoverNodes(connectionId),
      AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
    ).catch((): null => null);
    if (!nodes) return null;
    const cpuByNode: Record<
      string,
      { cpuSec: number; at: number; moved?: number; commands?: number }
    > = {};
    await Promise.all(
      nodes
        .filter((node) => node.role === 'master')
        .map(async (node) => {
          const raw = await this.readShard(
            connectionId,
            node.id,
            'reading INFO on the node timed out',
            (client) => client.info('cpu', 'stats', 'errorstats'),
          ).catch((): null => null);
          if (raw === null) return;
          const parsed = InfoParser.parse(raw) as Record<
            string,
            Record<string, string> | undefined
          >;
          const cpu = parsed.cpu;
          const used = Number(cpu?.used_cpu_sys) + Number(cpu?.used_cpu_user);
          if (!Number.isFinite(used)) return;
          const stats = parsed.stats;
          const commands = Number(stats?.total_commands_processed);
          const moved = movedCountOf(parsed.errorstats, stats !== undefined);
          cpuByNode[node.id] = {
            cpuSec: used,
            at: Date.now(),
            ...(moved !== null && Number.isFinite(commands) ? { moved, commands } : {}),
          };
        }),
    );
    return cpuByNode;
  }

  private async readShardInfo(
    connectionId: string,
    shardId: string,
  ): Promise<Record<string, Record<string, string> | undefined> | undefined> {
    if (!this.clusterDiscovery || !this.dialsDataNodes(connectionId)) return undefined;
    try {
      const raw = await this.readShard(
        connectionId,
        shardId,
        'reading INFO on the shard timed out',
        (client) => client.info('memory', 'keyspace', 'server'),
      );
      return InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>;
    } catch (err) {
      this.logger.debug(
        `INFO read failed for shard ${shardId}: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  private async readShard<T>(
    connectionId: string,
    shardId: string,
    timedOut: string,
    read: (client: NodeClient) => Promise<T>,
  ): Promise<T> {
    const discovery = this.clusterDiscovery;
    if (!discovery) throw new Error('the monitor does not connect to the cluster nodes directly');
    let client: NodeClient | undefined;
    let abandoned = false;
    const reading = (async () => {
      client = await discovery.getNodeConnection(shardId, connectionId);
      if (abandoned) throw new Error(timedOut);
      return read(client);
    })();
    try {
      return await withTimeout(reading, AnomalyService.FANOUT_COMMAND_TIMEOUT_MS, timedOut);
    } catch (err) {
      if (err instanceof Error && err.message === timedOut) {
        abandoned = true;
        if (client) discovery.evictNodeClient(client);
      }
      throw err;
    }
  }

  private async writeShard<T>(
    connectionId: string,
    node: Pick<DiscoveredNode, 'id' | 'address' | 'hostname'>,
    timedOut: string,
    write: (client: NodeClient) => Promise<T>,
  ): Promise<T> {
    const discovery = this.clusterDiscovery;
    if (!discovery) throw new Error('the monitor does not connect to the cluster nodes directly');
    const budget = AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
    let abandoned = false;
    let connected = () => {};
    const reached = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const writing = discovery.onNodeClientOnce(node, connectionId, budget, (client) => {
      if (abandoned) throw new Error(timedOut);
      connected();
      return write(client);
    });
    try {
      await withTimeout(Promise.race([reached, writing]), budget, timedOut);
      return await withTimeout(writing, budget, timedOut);
    } catch (err) {
      if (err instanceof Error && err.message === timedOut) abandoned = true;
      throw err;
    }
  }

  private rebalanceTopologyBlocker(
    sample: ShardLoadSample | null,
    nodes: ClusterNode[],
  ): RebalanceNoPlanReason | undefined {
    if (this.unhealthySlotOwners(sample, nodes).length > 0) return 'unhealthy_node';
    const primaryIds = new Set(
      nodes.filter((node) => node.flags.includes('master')).map((node) => node.id),
    );
    if (sample?.shards.some((shard) => !primaryIds.has(shard.nodeId))) return 'settling';
    return undefined;
  }

  private unhealthySlotOwners(sample: ShardLoadSample | null, nodes: ClusterNode[]): ClusterNode[] {
    const measured = new Set(sample?.shards.map((shard) => shard.nodeId));
    return nodes.filter(
      (node) =>
        node.flags.includes('master') &&
        clusterNodeState(node.flags) !== 'healthy' &&
        (node.slots.length > 0 || measured.has(node.id)),
    );
  }

  private async slotMigrationState(ctx: ConnectionContext): Promise<SlotMigrationState> {
    try {
      return await this.readSlotMigrationState(ctx.connectionId);
    } catch (err) {
      this.logger.warn(
        `Slot migration check failed for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
      return 'unknown';
    }
  }

  /**
   * True when an approved move targets a healthy empty primary whose INFO
   * modules failed. The cached plan can still name it until the next refresh.
   * Moves to other primaries are not affected.
   */
  private async moveTargetsUnreadableEmpty(
    connectionId: string,
    plan: Pick<RebalancePlan, 'moves'>,
    nodes: readonly DiscoveredNode[],
  ): Promise<boolean> {
    const ids = [
      ...new Set(
        plan.moves
          .map((move) => move.targetShardId)
          .filter((id) => {
            const node = nodes.find((each) => each.id === id);
            return node?.role === 'master' && node.state === 'healthy' && node.slots.length === 0;
          }),
      ),
    ];
    if (ids.length === 0) return false;
    const unread = await this.unreadableEmptyPrimaries(connectionId, ids);
    return unread.length > 0;
  }

  /** Empty primaries whose INFO modules failed. They are left out as move targets. */
  private unreadableEmptyPrimaries(
    connectionId: string,
    nodeIds: readonly string[],
  ): Promise<string[]> {
    if (nodeIds.length === 0 || !this.clusterDiscovery || !this.dialsDataNodes(connectionId)) {
      return Promise.resolve([]);
    }
    return unreadableAmong(nodeIds, (nodeId) =>
      this.readShard(
        connectionId,
        nodeId,
        'reading INFO modules on the shard timed out',
        (client) => client.info('modules'),
      ),
    );
  }

  private rebalanceShards(
    sample: ShardLoadSample,
    nodes: ClusterNode[],
    findings: HotShardFinding[],
  ): RebalanceShard[] {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const hot = new Set(findings.map((finding) => finding.shardId));
    const measured = new Set(sample.shards.map((shard) => shard.nodeId));
    const replicaCount = (shardId: string) =>
      nodes.length > 0 ? nodes.filter((node) => node.master === shardId).length : undefined;
    const shards: RebalanceShard[] = sample.shards.map((shard) => {
      const node = byId.get(shard.nodeId);
      return {
        shardId: shard.nodeId,
        nodeAddr: shard.address,
        cpuUsecPerSecond: shard.cpuUsecPerSecond,
        slotCount: shard.slotCount,
        state: clusterNodeState(node?.flags ?? []),
        hot: hot.has(shard.nodeId),
        replicaCount: replicaCount(shard.nodeId),
        availabilityZone: node?.availabilityZone,
      };
    });
    for (const node of nodes) {
      const empty = node.flags.includes('master') && node.slots.length === 0;
      if (!empty || measured.has(node.id) || clusterNodeState(node.flags) !== 'healthy') continue;
      const parsed = parseNodeAddress(node.address);
      if (!parsed) continue;
      shards.push({
        shardId: node.id,
        nodeAddr: `${parsed.host}:${parsed.port}`,
        cpuUsecPerSecond: 0,
        slotCount: 0,
        state: clusterNodeState(node.flags),
        hot: false,
        replicaCount: replicaCount(node.id),
        availabilityZone: node.availabilityZone,
      });
    }
    return shards;
  }

  private async readHotShardKeys(
    connectionId: string,
    shardId: string,
    topSlots: HotShardSlot[],
  ): Promise<{ keys: HotKeyRead; hashTags: HashTagRead }> {
    const unavailable = (note: string) => ({
      keys: hotKeysUnavailable(note),
      hashTags: hashTagsUnavailable(note),
    });
    if (!this.clusterDiscovery || !this.dialsDataNodes(connectionId)) {
      return unavailable('the monitor does not connect to the cluster nodes directly');
    }
    const slots = topSlots.slice(0, HOT_KEY_SLOTS).map((slot) => slot.slot);
    const timedOut = 'reading the keys from the hot primary timed out';
    let hashTags: HashTagRead | undefined;
    try {
      return await this.readShard(connectionId, shardId, timedOut, async (client) => {
        const read = await readSlotNames(client, slots);
        if (read.note !== undefined) return unavailable(read.note);
        hashTags = hashTagsOfNames(read.names);
        return { keys: await sampleHotKeys(client, slots, read.names), hashTags };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const read = unavailable(
        reason === timedOut ? timedOut : `reading the keys from the hot primary failed: ${reason}`,
      );
      return hashTags ? { ...read, hashTags } : read;
    }
  }

  private hotShardAdvice(
    connectionId: string,
    signature: string,
    slots: readonly SlotLoadRate[],
    medianKeyCount: number | null,
  ): HotShardAdvice {
    const read = this.hotShardKeys.get(connectionId)?.get(signature)?.hashTags;
    const advice = hashTagAdvice(
      read?.read ?? hashTagsUnavailable('the keys have not been read yet'),
      slots,
      medianKeyCount,
    );
    return { hashTags: read ? { ...advice, sampledAt: read.readAt } : advice };
  }

  private logHotKeySource(ctx: ConnectionContext, read: HotKeyRead): void {
    if (read.keySource === 'lfu') {
      this.hotKeyNoteLogged.delete(ctx.connectionId);
      return;
    }
    const note = read.keyNote ?? '';
    if (this.hotKeyNoteLogged.get(ctx.connectionId) === note) return;
    this.hotKeyNoteLogged.set(ctx.connectionId, note);
    this.logger.warn(`Hot keys are not available for ${ctx.connectionName}: ${note}`);
  }

  private restartHotShardHold(connectionId: string): void {
    const firstSeen = this.hotShardFirstSeen.get(connectionId);
    if (!firstSeen) return;
    const eventIds = this.hotShardEventIds.get(connectionId);
    for (const signature of [...firstSeen.keys()]) {
      if (!eventIds?.has(signature)) firstSeen.delete(signature);
    }
  }

  private applyHotShardGate(
    ctx: ConnectionContext,
    timestamp: number,
    sampledAt: number,
    findings: HotShardFinding[],
    topSlots: ReadonlyMap<string, HotShardSlot[]>,
    slots: ReadonlyMap<string, SlotLoadRate[]>,
    selfId: string | undefined,
  ): Promise<void> {
    const nodeAddrOf = (finding: HotShardFinding) =>
      finding.shardId === selfId ? undefined : finding.nodeAddr;
    return this.applyTopologyPersistenceGate({
      ctx,
      timestamp: sampledAt,
      findings,
      signatureOf: (finding) => hotShardSignature(finding.shardId),
      firstSeenByConn: this.hotShardFirstSeen,
      activeByConn: this.activeHotShards,
      minPersistMs: HOT_SHARD_HOLD_MS,
      eventIdsByConn: this.hotShardEventIds,
      metricType: MetricType.HOT_SHARD,
      contextOf: (finding) => this.nodeContext(ctx, nodeAddrOf(finding)),
      buildEvent: (finding, signature) =>
        this.buildHotShardEvent(
          ctx,
          timestamp,
          sampledAt,
          finding,
          signature,
          topSlots.get(finding.shardId) ?? [],
          slots.get(finding.shardId) ?? [],
          nodeAddrOf(finding),
        ),
    });
  }

  private canCaptureMissingKeys(connectionId: string, keys: HotKeyRead | undefined): boolean {
    return (
      keys?.keySource === 'unavailable' &&
      !!this.clusterDiscovery &&
      this.dialsDataNodes(connectionId)
    );
  }

  private hotShardTopSlots(connectionId: string, finding: HotShardFinding): HotShardSlot[] {
    const slots = this.shardLoad?.getTopSlots(connectionId, finding.shardId, HOT_SHARD_TOP_SLOTS);
    return hotShardSlots(finding, slots ?? []);
  }

  private buildHotShardEvent(
    ctx: ConnectionContext,
    timestamp: number,
    sampledAt: number,
    finding: HotShardFinding,
    signature: string,
    topSlots: HotShardSlot[],
    slots: readonly SlotLoadRate[],
    nodeAddr: string | undefined,
  ): AnomalyEvent {
    const since = this.hotShardFirstSeen.get(ctx.connectionId)?.get(signature) ?? sampledAt;
    const sinceBySignature = this.connectionClaims(
      this.hotShardSince,
      ctx.connectionId,
      () => new Map<string, number>(),
    );
    sinceBySignature.set(signature, since);
    const keys = this.hotShardKeys.get(ctx.connectionId)?.get(signature)?.detail;
    const rebalance = this.hotShardRebalance.get(ctx.connectionId)?.get(signature)?.verdict;
    const advice = this.hotShardAdvice(
      ctx.connectionId,
      signature,
      slots,
      this.shardLoad?.getMedianKeyCount(ctx.connectionId) ?? null,
    );
    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.HOT_SHARD,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: finding.cpu.ratio,
      baseline: 1,
      zScore: 0,
      stdDev: 0,
      threshold: HOT_SHARD_RAISE_FACTOR,
      message:
        describeHotShard(
          finding,
          topSlots,
          sampledAt - since,
          keys?.topKeys,
          this.canCaptureMissingKeys(ctx.connectionId, keys)
            ? describeMissingKeys(keys?.keyNote)
            : '',
        ) +
        describeNoPlan(rebalance, keys?.topKeys ?? []) +
        describeHashTags(advice.hashTags),
      resolved: false,
      connectionId: ctx.connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
      dedupeKey: signature,
    };
  }

  private rememberHotShards(
    connectionId: string,
    sampledAt: number,
    findings: HotShardFinding[],
    topSlots: ReadonlyMap<string, HotShardSlot[]>,
    slots: ReadonlyMap<string, SlotLoadRate[]>,
  ): void {
    const eventIds = this.hotShardEventIds.get(connectionId);
    const since = this.hotShardSince.get(connectionId);
    const details = new Map<string, HotShardDetail>();
    const keys = this.hotShardKeys.get(connectionId);
    const rebalance = this.hotShardRebalance.get(connectionId);
    if (findings.length === 0) {
      this.hotShardKeys.delete(connectionId);
      this.hotShardRebalance.delete(connectionId);
    }
    const medianKeyCount =
      findings.length > 0 ? (this.shardLoad?.getMedianKeyCount(connectionId) ?? null) : null;
    for (const finding of findings) {
      const signature = hotShardSignature(finding.shardId);
      const eventId = eventIds?.get(signature);
      if (eventId === undefined) continue;
      const read =
        keys?.get(signature)?.detail ?? hotKeysUnavailable('the keys have not been read yet');
      details.set(signature, {
        eventId,
        captureAvailable: this.canCaptureMissingKeys(connectionId, read),
        shardId: finding.shardId,
        nodeAddr: finding.nodeAddr,
        slotCount: finding.slotCount,
        since: since?.get(signature) ?? sampledAt,
        sampledAt,
        cpu: finding.cpu,
        network: finding.network,
        topSlots: topSlots.get(finding.shardId) ?? [],
        ...read,
        advice: this.hotShardAdvice(
          connectionId,
          signature,
          slots.get(finding.shardId) ?? [],
          medianKeyCount,
        ),
        ...(rebalance?.has(signature) ? { rebalance: rebalance.get(signature)!.verdict } : {}),
      });
    }
    if (details.size > 0) this.hotShardDetails.set(connectionId, details);
    else this.hotShardDetails.delete(connectionId);
    for (const signature of [...(since?.keys() ?? [])]) {
      if (!eventIds?.has(signature)) since!.delete(signature);
    }
  }

  private adoptHotShardEvents(connectionId: string, open: StoredAnomalyEvent[]): void {
    const eventIds = this.hotShardEventIds.get(connectionId) ?? new Map<string, string>();
    const since = this.hotShardSince.get(connectionId) ?? new Map<string, number>();
    const tracked = new Set(eventIds.values());
    for (const event of [...open].sort((a, b) => b.timestamp - a.timestamp)) {
      if (tracked.has(event.id)) continue;
      const signature = event.dedupeKey;
      if (signature === undefined || eventIds.has(signature)) {
        this.closeLater(event.id);
        continue;
      }
      eventIds.set(signature, event.id);
      since.set(signature, event.timestamp);
    }
    if (eventIds.size > 0) this.hotShardEventIds.set(connectionId, eventIds);
    if (since.size > 0) this.hotShardSince.set(connectionId, since);
  }

  private reshardShardSnapshot(
    key: string,
    clusterKey: string,
    node: ClusterNode,
    info: Record<string, string>,
    cpuUtilization: number | null,
    timestamp: number,
  ): ReshardShardSnapshot {
    const migratingSlots = node.migratingSlots?.length ?? 0;
    const importingSlots = node.importingSlots?.length ?? 0;
    const stored = this.reshardSnapshot.get(key);
    const previous = stored?.shardId === node.id ? stored : undefined;
    const markerSignature = reshardMarkerSignature(
      node.migratingSlots ?? [],
      node.importingSlots ?? [],
    );
    const markerChangedAt =
      previous?.markerSignature === markerSignature ? previous.markerChangedAt : timestamp;
    const carriesMovingMarker =
      migratingSlots + importingSlots > 0 && !isMarkerStalled(markerChangedAt, timestamp);
    return {
      connectionId: connectionOfStateKey(key),
      clusterKey,
      shardId: node.id,
      migratingSlots,
      importingSlots,
      markerSignature,
      markerChangedAt,
      lastMarkerAt: carriesMovingMarker ? timestamp : (previous?.lastMarkerAt ?? null),
      opsPerSec: this.parseNumber(info.instantaneous_ops_per_sec) ?? 0,
      cpuUtilization,
      usedMemory: this.parseNumber(info.used_memory) ?? 0,
      writeP99Us:
        key === connectionOfStateKey(key)
          ? (previous?.writeP99Us ?? null)
          : this.freshNodeWriteP99(key, timestamp),
      timestamp,
    };
  }

  private reshardPeerSeenSince(connectionId: string, clusterKey: string, since: number): boolean {
    for (const [key, snapshot] of this.reshardSnapshot) {
      if (key !== connectionId && snapshot.clusterKey === clusterKey && snapshot.timestamp >= since) return true;
    }
    return false;
  }

  private reshardSnapshotKeysOf(connectionId: string): string[] {
    return [...this.reshardSnapshot.keys()].filter((key) => isTopologyStateKeyOf(key, connectionId));
  }

  private reshardNodeSnapshots(
    connectionId: string,
    clusterKey: string,
    timestamp: number,
    intervalMs: number,
  ): { fresh: [string, ReshardShardSnapshot][]; unread: Set<string>; missed: boolean } {
    const prefix = `${connectionId}@`;
    const fresh: [string, ReshardShardSnapshot][] = [];
    const unread = new Set<string>();
    let missed = false;
    for (const [key, snapshot] of this.reshardSnapshot) {
      if (!key.startsWith(prefix) || snapshot.clusterKey !== clusterKey) continue;
      const age = timestamp - snapshot.timestamp;
      if (age > RESHARD_MARKER_STALL_MS) continue;
      if (age > RESHARD_STALE_POLLS * this.reshardReadIntervalMs(key, intervalMs)) {
        unread.add(reshardSkewSignature(snapshot));
        continue;
      }
      if (this.reshardMissedReads.has(key)) {
        missed ||= snapshot.migratingSlots + snapshot.importingSlots > 0;
        unread.add(reshardSkewSignature(snapshot));
        continue;
      }
      fresh.push([key.slice(prefix.length), snapshot]);
    }
    return { fresh, unread, missed };
  }

  private recordNodeReshardSnapshot(
    ctx: ConnectionContext,
    key: string,
    self: ClusterNode | null,
    info: Record<string, string>,
    timestamp: number,
  ): void {
    if (!self) {
      this.reshardMissedReads.add(key);
      return;
    }
    this.reshardMissedReads.delete(key);
    const nodeAddr = key.slice(ctx.connectionId.length + 1);
    const adopted = this.takeAdoptedNodeReshardEvent(ctx.connectionId, nodeAddr);
    const clusterKey = this.connectionClusterKeys.get(ctx.connectionId);
    if (!clusterKey || !self.flags.includes('master')) {
      this.reshardSnapshot.delete(key);
      if (adopted) this.closeLater(adopted);
      return;
    }
    if (adopted) this.bindAdoptedReshardEvent(ctx.connectionId, self.id, adopted);
    this.reshardSnapshot.set(key, this.reshardShardSnapshot(key, clusterKey, self, info, null, timestamp));
  }

  private async detectTopologyDivergence(
    ctx: ConnectionContext,
    timestamp: number,
    nodes: ClusterNode[],
    shards: ClusterShard[] | undefined,
  ): Promise<void> {
    const settings = this.topologyDivergenceSettings;
    const clusterKey = this.connectionClusterKeys.get(ctx.connectionId);
    if (!settings.enabled || !clusterKey) return;
    const canDial = !!this.clusterDiscovery && this.dialsDataNodes(ctx.connectionId);
    const round = await this.topologyDivergence.poll({
      clusterKey,
      connectionId: ctx.connectionId,
      nodes: withConfiguredZones(
        withShardMetadata(nodes, shards),
        this.connectionRegistry.getNodeAvailabilityZones(ctx.connectionId),
      ),
      at: timestamp,
      intervalMs: this.divergenceIntervalMs(),
      earlyByMs: this.pollJitterMs(),
      nodesPerZone: settings.nodesPerZone,
      randomNodes: settings.randomNodes,
      canRead: canDial,
      leads: this.clusterIdentity?.isReader(ctx.connectionId) ?? false,
      readView: (node) => this.readTopologyView(ctx, node),
    });
    if (round) await this.judgeTopologyDivergence(ctx, timestamp, round, canDial);
  }

  private async readTopologyView(ctx: ConnectionContext, node: ClusterNode): Promise<ClusterNode[]> {
    const addr = node.address.split('@')[0];
    const client = await withTimeout(
      this.clusterDiscovery!.getNodeConnection(node.id, ctx.connectionId),
      AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
      `Connecting to ${addr} timed out`,
    );
    const socket: FanoutSocket = { stalled: false };
    try {
      const raw = await this.fanoutRead(
        socket,
        `${topologyStateKey(ctx.connectionId, addr)}#views`,
        AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
        `CLUSTER NODES to ${addr} timed out`,
        () => client.call('CLUSTER', 'NODES'),
      );
      return MetricsParser.parseClusterNodes(raw as string);
    } finally {
      if (socket.stalled) client.disconnect();
    }
  }

  private async judgeTopologyDivergence(
    ctx: ConnectionContext,
    timestamp: number,
    round: DivergenceRoundResult,
    canDial: boolean,
  ): Promise<void> {
    const { clusterKey } = round;
    const { minRounds } = this.topologyDivergenceSettings;
    this.claimTopologyDivergenceEvents(clusterKey, ctx.connectionId);

    const comparable = round.status === 'ok';
    const countsFailures = round.disagreements.some((d) => d.kind === 'failure_flags');
    const rule = {
      minRounds,
      minAgeMs: {
        failure_flags: countsFailures ? await this.clusterNodeTimeoutMs(ctx, clusterKey, timestamp) : 0,
        membership: TOPOLOGY_DIVERGENCE_MEMBERSHIP_MIN_AGE_MS,
      },
    };
    const { divergence: divergenceStore, partial: partialStore } = this.topologyEventStores;
    const eventIds = this.connectionClaims(divergenceStore.eventIds, ctx.connectionId, () => new Map<string, string>());
    const partialEventIds = this.connectionClaims(
      partialStore.eventIds,
      ctx.connectionId,
      () => new Map<string, string>(),
    );
    const partial = this.partialMembershipOf(round, [
      ...partialEventIds.keys(),
      ...(partialStore.closedByHand.get(ctx.connectionId) ?? []),
    ]);
    const settledSlots = this.topologyDivergenceSettledSlots.get(clusterKey);
    for (const key of partial.flatMap((finding) => finding.slotDisputeKeys)) {
      this.topologyDivergence.restart(clusterKey, key);
      settledSlots?.delete(key);
    }
    const unclaimed = unclaimedByPartialMembership(round.disagreements, partial);
    const confirmed = comparable
      ? await this.withoutMigratingSlots(
          ctx,
          round,
          confirmedDisagreements(unclaimed, round.at, rule),
          canDial,
        )
      : [];
    if (this.topologyDivergenceAnchors.get(clusterKey) !== ctx.connectionId) return;
    const groups = groupDivergences(confirmed);
    const counted = groupDivergences(unclaimed);
    const confirmedPartial = comparable ? partial.filter((finding) => finding.confirmed) : [];
    const openPartial = this.connectionClaims(
      this.partialMembershipOpen,
      clusterKey,
      () => new Map<string, OpenDivergence<PartialMembership>>(),
    );
    const silent = new Set(round.unanswered);
    const answered = new Set(round.observers.filter((nodeId) => !silent.has(nodeId)));
    const renamed = comparable ? renamedPartialMemberships(openPartial, partial, answered) : [];

    await this.settleTopologyEvents({
      ctx,
      timestamp,
      round,
      store: divergenceStore,
      open: this.connectionClaims(this.topologyDivergenceOpen, clusterKey, () => new Map<string, OpenDivergence>()),
      confirmed: groups,
      observed: counted,
      pendingSignatures: new Set(counted.map((group) => group.signature)),
      superseded: this.outrankedTopologyDivergences(groups, eventIds),
      metricType: MetricType.TOPOLOGY_DIVERGENCE,
      buildEvent: (group) => this.buildTopologyDivergenceEvent(ctx, timestamp, round, group),
      contextOf: (group) => this.nodeContext(ctx, this.topologyDivergenceNodeAddr(round, group)),
    });
    await this.settleTopologyEvents({
      ctx,
      timestamp,
      round,
      store: partialStore,
      open: openPartial,
      confirmed: confirmedPartial,
      observed: partial,
      pendingSignatures: new Set([
        ...partial.map((finding) => finding.signature),
        ...inheritedPartialMemberships(openPartial, partial),
      ]),
      superseded: renamed,
      metricType: MetricType.PARTIAL_MEMBERSHIP,
      buildEvent: (finding) => this.buildPartialMembershipEvent(ctx, timestamp, round, finding),
      contextOf: (finding) => this.nodeContext(ctx, finding.address || undefined),
    });

    const tracked = this.trackedTopologyEventIds();
    for (const eventId of [...this.topologyDivergenceEventOwners.keys()]) {
      if (tracked.has(eventId)) continue;
      this.topologyDivergenceEventOwners.delete(eventId);
      this.topologyDivergenceEventSeverity.delete(eventId);
      this.topologyDivergenceEventAt.delete(eventId);
    }
  }

  private async settleTopologyEvents<G extends { signature: string }>(params: {
    ctx: ConnectionContext;
    timestamp: number;
    round: DivergenceRoundResult;
    store: TopologyEventStore;
    open: Map<string, OpenDivergence<G>>;
    confirmed: G[];
    observed?: G[];
    pendingSignatures: ReadonlySet<string>;
    superseded: string[];
    metricType: MetricType;
    buildEvent: (finding: G) => AnomalyEvent;
    contextOf: (finding: G) => ConnectionContext;
  }): Promise<void> {
    const { ctx, timestamp, round, store, open, confirmed, metricType, buildEvent, contextOf } = params;
    const eventIds = this.connectionClaims(store.eventIds, ctx.connectionId, () => new Map<string, string>());
    await this.closeTopologyEventsNow(store, ctx.connectionId, params.superseded);
    const kept = settleOpenDivergences({
      open,
      openSignatures: [...eventIds.keys()],
      confirmed,
      pendingSignatures: params.pendingSignatures,
      comparable: round.status === 'ok',
      at: round.at,
      minRounds: this.topologyDivergenceSettings.minRounds,
    });
    await this.applyTopologyPersistenceGate({
      ctx,
      timestamp,
      findings: confirmed,
      signatureOf: (finding) => finding.signature,
      firstSeenByConn: store.firstSeen,
      activeByConn: store.active,
      minPersistMs: 0,
      buildEvent,
      eventIdsByConn: store.eventIds,
      metricType,
      preserveSignature: (signature) => kept.has(signature),
      contextOf,
      ownerOf: (eventId) => this.topologyDivergenceEventOwners.get(eventId),
    });
    for (const finding of confirmed) {
      if (eventIds.has(finding.signature) && !open.get(finding.signature)?.group) {
        open.set(finding.signature, { group: finding, confirmedAt: round.at, lastCountedAt: round.at, clean: 0 });
      }
    }
    for (const finding of params.observed ?? []) {
      const entry = open.get(finding.signature);
      if (entry && !entry.group && eventIds.has(finding.signature)) entry.observed = finding;
    }
    const closedByHand = store.closedByHand.get(ctx.connectionId) ?? new Set<string>();
    const shown = new Set((params.observed ?? confirmed).map((finding) => finding.signature));
    for (const signature of [...closedByHand]) {
      const gone = round.status === 'ok' && !shown.has(signature);
      if (gone || eventIds.has(signature)) closedByHand.delete(signature);
    }
  }

  private trackedTopologyEventIds(): Set<string> {
    return new Set(
      this.allTopologyEventStores.flatMap((store) => [...store.eventIds.values()].flatMap((ids) => [...ids.values()])),
    );
  }

  private partialMembershipOf(round: DivergenceRoundResult, openSignatures: string[]): PartialMembership[] {
    const { clusterKey } = round;
    const previous = this.partialMembershipRounds.get(clusterKey);
    if (round.status !== 'ok') {
      const tracked = new Set(round.disagreements.map((disagreement) => disagreement.key));
      const stillTracked = (finding: PartialMembership) => finding.disagreementKeys.some((key) => tracked.has(key));
      const held = (previous?.found ?? []).filter(stillTracked);
      this.partialMembershipRounds.set(clusterKey, { found: held, sides: previous?.sides ?? new Map() });
      return held;
    }
    const found = this.partiallyKnownNodesOf(round, openSignatures);
    const sides = membershipSides(round.disagreements, found, round.at, previous?.sides);
    const switched = [...sides].filter(([key, side]) => (previous?.sides.get(key) ?? side) !== side);
    this.topologyDivergence.recount(
      round,
      switched.map(([key]) => key),
    );
    const counted = switched.length > 0 ? this.partiallyKnownNodesOf(round, openSignatures) : found;
    this.partialMembershipRounds.set(clusterKey, { found: counted, sides });
    return counted;
  }

  private partiallyKnownNodesOf(round: DivergenceRoundResult, openSignatures: string[]): PartialMembership[] {
    const openNodeIds = openSignatures
      .map(partialMembershipNodeId)
      .filter((nodeId): nodeId is string => nodeId !== null);
    return partiallyKnownNodes({
      disagreements: round.disagreements,
      sightings: round.sightings,
      nodes: round.nodes,
      selves: round.selves,
      at: round.at,
      minRounds: this.topologyDivergenceSettings.minRounds,
      openNodeIds: new Set(openNodeIds),
    });
  }

  private outrankedTopologyDivergences(groups: DivergenceGroup[], eventIds: ReadonlyMap<string, string>): string[] {
    return groups
      .filter((group) => {
        const eventId = eventIds.get(group.signature);
        const raised = eventId ? this.topologyDivergenceEventSeverity.get(eventId) : undefined;
        return !!raised && outranksSeverity(divergenceSeverity(group), raised);
      })
      .map((group) => group.signature);
  }

  private async closeTopologyEventsNow(
    store: TopologyEventStore,
    connectionId: string,
    signatures: string[],
  ): Promise<void> {
    const eventIds = store.eventIds.get(connectionId);
    for (const signature of signatures) {
      const eventId = eventIds?.get(signature);
      if (!eventIds || !eventId) continue;
      eventIds.delete(signature);
      store.active.get(connectionId)?.delete(signature);
      try {
        await this.resolveAnomalyOutcome(eventId);
      } catch {
        this.closeLater(eventId);
      }
    }
  }

  private claimTopologyDivergenceEvents(clusterKey: string, connectionId: string): void {
    const previous = this.topologyDivergenceAnchors.get(clusterKey);
    this.topologyDivergenceAnchors.set(clusterKey, connectionId);
    const holders = new Set<string>(previous ? [previous] : []);
    for (const [peer, peerKey] of this.connectionClusterKeys) {
      if (peerKey !== clusterKey) continue;
      if (this.allTopologyEventStores.some((store) => store.eventIds.has(peer))) holders.add(peer);
    }
    holders.delete(connectionId);

    for (const holder of holders) {
      for (const store of this.allTopologyEventStores) this.moveTopologyEvents(store, holder, connectionId);
    }
  }

  private moveTopologyEvents(store: TopologyEventStore, from: string, to: string): void {
    const firstSeen = store.firstSeen.get(from);
    const active = store.active.get(from);
    const eventIds = store.eventIds.get(from);
    const closedByHand = store.closedByHand.get(from);
    store.firstSeen.delete(from);
    store.active.delete(from);
    store.eventIds.delete(from);
    store.closedByHand.delete(from);
    if (firstSeen) {
      const mine = this.connectionClaims(store.firstSeen, to, () => new Map<string, number>());
      for (const [signature, at] of firstSeen) {
        if (!mine.has(signature)) mine.set(signature, at);
      }
    }
    if (active) {
      const mine = this.connectionClaims(store.active, to, () => new Set<string>());
      for (const signature of active) mine.add(signature);
    }
    if (closedByHand) {
      const mine = this.connectionClaims(store.closedByHand, to, () => new Set<string>());
      for (const signature of closedByHand) mine.add(signature);
    }
    if (eventIds) {
      const mine = this.connectionClaims(store.eventIds, to, () => new Map<string, string>());
      for (const [signature, eventId] of eventIds) {
        if (mine.has(signature)) this.closeLater(eventId);
        else mine.set(signature, eventId);
      }
    }
  }

  private async clusterNodeTimeoutMs(
    ctx: ConnectionContext,
    clusterKey: string,
    timestamp: number,
  ): Promise<number> {
    const cached = this.topologyDivergenceNodeTimeouts.get(clusterKey);
    if (cached && timestamp - cached.readAt < TOPOLOGY_DIVERGENCE_NODE_TIMEOUT_REFRESH_MS) return cached.ms;
    const ms = await withTimeout(
      ctx.client.getConfigValues('cluster-node-timeout'),
      this.infoTimeoutMs,
      'CONFIG GET cluster-node-timeout timed out',
    )
      .then((config) => Number(config?.['cluster-node-timeout']))
      .then((value) => (Number.isFinite(value) && value > 0 ? value : undefined))
      .catch(() => undefined);
    const known = ms ?? cached?.ms ?? TOPOLOGY_DIVERGENCE_NODE_TIMEOUT_FALLBACK_MS;
    this.topologyDivergenceNodeTimeouts.set(clusterKey, { ms: known, readAt: timestamp });
    return known;
  }

  private async withoutMigratingSlots(
    ctx: ConnectionContext,
    round: DivergenceRoundResult,
    confirmed: TrackedDisagreement[],
    canDial: boolean,
  ): Promise<TrackedDisagreement[]> {
    const settled = this.connectionClaims(
      this.topologyDivergenceSettledSlots,
      round.clusterKey,
      () => new Set<string>(),
    );
    const counted = new Set(round.disagreements.map((d) => d.key));
    for (const key of [...settled]) {
      if (!counted.has(key)) settled.delete(key);
    }
    const unchecked = confirmed.filter((d) => d.kind === 'slot_owner' && !settled.has(d.key));
    if (unchecked.length === 0) return confirmed;

    const due = unchecked.slice(0, TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS);
    const waiting = new Set(unchecked.slice(TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS).map((d) => d.key));
    const ownerIds = [...new Set(due.flatMap((d) => d.subjectIds.slice(0, 2)))];
    const owners = new Map(
      await Promise.all(
        ownerIds.map(async (id) => [id, await this.readSlotOwnerMigrations(ctx, round, id, canDial)] as const),
      ),
    );
    for (const dispute of due) {
      const migrating = dispute.subjectIds.slice(0, 2).some((id) => {
        const owner = owners.get(id);
        return owner ? migrationTouchesSlots(dispute.slots ?? [], owner.self, owner.jobs) : false;
      });
      if (!migrating) {
        settled.add(dispute.key);
        continue;
      }
      waiting.add(dispute.key);
      this.topologyDivergence.restart(round.clusterKey, dispute.key);
    }
    return confirmed.filter((d) => !waiting.has(d.key));
  }

  private async readSlotOwnerMigrations(
    ctx: ConnectionContext,
    round: DivergenceRoundResult,
    ownerId: string,
    canDial: boolean,
  ): Promise<{ self: ClusterNode | null; jobs: Record<string, string>[] }> {
    const seen = round.selves.get(ownerId) ?? null;
    const node = round.nodes.get(ownerId);
    if (!canDial || !node) return { self: seen, jobs: [] };
    const addr = node.address.split('@')[0];
    const stateKey = topologyStateKey(ctx.connectionId, addr);
    const timeoutMs = AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
    try {
      const client = await withTimeout(
        this.clusterDiscovery!.getNodeConnection(ownerId, ctx.connectionId),
        timeoutMs,
        `Connecting to ${addr} timed out`,
      );
      const socket: FanoutSocket = { stalled: false };
      try {
        const [self, jobs] = await Promise.all([
          seen ??
            this.fanoutRead(socket, `${stateKey}#owner`, timeoutMs, `CLUSTER NODES to ${addr} timed out`, () =>
              client.call('CLUSTER', 'NODES'),
            ).then(
              (raw) =>
                MetricsParser.parseClusterNodes(raw as string).find((n) => n.flags.includes('myself')) ?? null,
            ),
          this.fanoutRead(
            socket,
            `${stateKey}#migrations`,
            timeoutMs,
            `CLUSTER GETSLOTMIGRATIONS to ${addr} timed out`,
            () => client.call('CLUSTER', 'GETSLOTMIGRATIONS'),
          ).then(parseSlotMigrationJobs, () => []),
        ]);
        return { self, jobs };
      } finally {
        if (socket.stalled) client.disconnect();
      }
    } catch {
      return { self: seen, jobs: [] };
    }
  }

  private topologyDivergenceNodeAddr(round: DivergenceRoundResult, group: DivergenceGroup): string | undefined {
    if (group.dissent.length !== 1) return undefined;
    return toDivergenceNode(group.dissent[0], round.nodes).address || undefined;
  }

  private buildTopologyDivergenceEvent(
    ctx: ConnectionContext,
    timestamp: number,
    round: DivergenceRoundResult,
    group: DivergenceGroup,
  ): AnomalyEvent {
    const nodeAddr = this.topologyDivergenceNodeAddr(round, group);
    const id = randomUUID();
    const severity = divergenceSeverity(group);
    this.topologyDivergenceEventOwners.set(id, ctx.connectionId);
    this.topologyDivergenceEventSeverity.set(id, severity);
    this.topologyDivergenceEventAt.set(id, timestamp);
    return {
      id,
      timestamp,
      metricType: MetricType.TOPOLOGY_DIVERGENCE,
      anomalyType: AnomalyType.SPIKE,
      severity,
      value: group.disagreements.length,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: this.topologyDivergenceSettings.minRounds,
      message: divergenceMessage(group, round.nodes, round.at),
      resolved: false,
      connectionId: ctx.connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
      dedupeKey: group.signature,
    };
  }

  private buildPartialMembershipEvent(
    ctx: ConnectionContext,
    timestamp: number,
    round: DivergenceRoundResult,
    finding: PartialMembership,
  ): AnomalyEvent {
    const id = randomUUID();
    this.topologyDivergenceEventOwners.set(id, ctx.connectionId);
    this.topologyDivergenceEventAt.set(id, timestamp);
    const event: AnomalyEvent = {
      id,
      timestamp,
      metricType: MetricType.PARTIAL_MEMBERSHIP,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: finding.brokenPeers,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: this.topologyDivergenceSettings.minRounds,
      message: partialMembershipMessage(finding, round.at),
      resolved: false,
      connectionId: ctx.connectionId,
      ...(finding.address ? { nodeAddr: finding.address } : {}),
      dedupeKey: finding.signature,
    };
    const inOwnView = this.nodeInClusterView(event, ctx.connectionId);
    if (finding.address && inOwnView?.nodeId !== finding.nodeId) {
      event.node = this.partlyJoinedNodeOf(round, finding);
    }
    return event;
  }

  private partlyJoinedNodeOf(round: DivergenceRoundResult, finding: PartialMembership): ClusterNodeRef {
    const seen = round.selves.get(finding.nodeId) ?? round.nodes.get(finding.nodeId);
    const known = seen ? toClusterNodeRef(seen) : { role: 'unknown' as const };
    return { ...known, nodeId: finding.nodeId, address: finding.address };
  }

  private adoptTopologyDivergenceEvents(
    connectionId: string,
    open: StoredAnomalyEvent[],
    store: TopologyEventStore,
  ): void {
    const eventIds = store.eventIds.get(connectionId) ?? new Map<string, string>();
    const tracked = new Set(eventIds.values());
    for (const event of [...open].sort((a, b) => b.timestamp - a.timestamp)) {
      if (tracked.has(event.id)) continue;
      const signature = event.dedupeKey;
      if (signature === undefined || eventIds.has(signature)) {
        this.closeLater(event.id);
        continue;
      }
      eventIds.set(signature, event.id);
      this.topologyDivergenceEventOwners.set(event.id, connectionId);
      this.topologyDivergenceEventSeverity.set(event.id, event.severity as AnomalySeverity);
      this.topologyDivergenceEventAt.set(event.id, event.timestamp);
    }
    if (eventIds.size > 0) store.eventIds.set(connectionId, eventIds);
  }

  private forgetTopologyDivergence(connectionId: string): void {
    this.topologyDivergence.forgetConnection(connectionId);
    for (const store of this.allTopologyEventStores) {
      store.firstSeen.delete(connectionId);
      store.active.delete(connectionId);
      store.eventIds.delete(connectionId);
      store.closedByHand.delete(connectionId);
    }
    const tracked = this.trackedTopologyEventIds();
    for (const [eventId, owner] of [...this.topologyDivergenceEventOwners]) {
      if (owner !== connectionId || tracked.has(eventId)) continue;
      this.topologyDivergenceEventOwners.delete(eventId);
      this.topologyDivergenceEventSeverity.delete(eventId);
      this.topologyDivergenceEventAt.delete(eventId);
    }
    const watched = new Set(this.connectionClusterKeys.values());
    for (const [clusterKey, anchor] of [...this.topologyDivergenceAnchors]) {
      if (anchor === connectionId) this.topologyDivergenceAnchors.delete(clusterKey);
      if (watched.has(clusterKey)) continue;
      this.topologyDivergenceAnchors.delete(clusterKey);
      this.topologyDivergenceOpen.delete(clusterKey);
      this.partialMembershipOpen.delete(clusterKey);
      this.partialMembershipRounds.delete(clusterKey);
      this.topologyDivergenceNodeTimeouts.delete(clusterKey);
      this.topologyDivergenceSettledSlots.delete(clusterKey);
      this.topologyDivergence.forgetCluster(clusterKey);
    }
  }

  private nodeContext(ctx: ConnectionContext, nodeAddr: string | undefined): ConnectionContext {
    const target = nodeAddr ? splitHostPort(nodeAddr) : null;
    return target
      ? { ...ctx, connectionName: `${ctx.connectionName} (${nodeAddr})`, host: target.host, port: target.port }
      : ctx;
  }

  private cachedNodeSelf(
    connectionId: string,
    key: string,
    nodeId: string,
    timestamp: number,
  ): ClusterNode | null {
    const cached = this.reshardNodeSelves.get(key);
    if (!cached || cached.self.id !== nodeId) return null;
    if (movesSlots(cached.self)) return null;
    const intervalMs = this.getIntervalMs();
    if (timestamp - cached.readAt >= RESHARD_QUIET_POLLS * this.nodeReadIntervalMs(connectionId, key)) return null;
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    const entries = clusterKey ? this.freshReshardEntries(clusterKey, timestamp, intervalMs) : [];
    return this.isReshardActiveAmong(entries, timestamp, intervalMs) ? null : cached.self;
  }

  private sampledNodeSelf(
    connectionId: string,
    key: string,
    nodeId: string,
    timestamp: number,
  ): ClusterNode | null {
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    const round = clusterKey ? this.topologyDivergence.lastRound(clusterKey) : undefined;
    const self = round?.selves.get(nodeId);
    if (!round || !self || timestamp - round.at >= this.getIntervalMs()) return null;
    this.reshardNodeSelves.set(key, { self, readAt: round.at });
    return self;
  }

  private async readNodeSelf(
    client: { call(...args: string[]): Promise<unknown> },
    socket: FanoutSocket,
    addr: string,
    stateKey: string,
  ): Promise<ClusterNode | null> {
    try {
      const raw = await this.fanoutRead(
        socket,
        `${stateKey}#nodes`,
        AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
        `CLUSTER NODES to ${addr} timed out`,
        () => client.call('CLUSTER', 'NODES'),
      );
      const self = MetricsParser.parseClusterNodes(raw as string).find((n) => n.flags.includes('myself')) ?? null;
      if (self) this.reshardNodeSelves.set(stateKey, { self, readAt: Date.now() });
      return self;
    } catch {
      return null;
    }
  }

  private reshardReadIntervalMs(key: string, intervalMs: number, readsAhead = false): number {
    const connectionId = connectionOfStateKey(key);
    const readPolls =
      key !== connectionId
        ? this.nodeReadPolls(connectionId, key)
        : readsAhead
          ? this.ownReadAheadPolls(connectionId, intervalMs)
          : this.ownTopologyReadPolls(connectionId, false, intervalMs);
    return intervalMs * readPolls;
  }

  private freshReshardEntries(
    clusterKey: string,
    timestamp: number,
    intervalMs: number,
  ): [string, ReshardShardSnapshot][] {
    const shards = new Map<string, [string, ReshardShardSnapshot]>();
    for (const [key, snapshot] of this.reshardSnapshot) {
      if (snapshot.clusterKey !== clusterKey) continue;
      const readEveryMs = this.reshardReadIntervalMs(key, intervalMs);
      if (timestamp - snapshot.timestamp > RESHARD_STALE_POLLS * readEveryMs) continue;
      shards.set(snapshot.shardId, [key, snapshot]);
    }
    return [...shards.values()];
  }

  private isReshardActiveAmong(
    entries: [string, ReshardShardSnapshot][],
    timestamp: number,
    intervalMs: number,
  ): boolean {
    return entries.some(([key, shard]) => {
      const readEveryMs = this.reshardReadIntervalMs(key, intervalMs, true);
      return isReshardActive([shard], timestamp, RESHARD_QUIET_POLLS * readEveryMs);
    });
  }

  private async readNodeWriteP99(
    client: { info(section: string): Promise<string> },
    socket: FanoutSocket,
    key: string,
    addr: string,
    timestamp: number,
  ): Promise<{ readAt: number; value: number | null } | null> {
    if (timestamp - (this.reshardWriteP99.get(key)?.readAt ?? -Infinity) < AnomalyService.RESHARD_P99_REFRESH_MS) {
      return null;
    }
    try {
      const raw = await this.fanoutRead(
        socket,
        `${key}#latency`,
        AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
        `INFO latencystats to ${addr} timed out`,
        () => client.info('latencystats'),
      );
      const parsed = InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>;
      const writes = parseLatencyStatsSection(parsed.latencystats ?? parsed.Latencystats)
        .filter((row) => isWriteCommand(row.command))
        .map((row) => row.p99Us);
      return { readAt: timestamp, value: writes.length > 0 ? Math.max(...writes) : null };
    } catch (err) {
      this.logger.debug(`Write P99 read failed for ${addr}: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  private freshNodeWriteP99(key: string, timestamp: number): number | null {
    const cached = this.reshardWriteP99.get(key);
    if (!cached || timestamp - cached.readAt > AnomalyService.RESHARD_P99_LOOKBACK_MS) return null;
    return cached.value;
  }

  private forgetNodeWriteP99(connectionId: string, keep: Set<string> = new Set()): void {
    for (const key of [...this.reshardWriteP99.keys()]) {
      if (key !== connectionId && isTopologyStateKeyOf(key, connectionId) && !keep.has(key)) {
        this.reshardWriteP99.delete(key);
      }
    }
  }

  private async latestWriteP99(connectionId: string, timestamp: number): Promise<number | null> {
    const cached = this.reshardWriteP99.get(connectionId);
    if (cached && timestamp - cached.readAt < AnomalyService.RESHARD_P99_REFRESH_MS) {
      return cached.value;
    }
    let value: number | null = null;
    try {
      const rows = await this.storage.getLatencyStatsHistory({
        connectionId,
        startTime: timestamp - AnomalyService.RESHARD_P99_LOOKBACK_MS,
        endTime: timestamp,
        limit: 1,
      });
      const writes = rows.filter((row) => isWriteCommand(row.command)).map((row) => row.p99Us);
      value = writes.length > 0 ? Math.max(...writes) : null;
    } catch (err) {
      this.logger.debug(
        `Write P99 read failed for ${connectionId}: ${err instanceof Error ? err.message : err}`,
      );
    }
    this.reshardWriteP99.set(connectionId, { readAt: timestamp, value });
    return value;
  }

  private buildReshardSkewEvent(
    ctx: ConnectionContext,
    timestamp: number,
    finding: ReshardSkewFinding,
    nodeAddr?: string,
  ): AnomalyEvent {
    const worst = finding.deviations.reduce((a, b) => (b.ratio > a.ratio ? b : a));
    const deviations = finding.deviations
      .map((d) => `${d.metric} ${d.ratio.toFixed(1)}x the median`)
      .join(', ');
    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.RESHARD_SHARD_SKEW,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: worst.ratio,
      baseline: 1,
      zScore: 0,
      stdDev: 0,
      threshold: worst.threshold,
      message:
        `Reshard pressure on shard ${finding.shardId.substring(0, 8)}${nodeAddr ? ` at ${nodeAddr}` : ''} (${finding.role}): ` +
        `${deviations} of the cluster's primaries during an active reshard`,
      resolved: false,
      connectionId: ctx.connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
      ...(isReshardPressure(finding) ? { syntheticPattern: AnomalyPattern.RESHARD_PRESSURE } : {}),
    };
  }

  /**
   * Detects a replica orphaned by a lost/replaced primary that never re-attaches
   * (valkey-io/valkey#2090) from this connection's `CLUSTER NODES` view. Emits a
   * WARNING once the orphaned pair has persisted past the failover grace window,
   * dedupes per (replica, primary) pair, and clears state on recovery so a
   * resolved-then-recurring stuck replica alerts again.
   */
  private async detectStuckReplicas(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
  ): Promise<void> {
    try {
      await this.applyTopologyPersistenceGate({
        ctx,
        timestamp,
        findings: detectStuckReplicas(nodes),
        signatureOf: stuckReplicaSignature,
        scope,
        firstSeenByConn: this.stuckReplicaFirstSeen,
        activeByConn: this.activeStuckReplicas,
        minPersistMs: AnomalyService.STUCK_REPLICA_MIN_PERSIST_MS,
        buildEvent: (s, signature) => {
          const primaryLabel =
            s.reason === 'primary_unknown'
              ? `unknown primary ${s.primaryId.substring(0, 8)} (absent from the cluster view)`
              : `failed primary ${s.primaryId.substring(0, 8)} at ${s.primaryAddress}`;
          return {
            id: randomUUID(),
            timestamp,
            metricType: MetricType.CLUSTER_TOPOLOGY,
            anomalyType: AnomalyType.SPIKE,
            severity: AnomalySeverity.WARNING,
            value: 1,
            baseline: 0,
            zScore: 0,
            stdDev: 0,
            threshold: 0,
            message:
              `WARNING: Replica ${this.clientAddress(s.replicaAddress)} (${s.replicaId.substring(0, 8)}) is stuck replicating a ` +
              `${primaryLabel} and has not re-attached to a live primary (valkey#2090). ` +
              `If a replacement node took over this shard, run ` +
              `\`CLUSTER REPLICATE <new-primary-id>\` on ${this.clientAddress(s.replicaAddress)} to recover.`,
            resolved: false,
            connectionId: ctx.connectionId,
            nodeSubject: { nodeId: s.replicaId, address: s.replicaAddress },
          };
        },
      });
    } catch (stuckErr) {
      this.logger.debug(
        `Failed to check stuck replicas for ${ctx.connectionName}: ${stuckErr instanceof Error ? stuckErr.message : stuckErr}`,
      );
    }
  }

  /**
   * Full-resync failure loop (valkey-io/valkey#1836): the polled replica's
   * master link held down through repeated full-sync attempts that never
   * complete. The pure evaluator owns the window/cycle discipline (so a normal
   * first sync of a large dataset stays silent) and the emit-retry contract:
   * the finding is re-produced until acknowledged.
   */
  private async detectResyncLoop(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
  ): Promise<void> {
    const state = this.resyncLoopState.get(ctx.connectionId) ?? createResyncLoopState();
    this.resyncLoopState.set(ctx.connectionId, state);

    const finding = evaluateResyncLoop(state, {
      role: info.role ?? '',
      masterLinkStatus: info.master_link_status ?? null,
      masterLinkDownSinceSeconds: this.parseNumber(info.master_link_down_since_seconds),
      masterSyncInProgress: info.master_sync_in_progress === '1',
      timestamp,
    });
    if (finding === null) return;

    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.RESYNC_LOOP,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: finding.failedCycles,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: RESYNC_LOOP_MIN_CYCLES,
      message: finding.message,
      resolved: false,
      connectionId: ctx.connectionId,
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    await this.addLatchedAnomaly(event, ctx, ctx.connectionId, resyncLoopRearm(state));
    acknowledgeResyncLoopFinding(state);
  }

  /**
   * How long the same orphaned-slot set must persist before alerting. The
   * in-flight migrating/importing markers already exclude an observed reshard;
   * this gate additionally covers a reshard whose transient markers fell
   * between two polls. Genuine valkey#539 orphans persist indefinitely.
   */
  private static readonly ORPHANED_SLOT_KEYS_MIN_PERSIST_MS = 30_000;

  /**
   * Minimum wall-clock spacing between orphaned-slot probes. The probe costs
   * two DBSIZEs plus a CLUSTER SLOT-STATS whose reply carries every one of the
   * node's slots, and ANOMALY_POLL_INTERVAL_MS defaults to 1s — far too often
   * for a leak that, once a persistence file has been loaded, is permanent.
   * Spaced at half the persistence window so two probes still bracket it.
   */
  private static readonly ORPHANED_SLOT_KEYS_PROBE_INTERVAL_MS = 15_000;

  /**
   * Orphaned keys in unowned cluster slots (valkey-io/valkey#539): after
   * loading a persistence file that predates a slot migration (or a warm-up
   * from a shared RDB), a node holds keys in slots it does not own — routed
   * clients can never reach them, yet they count in dbsize and hold memory.
   * Reads CLUSTER SLOT-STATS (capability-gated) plus DBSIZE for corroboration
   * against the node's own slot ownership from the already-fetched topology.
   * A failed SLOT-STATS read is an observation gap: the poll is skipped
   * WITHOUT resolving active findings, so a probe blip cannot flap the alert.
   */
  private async detectOrphanedSlotKeys(
    ctx: ConnectionContext,
    timestamp: number,
    nodes: ClusterNode[],
  ): Promise<void> {
    try {
      const self = nodes.find((node) => {
        return node.flags.includes('myself');
      });
      const isClusterPrimary = self !== undefined && self.flags.includes('master');
      if (self === undefined || isClusterPrimary === false) {
        return;
      }
      if (ctx.client.getCapabilities().hasClusterSlotStats === false) {
        return;
      }
      // A slot import in flight is an OBSERVATION GAP, not a clean poll:
      // arriving keys inflate dbsize before their slot is assigned/reported,
      // so leak and reshard traffic are indistinguishable. Skip WITHOUT
      // touching the persistence gate (same contract as a failed SLOT-STATS
      // read) so a brief import neither resets the 30s clock nor resolves an
      // already-alerted leak into a post-import duplicate WARNING.
      if ((self.importingSlots ?? []).length > 0) {
        return;
      }

      // Throttled like every other gap above: a skipped poll must NOT reach
      // the persistence gate, or the cheap polls between probes would read as
      // recovery and flap an alerted leak.
      const lastProbe = this.orphanedSlotLastProbe.get(ctx.connectionId);
      const dueForProbe =
        lastProbe === undefined ||
        timestamp - lastProbe >= AnomalyService.ORPHANED_SLOT_KEYS_PROBE_INTERVAL_MS;
      if (dueForProbe === false) {
        return;
      }
      this.orphanedSlotLastProbe.set(ctx.connectionId, timestamp);

      // DBSIZE is read on BOTH sides of SLOT-STATS and the LOWER value is used.
      // The two commands are separate round trips, so the keyspace moves
      // between them; a single read before SLOT-STATS is biased positive by
      // deletes (a key counted by DBSIZE but expired before the stats read
      // reads as leaked), which on a high-churn TTL cache recurs every poll and
      // would sail through the persistence gate. The low-water mark makes the
      // surplus at most the true leak for any monotone change in the keyspace.
      // A failed read is an OBSERVATION GAP like the import/SLOT-STATS cases:
      // with no dbsize there is no signal at all, so running the gate would
      // read the blind poll as recovery.
      let dbsizeBefore: number;
      try {
        dbsizeBefore = await ctx.client.getDbSize();
      } catch (dbsizeErr) {
        this.logger.debug(
          `DBSIZE failed for ${ctx.connectionName}: ${dbsizeErr instanceof Error ? dbsizeErr.message : dbsizeErr}`,
        );
        return;
      }

      let slotStats: SlotStats;
      try {
        slotStats = await ctx.client.getClusterSlotStats('key-count', 16384);
      } catch (statsErr) {
        this.logger.debug(
          `CLUSTER SLOT-STATS failed for ${ctx.connectionName}: ${statsErr instanceof Error ? statsErr.message : statsErr}`,
        );
        return;
      }

      let dbsizeAfter: number;
      try {
        dbsizeAfter = await ctx.client.getDbSize();
      } catch (dbsizeErr) {
        this.logger.debug(
          `DBSIZE re-read failed for ${ctx.connectionName}: ${dbsizeErr instanceof Error ? dbsizeErr.message : dbsizeErr}`,
        );
        return;
      }

      const finding = detectOrphanedSlotKeys({
        clusterEnabled: true,
        isClusterPrimary,
        importingSlots: (self.importingSlots ?? []).map((entry) => {
          return entry.slot;
        }),
        slotStats,
        dbsize: Math.min(dbsizeBefore, dbsizeAfter),
      });

      await this.applyTopologyPersistenceGate<OrphanedSlotKeysFinding>({
        ctx,
        timestamp,
        findings: finding !== null ? [finding] : [],
        signatureOf: orphanedSlotKeysSignature,
        firstSeenByConn: this.orphanedSlotFirstSeen,
        activeByConn: this.activeOrphanedSlots,
        minPersistMs: AnomalyService.ORPHANED_SLOT_KEYS_MIN_PERSIST_MS,
        metricType: MetricType.ORPHANED_SLOT_KEYS,
        buildEvent: (f, signature) => {
          const evidence =
            `dbsize persistently exceeds every key CLUSTER SLOT-STATS can account for by ` +
            `${f.totalOrphanedKeys} keys (SLOT-STATS only reports slots assigned to the node, ` +
            `so leaked slots are invisible to it — locate them with CLUSTER COUNTKEYSINSLOT ` +
            `on slots outside this node's ranges).`;
          return {
            id: randomUUID(),
            timestamp,
            metricType: MetricType.ORPHANED_SLOT_KEYS,
            anomalyType: AnomalyType.SPIKE,
            severity: AnomalySeverity.WARNING,
            value: f.totalOrphanedKeys,
            baseline: 0,
            zScore: 0,
            stdDev: 0,
            threshold: 0,
            message:
              `WARNING: ${f.totalOrphanedKeys} keys live in hash slots this node does NOT own: ` +
              `${evidence} They were loaded from a persistence file scoped wider than the ` +
              `node's current slot ownership (valkey#539) — clients are routed to the slots' ` +
              `actual owners, so these keys are unreachable and only consume memory. ` +
              `Remediation: delete the keys in unowned slots (or reload from a correctly scoped ` +
              `persistence file); until upstream ships automatic cleanup they will never expire ` +
              `from routing.`,
            resolved: false,
            connectionId: ctx.connectionId,
          };
        },
      });
    } catch (orphanErr) {
      this.logger.debug(
        `Failed to check orphaned slot keys for ${ctx.connectionName}: ${orphanErr instanceof Error ? orphanErr.message : orphanErr}`,
      );
    }
  }

  /**
   * How long a hostname-staleness finding (valkey#304) must persist before it
   * is alerted, to exclude the transient gossip-convergence window of a
   * normal node join/restart or a `cluster-announce-hostname` rollout. A
   * healthy convergence settles within roughly a cluster-node-timeout; a
   * genuinely stuck/inconsistent node stays that way indefinitely.
   */
  private static readonly HOSTNAME_STALENESS_MIN_PERSIST_MS = 30_000;

  /**
   * Detects hostname info that is missing (while peers have one) or
   * inconsistent between `CLUSTER NODES` and `CLUSTER SHARDS` for the same
   * node (valkey-io/valkey#304). This typically self-heals once gossip
   * converges — TLS-SNI clients and hostname-keyed routing can fail in the
   * meantime — so we emit a WARNING only once the condition has persisted
   * past the convergence grace window, deduped per (node, reason), and
   * cleared on recovery so a resolved-then-recurring case alerts again.
   */
  private async detectHostnameStaleness(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
    shards: ClusterShard[] | undefined,
  ): Promise<void> {
    try {
      await this.applyTopologyPersistenceGate({
        ctx,
        timestamp,
        findings: detectHostnameStaleness(nodes, shards),
        signatureOf: hostnameStalenessSignature,
        scope,
        firstSeenByConn: this.hostnameStalenessFirstSeen,
        activeByConn: this.activeHostnameStaleness,
        minPersistMs: AnomalyService.HOSTNAME_STALENESS_MIN_PERSIST_MS,
        buildEvent: (f, signature) => {
          const addr = this.clientAddress(f.address);
          const message =
            f.reason === 'missing_hostname'
              ? `WARNING: Node ${addr} (${f.nodeId.substring(0, 8)}) has no announced hostname while other ` +
                `nodes in the cluster view do — hostname gossip has not converged for this node ` +
                `(valkey#304). TLS-SNI clients or hostname-keyed routing against this node may fail ` +
                `until it propagates. This usually self-heals; investigate if it persists.`
              : `WARNING: Node ${addr} (${f.nodeId.substring(0, 8)}) reports a different hostname in ` +
                `CLUSTER NODES (${f.nodesHostname}) than in CLUSTER SHARDS (${f.shardsHostname}) — the two ` +
                `views disagree about this node's hostname (valkey#304). TLS-SNI clients or hostname-keyed ` +
                `routing may hit the wrong endpoint until this converges. This usually self-heals; ` +
                `investigate if it persists.`;
          return {
            id: randomUUID(),
            timestamp,
            metricType: MetricType.HOSTNAME_STALENESS,
            anomalyType: AnomalyType.SPIKE,
            severity: AnomalySeverity.WARNING,
            value: 1,
            baseline: 0,
            zScore: 0,
            stdDev: 0,
            threshold: 0,
            message,
            resolved: false,
            connectionId: ctx.connectionId,
            nodeSubject: { nodeId: f.nodeId, address: f.address },
          };
        },
      });
    } catch (hostnameErr) {
      this.logger.debug(
        `Failed to check hostname staleness for ${ctx.connectionName}: ${hostnameErr instanceof Error ? hostnameErr.message : hostnameErr}`,
      );
    }
  }

  /**
   * How long a layout must last before it is reported. A rolling restart fails every primary
   * over once and leaves such layouts on the way; one that is still there 10 minutes later is
   * the one the cluster was left in.
   */
  private static readonly FAILURE_DOMAIN_MIN_PERSIST_MS = 10 * 60_000;

  /** One host or zone whose loss would take the cluster, or every copy of a shard, with it. */
  private async detectFailureDomains(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
    shards: ClusterShard[] | undefined,
  ): Promise<void> {
    if (!this.failureDomainEnabled) return;
    try {
      const read = detectFailureDomainRisks(
        withConfiguredZones(
          withShardMetadata(nodes, shards),
          this.connectionRegistry.getNodeAvailabilityZones(ctx.connectionId),
        ),
      );
      // A node is failing or joining. What is open stays open and the clocks keep running.
      if (read.state === 'undecided') return;
      await this.adoptFailureDomainEvents(ctx.connectionId, scope);
      // CLUSTER SHARDS failed and the zone map does not cover every node: nothing is known about
      // the zones on this poll. Their findings are an observation gap, not a recovery, so the
      // open zone events stay open and their clocks keep running until the zones are read again.
      const zonesUnread = !read.zonesKnown && shards === undefined;
      if (read.zonesKnown) this.failureDomainZonesSeen.set(scope, true);
      // Without the zones a host finding's advice skips the zone check, and could promote a
      // replica into a zone it would then crowd. When the zones were known before, a host event
      // that is not open yet waits for them, and its clock keeps running; open ones stay open.
      // The hold applies where the gate would raise a warning, new or again after a dismissal, so
      // a host clock still starts and runs while it holds, and an open warning stays open.
      const holdNewHosts = zonesUnread && this.failureDomainZonesSeen.get(scope) === true;
      const owners = this.connectionClaims(this.failureDomainEventOwners, scope, () => new Map<string, string>());
      const messages = this.connectionClaims(this.failureDomainEventMessages, scope, () => new Map<string, string>());
      const eventIds = this.connectionClaims(this.failureDomainEventIds, scope, () => new Map<string, string>());
      // A zone finding that a host finding now stands in for stays open until that host warning
      // is shown, so the cluster is never left without either.
      const shownHosts = new Set(this.liveScopeState(eventIds).keys());
      const waitingForHost = new Set(
        read.covered
          .filter(({ by }) => !by.some((host) => shownHosts.has(host)))
          .map(({ signature }) => signature),
      );
      // The advice of an open warning follows the layout: when a complete read gives other
      // advice, the warning is closed and raised again with it on this poll, keeping its clock.
      if (!zonesUnread) await this.replaceStaleFailureDomainAdvice(scope, read.risks, eventIds, messages);
      await this.applyTopologyPersistenceGate<FailureDomainRisk>({
        ctx,
        timestamp,
        findings: read.risks,
        signatureOf: failureDomainSignature,
        scope,
        firstSeenByConn: this.failureDomainFirstSeen,
        activeByConn: this.activeFailureDomains,
        eventIdsByConn: this.failureDomainEventIds,
        isConfirmed: (risk) => !(holdNewHosts && risk.level === 'host'),
        preserveSignature: (signature) =>
          waitingForHost.has(signature) || (zonesUnread && failureDomainLevelOf(signature) === 'zone'),
        // The connection the event was filed under, which a reader handoff does not change.
        ownerOf: (eventId) => this.liveScopeState(owners).get(eventId) ?? ctx.connectionId,
        minPersistMs: AnomalyService.FAILURE_DOMAIN_MIN_PERSIST_MS,
        metricType: MetricType.FAILURE_DOMAIN_RISK,
        buildEvent: (risk, signature) => {
          const id = randomUUID();
          const message = describeFailureDomainRisk(risk);
          this.liveScopeState(owners).set(id, ctx.connectionId);
          this.liveScopeState(messages).set(id, message);
          return {
            id,
            timestamp,
            metricType: MetricType.FAILURE_DOMAIN_RISK,
            anomalyType: AnomalyType.SPIKE,
            severity: AnomalySeverity.WARNING,
            value: risk.kind === 'quorum' ? risk.primaries.length : risk.replicas.length + 1,
            baseline: 0,
            zScore: 0,
            stdDev: 0,
            threshold: risk.kind === 'quorum' ? risk.voters - risk.votesNeeded : 0,
            message,
            resolved: false,
            connectionId: ctx.connectionId,
            dedupeKey: signature,
            ...(risk.kind === 'shard'
              ? { nodeSubject: { nodeId: risk.primary.id, address: risk.primary.address } }
              : {}),
          };
        },
      });
      this.forgetFailureDomainOwners(scope);
    } catch (err) {
      this.logger.debug(
        `Failed to check the failure domains of ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Takes over the events a previous run of the monitor left open, so a layout that is still
   * there is not raised twice and one that is gone is closed. Throws while storage does not
   * answer; the check then waits for the next poll.
   */
  private async adoptFailureDomainEvents(connectionId: string, scope: string): Promise<void> {
    // Every connection of the cluster: a manually added connection files under itself, so a
    // previous run may have filed the open events under a connection that is not reading now.
    // A connection is read once, also when it turns out to belong to the cluster only later.
    const adopted = this.liveScopeState(this.connectionClaims(this.failureDomainAdopted, scope, () => new Set<string>()));
    const members = [
      connectionId,
      ...(this.clusterIdentity?.clusterConnectionIds(connectionId) ?? []).filter((id) => id !== connectionId),
    ].filter((member) => !adopted.has(member));
    if (members.length === 0) return;
    const open: Array<StoredAnomalyEvent & { filedUnder: string }> = [];
    for (const member of members) {
      const events = await this.readOpenEvents(member, MetricType.FAILURE_DOMAIN_RISK);
      open.push(...events.map((event) => ({ ...event, filedUnder: event.connectionId ?? member })));
    }
    const eventIds = this.connectionClaims(this.failureDomainEventIds, scope, () => new Map<string, string>());
    const firstSeen = this.connectionClaims(this.failureDomainFirstSeen, scope, () => new Map<string, number>());
    const owners = this.connectionClaims(this.failureDomainEventOwners, scope, () => new Map<string, string>());
    const messages = this.connectionClaims(this.failureDomainEventMessages, scope, () => new Map<string, string>());
    const seen = new Set<string>();
    for (const event of [...open].sort((a, b) => b.timestamp - a.timestamp)) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      if ([...eventIds.values()].includes(event.id)) continue;
      if (event.dedupeKey === undefined || eventIds.has(event.dedupeKey)) {
        this.closeLater(event.id);
        continue;
      }
      eventIds.set(event.dedupeKey, event.id);
      firstSeen.set(event.dedupeKey, event.timestamp);
      owners.set(event.id, event.filedUnder);
      if (event.message) messages.set(event.id, event.message);
    }
    members.forEach((member) => adopted.add(member));
  }

  /** Drops the owners and messages of events this scope no longer tracks. */
  private forgetFailureDomainOwners(scope: string): void {
    const tracked = new Set(
      this.liveScopeState(this.failureDomainEventIds.get(scope) ?? new Map<string, string>()).values(),
    );
    for (const byEvent of [this.failureDomainEventOwners, this.failureDomainEventMessages]) {
      const stored = byEvent.get(scope);
      if (!stored) continue;
      const live = this.liveScopeState(stored);
      for (const eventId of [...live.keys()]) {
        if (!tracked.has(eventId)) live.delete(eventId);
      }
    }
  }

  /**
   * Closes an open warning whose advice no longer matches the layout, so the gate raises it again
   * on this poll with the advice of this read. Its clock is kept, so it does not wait 10 minutes.
   * A warning whose close does not go through yet stays as it is and is tried on the next poll.
   */
  private async replaceStaleFailureDomainAdvice(
    scope: string,
    risks: readonly FailureDomainRisk[],
    eventIds: Map<string, string>,
    messages: Map<string, string>,
  ): Promise<void> {
    const tracked = this.liveScopeState(eventIds);
    const known = this.liveScopeState(messages);
    for (const risk of risks) {
      const signature = failureDomainSignature(risk);
      const id = tracked.get(signature);
      const shown = id === undefined ? undefined : known.get(id);
      if (id === undefined || shown === undefined || shown === describeFailureDomainRisk(risk)) continue;
      let outcome: 'resolved' | 'retry' | 'gone' = 'retry';
      try {
        outcome = await this.resolveAnomalyOutcome(id);
      } catch {
        outcome = 'retry';
      }
      if (outcome === 'retry' || tracked.get(signature) !== id) continue;
      tracked.delete(signature);
      this.liveScopeState(this.activeFailureDomains.get(scope) ?? new Set<string>()).delete(signature);
    }
  }

  /**
   * How long a ghost membership (valkey#1757) must persist before it is alerted,
   * to exclude the transient re-MEET/handshake window of a normal node join or
   * failover where an endpoint may briefly carry two ids. A real ghost — an old
   * node-id peers never forgot after a reset — lingers indefinitely.
   */
  private static readonly GHOST_MEMBER_MIN_PERSIST_MS = 30_000;

  /**
   * Detects endpoint-identity faults from this connection's `CLUSTER NODES` view:
   * a stale (`fail`/`fail?`/`noaddr`) node-id peers never forgot after a
   * `CLUSTER RESET`/restart alongside the live id that now occupies its endpoint
   * (valkey-io/valkey#1757), two established ids claiming one endpoint, and a node
   * whose address flipped to loopback while its peers stayed routable
   * (valkey-io/valkey#2768). Emits once a finding has persisted past the re-MEET
   * grace window, dedupes per (reason, endpoint, ids) signature, and clears state
   * on recovery so a re-appearing fault alerts again.
   */
  private async detectGhostMembers(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
  ): Promise<void> {
    try {
      const findings = detectGhostMembers(nodes);
      const held = this.liveScopeState(
        this.connectionClaims(this.ghostMemberFindings, scope, () => new Map<string, GhostMember>()),
      );
      held.clear();
      for (const finding of findings) held.set(ghostMemberSignature(finding), finding);
      await this.applyTopologyPersistenceGate({
        ctx,
        timestamp,
        findings,
        signatureOf: ghostMemberSignature,
        scope,
        firstSeenByConn: this.ghostMemberFirstSeen,
        activeByConn: this.activeGhostMembers,
        minPersistMs: AnomalyService.GHOST_MEMBER_MIN_PERSIST_MS,
        buildEvent: (g, signature) => {
          const { severity, value, message } = this.describeGhostFinding(g);
          return {
            id: randomUUID(),
            timestamp,
            metricType: MetricType.GHOST_MEMBERSHIP,
            anomalyType: AnomalyType.SPIKE,
            severity,
            value,
            baseline: 0,
            zScore: 0,
            stdDev: 0,
            threshold: 0,
            message,
            resolved: false,
            connectionId: ctx.connectionId,
            nodeSubject: { nodeId: g.liveId, address: g.endpoint },
          };
        },
      });
    } catch (ghostErr) {
      this.logger.debug(
        `Failed to check ghost membership for ${ctx.connectionName}: ${ghostErr instanceof Error ? ghostErr.message : ghostErr}`,
      );
    }
  }

  /**
   * Severity, magnitude and operator advice for one endpoint-identity finding.
   * The three reasons share a metric but not a remedy: a stale twin is cleared
   * with `CLUSTER FORGET`, while the live-twin cases need the mis-announcing node
   * fixed — forgetting a live id would only evict a healthy node.
   */
  private describeGhostFinding(g: GhostMember): {
    severity: AnomalySeverity;
    value: number;
    message: string;
  } {
    const shortIds = (ids: string[]): string => {
      return ids
        .map((id) => {
          return id.substring(0, 8);
        })
        .join(', ');
    };

    const selfReplicationNote =
      g.selfReplicatingIds.length > 0
        ? ` Node ${shortIds(g.selfReplicatingIds)} is currently configured as a replica of ` +
          `itself, which confirms the endpoint is being resolved to the wrong node.`
        : '';

    if (g.reason === 'loopback_flip') {
      const alsoColliding =
        g.collidingIds.length > 1
          ? ` The endpoint is shared by ${g.collidingIds.length} live ids (${shortIds(g.collidingIds)}).`
          : '';
      return {
        severity: AnomalySeverity.CRITICAL,
        value: g.collidingIds.length,
        message:
          `CRITICAL: Node ${g.liveId.substring(0, 8)} advertises the loopback endpoint ` +
          `${g.endpoint} while its peers use routable addresses. Its address discovery picked ` +
          `up the wrong interface (valkey#2768), so peers and clients cannot reach it, and ` +
          `failover cannot select it correctly.${alsoColliding}${selfReplicationNote} Set ` +
          `\`cluster-announce-ip\` to the node's routable address and restart it, then check the ` +
          `host for CPU steal — scheduling starvation is the usual trigger.`,
      };
    }

    if (g.reason === 'live_endpoint_collision') {
      return {
        severity:
          g.selfReplicatingIds.length > 0 ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
        value: g.collidingIds.length,
        message:
          `${g.selfReplicatingIds.length > 0 ? 'CRITICAL' : 'WARNING'}: Endpoint ${g.endpoint} is ` +
          `claimed by ${g.collidingIds.length} live cluster nodes (${shortIds(g.collidingIds)}). ` +
          `Two live nodes advertising one address (valkey#2768) breaks failover target selection, ` +
          `can make a replica PSYNC to itself, and routes clients to the wrong ` +
          `node.${selfReplicationNote} Do NOT run CLUSTER FORGET here — both ids are live. Check ` +
          `the affected hosts for CPU steal, pin each node's address with \`cluster-announce-ip\`, ` +
          `and restart the node that mis-discovered its address.`,
      };
    }

    const plural = g.ghostIds.length > 1;
    const forgetCmds = g.ghostIds
      .map((id) => {
        return `CLUSTER FORGET ${id}`;
      })
      .join('; ');
    return {
      severity: AnomalySeverity.WARNING,
      value: g.ghostIds.length,
      message:
        `WARNING: Endpoint ${g.endpoint} is now node ${g.liveId.substring(0, 8)}, but ` +
        `stale node-id${plural ? 's' : ''} ${shortIds(g.ghostIds)} still linger${plural ? '' : 's'} in the ` +
        `cluster view. A CLUSTER RESET/restart does not make peers forget a node (valkey#1757), ` +
        `so the old identity keeps re-joining and causing errors. Run \`${forgetCmds}\` on every ` +
        `other node in the cluster — primaries AND replicas — to fully evict the ghost; any node ` +
        `that still remembers it re-gossips it back after the 60s FORGET ban expires.`,
    };
  }

  private forgetMembershipHistoryOfAnotherReader(scope: string, readerId: string): void {
    const previous = this.ghostHistoryReaders.get(scope);
    this.ghostHistoryReaders.set(scope, readerId);
    if (previous !== undefined && previous !== readerId) this.ghostHistories.delete(scope);
  }

  /**
   * Known false positive: an INTENTIONAL re-add of the same node-id — a host that
   * kept its `nodes.conf` and was brought back without a `CLUSTER RESET`, inside
   * the 6h retention window — is indistinguishable from a self-reintroduction and
   * alerts as one. Re-add-with-reset is correctly silent, since the id changes.
   * The advisory copy says so, and the operator is the only one who knows intent.
   *
   * Ghost-membership Layer 2 (valkey-io/valkey#2788): a node the operator removed
   * with `CLUSTER FORGET` that reintroduced itself once the ~60s blacklist window
   * lapsed, because some peer never got the FORGET and kept gossiping it.
   *
   * Invisible in any single `CLUSTER NODES` snapshot — the returned node just
   * looks like a member — so this reads the per-connection membership history
   * instead. Fires on the departed→present transition, which is inherently once
   * per rejoin, so it needs no dedupe set of its own; the history's minimum
   * absence requirement is the noise gate.
   */
  private async detectForgetRejoin(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
  ): Promise<void> {
    try {
      let history = this.ghostHistories.get(scope);
      if (history === undefined) {
        history = new GhostMembershipHistory();
        this.ghostHistories.set(scope, history);
      }

      for (const rejoin of history.observe(nodes, timestamp)) {
        const event = this.buildForgetRejoinEvent(ctx, timestamp, rejoin);
        this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
        await this.addAnomaly(event, ctx);
      }
    } catch (rejoinErr) {
      this.logger.debug(
        `Failed to check forget-rejoin history for ${ctx.connectionName}: ${rejoinErr instanceof Error ? rejoinErr.message : rejoinErr}`,
      );
    }
  }

  private buildForgetRejoinEvent(
    ctx: ConnectionContext,
    timestamp: number,
    rejoin: ForgetRejoin,
  ): AnomalyEvent {
    const absentSeconds = Math.max(0, Math.round((rejoin.returnedAt - rejoin.departedAt) / 1000));
    const absence =
      absentSeconds >= 120 ? `${Math.round(absentSeconds / 60)}m` : `${absentSeconds}s`;
    const stillJoining = rejoin.flags.includes('handshake') ? ' (still handshaking)' : '';

    return {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.GHOST_MEMBERSHIP,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: rejoin.absentPolls,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message:
        `WARNING: Node ${rejoin.nodeId.substring(0, 8)} reintroduced itself at ` +
        `${rejoin.endpoint}${stillJoining} after ${absence} away from the cluster view. ` +
        `CLUSTER FORGET only blacklists a node-id for about 60s (valkey#2788) — any peer that ` +
        `was not also given the FORGET keeps gossiping the removed node and re-adds it once the ` +
        `ban lapses, so a scale-down silently undoes itself. Run ` +
        `\`CLUSTER FORGET ${rejoin.nodeId}\` on EVERY remaining node — primaries AND replicas — ` +
        `inside that window, and verify the node is gone from each node's view before ` +
        `decommissioning the host. If you deliberately re-added this node, disregard this ` +
        `advisory: a re-add that reuses the same node-id is indistinguishable from a rejoin.`,
      resolved: false,
      connectionId: ctx.connectionId,
      nodeSubject: { nodeId: rejoin.nodeId, address: rejoin.endpoint },
    };
  }

  /**
   * How long a replica slot-state anomaly (valkey#1664) must persist before it
   * is alerted, to exclude the transient window of a normal reshard/failover
   * where a node may briefly show slot state. A healthy reshard settles within a
   * few polls; a stuck replica stays inconsistent indefinitely.
   */
  private static readonly REPLICA_SLOT_STATE_MIN_PERSIST_MS = 30_000;

  /**
   * Per-command timeout for the replica slot-state fan-out. Bounds each remote
   * `CLUSTER NODES` so a blackholed replica can't hang the shared poll loop.
   * Matches the spirit of healthCheckNode's 2s ping race.
   */
  private static readonly FANOUT_COMMAND_TIMEOUT_MS = 2_000;
  private static readonly PRIMARY_REREAD_RESERVE_MS = 500;
  private static readonly REPLICA_READ_MIN_MS = 50;
  private static readonly REPLICA_READ_TIMED_OUT = 'Reading the replica timed out';
  private static readonly FANOUT_NODE_EVENT_LIMIT = 8;
  private static readonly REPLICA_SLOT_READ_BUDGET = 8;
  private static readonly REPLICA_SLOT_PRIORITY_READS = 6;

  /**
   * Detects a replica wrongly reporting slot migrating/importing/owned state
   * (valkey-io/valkey#1664) from a per-node-aggregated `CLUSTER NODES` view (see
   * `gatherReplicaSlotView` — migration markers are node-local, so each replica
   * must be queried directly), refined with `CLUSTER SHARDS` for role authority,
   * shard attribution, and slot-view divergence. Emits a WARNING once the
   * condition has persisted past the reshard grace window, dedupes per (replica,
   * reason, slots) signature, and — via the shared gate's auto-resolve — resolves
   * the emitted event on recovery so the activeOnly banner clears.
   */
  private async detectReplicaSlotState(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
    shards: ClusterShard[] | undefined,
    notReadReplicaIds: Set<string> = new Set(),
    unseenReplicaIds: Set<string> = notReadReplicaIds,
    waitingReplicaIds: Set<string> = new Set(),
  ): Promise<void> {
    try {
      // A replica not read this poll, unreachable or waiting its turn in the
      // rotation, is an observation GAP, not a
      // recovery: its base gossip line never carries node-local migrating/
      // importing markers, so its finding would vanish and the gate would restart
      // the grace clock and auto-resolve a still-open WARNING. Preserve the prior
      // state of any signature belonging to such a replica (the signature
      // is `<replicaId>|<reason>|<slots>`, so the node id is the leading field) —
      // mirroring how a failed base CLUSTER NODES fetch skips detectors entirely.
      const preserveSignature = notReadReplicaIds.size
        ? (signature: string) => notReadReplicaIds.has(signature.split('|')[0])
        : undefined;
      const findings = detectReplicaSlotState(nodes, shards);
      const held = this.liveScopeState(
        this.connectionClaims(this.replicaSlotFindings, scope, () => new Map<string, ReplicaSlotAnomaly>()),
      );
      // A replica not read this poll keeps its finding, as the gate keeps its state.
      for (const signature of [...held.keys()]) {
        if (!preserveSignature?.(signature)) held.delete(signature);
      }
      for (const finding of findings) held.set(replicaSlotSignature(finding), finding);
      this.claimLegacyReplicaSlotEvents(scope, findings, unseenReplicaIds);
      const owners = this.connectionClaims(this.replicaSlotEventOwners, scope, () => new Map<string, string>());
      await this.applyTopologyPersistenceGate({
        ctx,
        scope,
        timestamp,
        findings,
        signatureOf: replicaSlotSignature,
        firstSeenByConn: this.replicaSlotFirstSeen,
        activeByConn: this.activeReplicaSlotAnomalies,
        isConfirmed: (finding) => !waitingReplicaIds.has(finding.replicaId),
        eventIdsByConn: this.replicaSlotEventIds,
        minPersistMs: AnomalyService.REPLICA_SLOT_STATE_MIN_PERSIST_MS,
        metricType: MetricType.REPLICA_SLOT_STATE,
        preserveSignature,
        ownerOf: (eventId) => this.liveScopeState(owners).get(eventId),
        buildEvent: (a, signature) => ({
          id: this.ownedSlotEventId(this.liveScopeState(owners), ctx.connectionId),
          timestamp,
          metricType: MetricType.REPLICA_SLOT_STATE,
          anomalyType: AnomalyType.SPIKE,
          severity: AnomalySeverity.WARNING,
          value: 1,
          baseline: 0,
          zScore: 0,
          stdDev: 0,
          threshold: 0,
          message: this.buildReplicaSlotMessage(a),
          replicaAddr: this.clientAddress(a.replicaAddress),
          dedupeKey: signature,
          resolved: false,
          connectionId: ctx.connectionId,
        }),
      });
      this.forgetUntrackedSlotEventOwners(scope);
    } catch (err) {
      this.logger.debug(
        `Failed to check replica slot state for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Fetch `CLUSTER SHARDS`, degrading to `undefined` (never throwing) if the
   * command is unsupported or the call fails — it is an optional refinement.
   */
  private async safeGetClusterShards(ctx: ConnectionContext): Promise<ClusterShard[] | undefined> {
    try {
      return await ctx.client.getClusterShards();
    } catch (err) {
      this.logger.debug(
        `CLUSTER SHARDS unavailable for ${ctx.connectionName}, using CLUSTER NODES only: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * Build a topology view where each replica's slot-migration state reflects its
   * OWN `CLUSTER NODES` line. Migrating/importing markers are node-local — the
   * connected node's reply annotates only its own (`myself`) line — so detecting
   * a stuck replica requires querying that replica directly. When cluster
   * discovery is unavailable, returns the base view unchanged (degrade: detection
   * then works only when the monitor connects directly to the stuck replica).
   *
   * Reads a budget of 8 replicas per poll, in rotation. Up to 6 replicas that
   * showed slot state are read on every poll until they are clean; any more
   * keep their state and wait their turn. `notReadIds` are the
   * replicas with no own line this poll, `unseenIds` the ones not read since
   * the connection's rows from before dedupe keys were adopted.
   */
  private async gatherReplicaSlotView(
    baseNodes: ClusterNode[],
    ctx: ConnectionContext,
    scopeOf: () => string,
  ): Promise<{ nodes: ClusterNode[]; notReadIds: Set<string>; unseenIds: Set<string>; waitingIds: Set<string> }> {
    const unchanged = {
      nodes: baseNodes,
      notReadIds: new Set<string>(),
      unseenIds: new Set<string>(),
      waitingIds: new Set<string>(),
    };
    if (!this.clusterDiscovery || !this.asksReplicasForOwnLine(ctx.connectionId)) {
      return unchanged;
    }

    // Only fan out to reachable remote replicas. A replica flagged dead/
    // unreachable (fail/fail?/noaddr/handshake) can't provide a self-view, and
    // attempting it would burn a connection timeout every poll — worst exactly
    // when the cluster is already degraded.
    const DEAD_FLAGS = ['fail', 'fail?', 'noaddr', 'handshake'];
    const remoteReplicas = baseNodes.filter(
      (n) =>
        (n.flags.includes('slave') || n.flags.includes('replica')) &&
        !n.flags.includes('myself') &&
        !DEAD_FLAGS.some((flag) => n.flags.includes(flag)),
    );
    if (remoteReplicas.length === 0) return unchanged;

    const askedUnder = scopeOf();
    const watched = this.replicaSlotWatchedIds(askedUnder);
    const { due } = this.replicaSlotRotation.pick(
      askedUnder,
      remoteReplicas,
      (r) => r.id,
      AnomalyService.REPLICA_SLOT_READ_BUDGET,
      (r) => watched.has(r.id),
      AnomalyService.REPLICA_SLOT_PRIORITY_READS,
    );
    const selfViews = await Promise.allSettled(
      due.map(async (r) => {
        const client = await this.clusterDiscovery!.getNodeConnection(r.id, ctx.connectionId);
        // Bound the command itself, not just connect(): a blackholed peer (socket
        // established but unresponsive) leaves iovalkey `ready`, so the reused
        // client's CLUSTER NODES would otherwise hang for TCP-retransmit
        // timescales. MultiConnectionPoller holds `polling` until every
        // pollConnection settles, so one hung fan-out would suspend anomaly
        // detection for ALL connections. Race a timeout the way healthCheckNode
        // does; a timeout surfaces as a rejected (unreachable) self-view.
        const raw = await withTimeout(
          client.call('CLUSTER', 'NODES'),
          AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
          `CLUSTER NODES to replica ${r.id.substring(0, 8)} timed out`,
        );
        const self = MetricsParser.parseClusterNodes(raw as string).find((n) =>
          n.flags.includes('myself'),
        );
        return self ? { id: r.id, self } : null;
      }),
    );

    const scope = scopeOf();
    const merged = baseNodes.map((n) => ({ ...n }));
    const byId = new Map(merged.map((n) => [n.id, n]));
    const replicaIds = new Set(remoteReplicas.map((r) => r.id));
    // A replica whose last read failed stays unreachable while it waits its turn.
    const unreachableIds = new Set(
      [...(this.replicaSlotUnreachable.get(scope) ?? [])].filter((id) => replicaIds.has(id)),
    );
    const read = new Set<string>();
    // allSettled preserves order, so selfViews[i] corresponds to due[i].
    selfViews.forEach((result, i) => {
      // A rejected self-view is an unreachable replica (connect/command timeout or
      // error). Track its id so detection can PRESERVE that node's prior state
      // instead of reading the absence as recovery, and surface a degraded signal
      // below — the discovery service logs each unique connect error only once.
      if (result.status === 'rejected') {
        unreachableIds.add(due[i].id);
        return;
      }
      unreachableIds.delete(due[i].id);
      read.add(due[i].id);
      if (!result.value) return;
      const target = byId.get(result.value.id);
      if (!target) return;
      const self = result.value.self;
      // Overlay the node's authoritative self-reported view: its ROLE (flags +
      // master) as well as its slot state. The connected node's gossip flags can
      // be stale — e.g. it still calls a just-promoted node a `slave` — and so
      // can the same-origin CLUSTER SHARDS role. Trusting the node's own line
      // prevents flagging a live primary that now legitimately owns slots as a
      // divergent replica (which would emit CLUSTER REPLICATE advice demoting it).
      // Strip `myself` — that flag is relative to the queried node, not this view.
      target.flags = self.flags.filter((flag) => flag !== 'myself');
      target.master = self.master;
      target.slots = self.slots;
      target.migratingSlots = self.migratingSlots;
      target.importingSlots = self.importingSlots;
    });

    // Log only on a change in the degraded count (the poll runs ~1/s, so an
    // every-poll warn would spam). This gives an ongoing signal that slot-state
    // detection is blind for some replicas, and a recovery line when it clears.
    const unreachable = unreachableIds.size;
    const prevUnreachable = this.replicaFanoutUnreachable.get(scope) ?? 0;
    if (unreachable !== prevUnreachable) {
      if (unreachable > 0) {
        this.logger.warn(
          `Replica slot-state fan-out for ${ctx.connectionName}: ${unreachable}/${remoteReplicas.length} replica self-views unreachable — divergence/stuck detection is degraded for those nodes.`,
        );
      } else {
        this.logger.log(
          `Replica slot-state fan-out for ${ctx.connectionName}: all replica self-views reachable again.`,
        );
      }
      this.replicaFanoutUnreachable.set(scope, unreachable);
    }
    this.replicaSlotUnreachable.set(scope, unreachableIds);
    const notReadIds = new Set([...replicaIds].filter((id) => !read.has(id)));
    const waitingIds = new Set([...notReadIds].filter((id) => !unreachableIds.has(id)));
    if (!this.legacyReplicaSlotEvents.has(scope)) {
      this.legacyReplicaSlotRead.delete(scope);
      return { nodes: merged, notReadIds, unseenIds: notReadIds, waitingIds };
    }
    const seen = this.legacyReplicaSlotRead.get(scope) ?? new Set<string>();
    read.forEach((id) => seen.add(id));
    this.legacyReplicaSlotRead.set(scope, seen);
    return {
      nodes: merged,
      notReadIds,
      unseenIds: new Set([...replicaIds].filter((id) => !seen.has(id))),
      waitingIds,
    };
  }

  private replicaSlotWatchedIds(connectionId: string): Set<string> {
    const signatures = [
      ...(this.replicaSlotFirstSeen.get(connectionId)?.keys() ?? []),
      ...(this.activeReplicaSlotAnomalies.get(connectionId) ?? []),
      ...(this.replicaSlotEventIds.get(connectionId)?.keys() ?? []),
    ];
    return new Set(signatures.map((signature) => signature.split('|')[0]));
  }

  /**
   * Shared persistence-gated dedupe pipeline for snapshot topology detectors
   * (stuck-replica #2090, replica-slot-state #1664). Given this poll's findings it
   * restarts the grace clock for recovered signatures, emits one event per finding
   * that has persisted past `minPersistMs` and isn't already active, dedupes
   * repeats, and re-arms after recovery. It performs NO I/O and never clears state
   * on error — a transient fetch failure is handled upstream (the detectors aren't
   * called), so an already-alerted condition can't re-fire a duplicate. When
   * `eventIdsByConn` is supplied, it also records each emitted event id and, on
   * recovery, resolves exactly that event so an activeOnly banner clears.
   */
  private async applyTopologyPersistenceGate<T>(params: {
    ctx: ConnectionContext;
    timestamp: number;
    findings: T[];
    signatureOf: (finding: T) => string;
    firstSeenByConn: Map<string, Map<string, number>>;
    activeByConn: Map<string, Set<string>>;
    minPersistMs: number;
    buildEvent: (finding: T, signature: string) => AnomalyEvent;
    eventIdsByConn?: Map<string, Map<string, string>>;
    // Metric type of the emitted events — narrows the storage dedupe lookup below.
    metricType?: MetricType;
    // Predicate marking signatures whose source node is an observation GAP this
    // poll (e.g. an unreachable replica). Such signatures are neither forgotten
    // (grace preserved) nor auto-resolved — their prior state is carried forward
    // rather than read as recovery.
    preserveSignature?: (signature: string) => boolean;
    isConfirmed?: (finding: T) => boolean;
    contextOf?: (finding: T) => ConnectionContext;
    ownerOf?: (eventId: string) => string | undefined;
    scope?: string;
  }): Promise<void> {
    const {
      ctx,
      timestamp,
      findings,
      signatureOf,
      firstSeenByConn,
      activeByConn,
      minPersistMs,
      buildEvent,
      eventIdsByConn,
      metricType,
      preserveSignature,
      isConfirmed,
      contextOf,
      ownerOf,
    } = params;
    const connId = params.scope ?? ctx.connectionId;
    const isPreserved = (sig: string): boolean => preserveSignature?.(sig) ?? false;

    const firstSeen = this.connectionClaims(firstSeenByConn, connId, () => new Map<string, number>());
    const active = this.connectionClaims(activeByConn, connId, () => new Set<string>());
    const eventIds = eventIdsByConn
      ? this.connectionClaims(eventIdsByConn, connId, () => new Map<string, string>())
      : new Map<string, string>();
    const currentSignatures = new Set(findings.map(signatureOf));
    const activeAtStart = [...active];
    const trackedAtStart = [...eventIds];

    // Forget recovered signatures so their grace window restarts if they recur.
    // A preserved (observation-gap) signature is NOT recovered — keep its clock.
    for (const sig of [...firstSeen.keys()]) {
      if (!currentSignatures.has(sig) && !isPreserved(sig)) firstSeen.delete(sig);
    }

    for (const finding of findings) {
      const signature = signatureOf(finding);
      const seen = this.liveScopeState(firstSeen);
      const seenAt = seen.get(signature) ?? timestamp;
      if (!seen.has(signature)) seen.set(signature, timestamp);

      // Persistence gate.
      if (timestamp - seenAt < minPersistMs || isConfirmed?.(finding) === false) continue;

      // Dedupe — but stay aware of EXTERNAL resolution. For tracked detectors an
      // operator can dismiss the banner (resolve the event) while the condition
      // is still present; a non-self-healing valkey#1664 state must then RE-EMIT
      // rather than stay silently suppressed. So we dedupe only while the tracked
      // event is still unresolved and present in the cache. This also covers the
      // recovered-then-failed-resolve-then-recurred case: the still-open event is
      // reused, never orphaned by a second emit. If the event was resolved
      // externally or evicted, we stop tracking it and fall through to re-emit
      // (mirrors the Raft re-pin behavior).
      if (eventIdsByConn) {
        const existingId = this.liveScopeState(eventIds).get(signature);
        if (existingId) {
          // Still open in the in-memory ring → dedupe. If it's been evicted from
          // the ring we can't tell from memory alone, so consult the storage-
          // backed feed (the source of truth for activeOnly reads): only re-emit
          // when the tracked event is genuinely gone/resolved there — otherwise a
          // still-unresolved stored row would get a duplicate WARNING alongside it.
          const stillOpen = await this.isTrackedEventOpen(
            existingId,
            ownerOf?.(existingId) ?? connId,
            metricType,
          );
          if (stillOpen) {
            this.liveScopeState(active).add(signature);
            continue;
          }
          const tracked = this.liveScopeState(eventIds);
          const trackedId = tracked.get(signature);
          if (trackedId !== undefined && trackedId !== existingId) continue;
          tracked.delete(signature);
          this.liveScopeState(active).delete(signature);
        }
      } else if (this.liveScopeState(active).has(signature)) {
        continue;
      }

      const event = buildEvent(finding, signature);
      const eventCtx = contextOf?.(finding) ?? ctx;
      this.logger.warn(`Anomaly detected for ${eventCtx.connectionName}: ${event.message}`);
      this.liveScopeState(active).add(signature);
      if (eventIdsByConn) this.liveScopeState(eventIds).set(signature, event.id);
      await this.addLatchedAnomaly(event, eventCtx, `${connId}:${signature}`, () => {
        (activeByConn.get(connId) ?? this.liveScopeState(active)).delete(signature);
        const tracked = eventIdsByConn && (eventIdsByConn.get(connId) ?? this.liveScopeState(eventIds));
        if (tracked?.get(signature) === event.id) tracked.delete(signature);
      });
    }

    // Auto-resolve (when wired): a recovered signature (has an emitted event id
    // but is absent this poll) gets its event resolved so an activeOnly banner
    // clears. Iterate the id map, not `active`. Drop the mapping when resolution
    // SUCCEEDS, and also when the event is `gone` (absent from both cache and
    // storage — otherwise a never-persisted, since-evicted id retries every poll
    // forever and the map grows unbounded). Only a `retry` outcome (transient
    // storage blip, or a cache-present momentary miss) keeps the mapping while
    // the outbox retries it. Retry is decoupled from `active`, so a genuine
    // recurrence of the same signature still re-alerts.
    if (eventIdsByConn) {
      for (const [sig, id] of trackedAtStart) {
        // Still active this poll, or an observation gap (unreachable node) — don't
        // resolve: a gap must not read as recovery.
        if (currentSignatures.has(sig) || isPreserved(sig)) continue;
        if (this.liveScopeState(eventIds).get(sig) !== id) continue;
        if (this.persistenceOutbox.resolvedAt(id) !== undefined) continue;
        let outcome: 'resolved' | 'retry' | 'gone' = 'retry';
        try {
          outcome = await this.resolveAnomalyOutcome(id);
        } catch {
          outcome = 'retry';
        }
        const tracked = this.liveScopeState(eventIds);
        if (outcome !== 'retry' && tracked.get(sig) === id) tracked.delete(sig);
      }
    }

    // Keep signatures active this poll AND preserved ones (unreachable nodes),
    // so a transient connectivity gap doesn't drop a still-open finding.
    const stillActive = this.liveScopeState(active);
    for (const sig of activeAtStart) {
      if (!currentSignatures.has(sig) && !isPreserved(sig)) stillActive.delete(sig);
    }
  }

  private adoptSlotMigrationEvents(
    connectionId: string,
    open: StoredAnomalyEvent[],
    eventIdsByConn: Map<string, Map<string, string>>,
  ): void {
    const eventIds = eventIdsByConn.get(connectionId) ?? new Map<string, string>();
    const tracked = new Set(eventIds.values());
    const adopted: string[] = [];
    for (const event of [...open].sort((a, b) => b.timestamp - a.timestamp)) {
      if (tracked.has(event.id)) continue;
      const signature = event.dedupeKey;
      if (signature === undefined || eventIds.has(signature)) {
        this.closeLater(event.id);
        continue;
      }
      eventIds.set(signature, event.id);
      adopted.push(signature);
    }
    if (eventIds.size > 0) eventIdsByConn.set(connectionId, eventIds);
    if (adopted.length === 0) return;
    this.slotMigrationWatch.set(
      connectionId,
      withAdoptedSlotMigrations(this.slotMigrationWatch.get(connectionId), adopted),
    );
  }

  private slotMigrationCheckIsDue(connectionId: string, timestamp: number): boolean {
    if (!this.clusterMetrics || !this.dialsDataNodes(connectionId)) return false;
    if (this.clusterMetrics.coveredBySeed(connectionId)) return false;
    const checkedAt = this.slotMigrationCheckedAt.get(connectionId);
    const every = this.slotMigrationsListed.has(connectionId)
      ? SLOT_MIGRATION_BUSY_CHECK_MS
      : SLOT_MIGRATION_IDLE_CHECK_MS;
    return checkedAt === undefined || timestamp - checkedAt >= every;
  }

  private async detectSlotMigrations(ctx: ConnectionContext, timestamp: number): Promise<void> {
    const connectionId = ctx.connectionId;
    try {
      if (!this.clusterMetrics || !this.slotMigrationCheckIsDue(connectionId, timestamp)) return;
      this.slotMigrationCheckedAt.set(connectionId, timestamp);

      const ownNodeOnly = (this.slotMigrationOwnNodeUntil.get(connectionId) ?? 0) > timestamp;
      const report = await this.clusterMetrics.readSlotMigrations(connectionId, {
        ownNodeOnly,
        rememberNodesWithoutJobs: true,
      });
      if (this.slotMigrationCheckedAt.get(connectionId) !== timestamp) return;
      if (!ownNodeOnly) {
        this.slotMigrationReadOnPoll.set(connectionId, { timestamp, report });
        this.noteSlotMigrationDial(connectionId, timestamp, report);
      }
      const judged = judgeSlotMigrations(
        this.slotMigrationWatch.get(connectionId),
        report,
        timestamp,
      );
      this.slotMigrationWatch.set(connectionId, judged.watch);
      this.stuckSlotMigrationFindings.set(
        connectionId,
        stillStuckSlotMigrations(this.stuckSlotMigrationFindings.get(connectionId), judged),
      );
      if (judged.busy) this.slotMigrationsListed.add(connectionId);
      else this.slotMigrationsListed.delete(connectionId);

      const gate = {
        ctx,
        timestamp,
        signatureOf: (finding: SlotMigrationFinding) => finding.signature,
        minPersistMs: 0,
        preserveSignature: (signature: string) =>
          judged.unseen.has(signature) || judged.held.has(signature),
        buildEvent: (finding: SlotMigrationFinding) =>
          this.buildSlotMigrationEvent(connectionId, timestamp, finding),
      };
      await this.applyTopologyPersistenceGate<SlotMigrationFinding>({
        ...gate,
        findings: judged.running,
        firstSeenByConn: this.slotMigrationFirstSeen,
        activeByConn: this.activeSlotMigrations,
        eventIdsByConn: this.slotMigrationEventIds,
        metricType: MetricType.SLOT_MIGRATION,
      });
      await this.applyTopologyPersistenceGate<SlotMigrationFinding>({
        ...gate,
        findings: judged.stuck,
        firstSeenByConn: this.stuckSlotMigrationFirstSeen,
        activeByConn: this.activeStuckSlotMigrations,
        eventIdsByConn: this.stuckSlotMigrationEventIds,
        metricType: MetricType.SLOT_MIGRATION_STUCK,
      });
      const runs = this.slotMoveFollower?.runsOf(connectionId) ?? [];
      const held: SlotMigrationFinding[] = [];
      const failures = [...(this.failuresHeldForCancel.get(connectionId) ?? []), ...judged.failed];
      for (const finding of failures) {
        const verdicts = runs.map((run) => cancelledFailure(run, finding, timestamp));
        if (verdicts.includes('cancelled')) continue;
        if (verdicts.includes('cancel_pending')) {
          held.push(finding);
          continue;
        }
        const event = this.buildSlotMigrationEvent(connectionId, timestamp, finding);
        this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
        await this.addAnomaly(event, ctx);
      }
      if (held.length > 0) this.failuresHeldForCancel.set(connectionId, held);
      else this.failuresHeldForCancel.delete(connectionId);
    } catch (err) {
      this.logger.debug(
        `Slot migration check failed for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private noteSlotMigrationDial(
    connectionId: string,
    timestamp: number,
    report: SlotMigrationReport,
  ): void {
    if (!report.ownNodeOnly) {
      if (report.readNodeIds.length > 0) this.slotMigrationDialMissSince.delete(connectionId);
      return;
    }
    const since = this.slotMigrationDialMissSince.get(connectionId) ?? timestamp;
    if (timestamp - since < SLOT_MIGRATION_DIAL_MISS_MS) {
      this.slotMigrationDialMissSince.set(connectionId, since);
      return;
    }
    this.slotMigrationDialMissSince.delete(connectionId);
    this.slotMigrationOwnNodeUntil.set(connectionId, timestamp + SLOT_MIGRATION_DIAL_RETRY_MS);
  }

  private buildSlotMigrationEvent(
    connectionId: string,
    timestamp: number,
    finding: SlotMigrationFinding,
  ): AnomalyEvent {
    const running = finding.kind === 'running';
    const stallMs = finding.atomic ? ATOMIC_MIGRATION_STALL_MS : LEGACY_MIGRATION_STALL_MS;
    return {
      id: randomUUID(),
      timestamp,
      metricType: running ? MetricType.SLOT_MIGRATION : MetricType.SLOT_MIGRATION_STUCK,
      anomalyType: AnomalyType.SPIKE,
      severity: running ? AnomalySeverity.INFO : AnomalySeverity.WARNING,
      value: finding.kind === 'stuck' ? Math.floor((finding.quietMs ?? 0) / 60_000) : 1,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: finding.kind === 'stuck' ? stallMs / 60_000 : 0,
      message: describeSlotMigration(finding),
      dedupeKey: finding.signature,
      resolved: false,
      connectionId,
      nodeSubject: { nodeId: finding.sourceNodeId, address: finding.sourceAddress },
      peerNode: { nodeId: finding.targetNodeId },
    };
  }

  private isTrackedEventOpen(
    id: string,
    connectionId: string,
    metricType?: MetricType,
  ): Promise<boolean> {
    const cached = this.eventInMemory(id);
    return cached !== undefined
      ? Promise.resolve(!cached.resolved)
      : this.isAnomalyUnresolvedInStorage(id, connectionId, metricType);
  }

  private eventInMemory(id: string): AnomalyEvent | undefined {
    return (
      this.recentAnomalies.find((e) => e.id === id) ?? this.persistenceOutbox.unsavedAnomaly(id)
    );
  }

  /**
   * Whether an emitted anomaly is still present-and-unresolved in the storage-
   * backed feed. Used by the dedupe gate when the event has been evicted from the
   * in-memory ring, so a still-open stored row isn't duplicated. On a storage
   * read error, assume still-open (conservative: avoid emitting a duplicate).
   */
  private async isAnomalyUnresolvedInStorage(
    id: string,
    connectionId: string,
    metricType?: MetricType,
  ): Promise<boolean> {
    try {
      const open = await this.storage.getAnomalyEvents({
        connectionId,
        resolved: false,
        metricType,
      });
      return open.some((e) => e.id === id);
    } catch {
      return true;
    }
  }

  /** Human-readable message for a replica slot-state anomaly (valkey#1664). */
  private buildReplicaSlotMessage(a: ReplicaSlotAnomaly): string {
    const addr = this.clientAddress(a.replicaAddress);
    const replica = `${addr} (${a.replicaId.substring(0, 8)})`;
    const shard =
      a.shardId && a.shardSlots && a.shardSlots.length > 0
        ? ` Its shard (${a.shardId.substring(0, 8)}) authoritatively owns slots ${this.formatSlotRanges(a.shardSlots)}.`
        : '';

    if (a.reason === 'slot_view_divergence') {
      // SETSLOT ... STABLE only clears migrating/importing markers — it does NOT
      // fix a replica that OWNS slots — so give ownership-divergence guidance.
      const owned =
        a.ownedSlots && a.ownedSlots.length > 0
          ? this.formatSlotRanges(a.ownedSlots)
          : this.formatSlotList(a.affectedSlots);
      return (
        `WARNING: Replica ${replica} owns slots ${owned} in CLUSTER NODES that diverge from its ` +
        `shard's authoritative ownership — a replica should never own slots (valkey#1664).${shard} ` +
        `Verify the shard topology; if the replica is genuinely stuck, re-attach it to its primary ` +
        `with \`CLUSTER REPLICATE <primary-id>\` on ${addr}. Do NOT run \`SETSLOT ... STABLE\` — ` +
        `it clears migration markers, not slot ownership.`
      );
    }

    // A replica refuses CLUSTER SETSLOT from a client; a primary of Valkey 8.0 or later passes
    // every SETSLOT on to its replicas, MIGRATING and IMPORTING too, so a replica also shows the
    // flag while a slot move runs. STABLE on the primary then would abort that move. Every stuck
    // slot needs its own SETSLOT STABLE, not just the first.
    const primary = a.primaryAddress
      ? `its primary ${this.clientAddress(a.primaryAddress)}`
      : 'its primary';
    return (
      `${this.replicaSlotStateText(a, replica, shard)} ` +
      `Only once ${primary} shows no migrating or importing flag for those slots and no slot move is running, ` +
      `run \`CLUSTER SETSLOT <slot> STABLE\` on it for each affected slot ` +
      `(${this.formatSlotList(a.affectedSlots)}); a primary of Valkey 8.0 or later passes it on to its replicas. ` +
      `While the primary still flags a slot, the move is still running, and STABLE would abort it.`
    );
  }

  /**
   * The message a replica slot-state finding had before rows carried dedupe keys, to claim
   * those rows by. Their text never changes.
   */
  private legacyReplicaSlotMessage(a: ReplicaSlotAnomaly): string {
    if (a.reason === 'slot_view_divergence') return this.buildReplicaSlotMessage(a);
    const addr = this.clientAddress(a.replicaAddress);
    const replica = `${addr} (${a.replicaId.substring(0, 8)})`;
    const shard =
      a.shardId && a.shardSlots && a.shardSlots.length > 0
        ? ` Its shard (${a.shardId.substring(0, 8)}) authoritatively owns slots ${this.formatSlotRanges(a.shardSlots)}.`
        : '';
    return (
      `${this.replicaSlotStateText(a, replica, shard)} ` +
      `Run \`CLUSTER SETSLOT <slot> STABLE\` on ${addr} for each affected slot ` +
      `(${this.formatSlotList(a.affectedSlots)}) to clear it.`
    );
  }

  private replicaSlotStateText(a: ReplicaSlotAnomaly, replica: string, shard: string): string {
    const state = a.reason === 'replica_migrating' ? 'MIGRATING' : 'IMPORTING';
    return (
      `WARNING: Replica ${replica} is reporting slot(s) ${this.formatSlotList(a.affectedSlots)} in ${state} state — replicas must ` +
      `never carry slot-migration state, so this is a stuck, inconsistent cluster state (valkey#1664).${shard}`
    );
  }

  /**
   * Strip the cluster-bus port from a `CLUSTER NODES` address (`ip:port@cport`)
   * so the shown `host:port` is directly usable with valkey-cli.
   */
  private clientAddress(address: string): string {
    return address.split('@')[0];
  }

  /** Compact rendering of a slot-number list for messages. */
  private formatSlotList(slots: number[]): string {
    if (slots.length === 0) return 'none';
    if (slots.length <= 5) return slots.join(', ');
    return `${slots.slice(0, 5).join(', ')}, … (${slots.length} total)`;
  }

  /** Render `[[start,end], …]` ranges as `start-end` (or `n` for singletons). */
  private formatSlotRanges(ranges: number[][]): string {
    return ranges.map(([s, e]) => (s === e ? String(s) : `${s}-${e}`)).join(', ');
  }

  /**
   * Gossip-mode failover churn (valkey#3996): one shard re-electing repeatedly
   * within the detector window — competing FAILOVER coordinators. Raft-mode
   * churn is covered by detectRaftHealth; callers gate this on `!isRaft` and
   * pass the poll's CLUSTER NODES snapshot (fetch failures are handled at the
   * call site by skipping the evaluation, which carries the window state).
   */
  private async detectFailoverChurn(
    ctx: ConnectionContext,
    scope: string,
    timestamp: number,
    nodes: ClusterNode[],
  ): Promise<void> {
    const state = this.failoverChurnState.get(scope) ?? new Map();
    this.failoverChurnState.set(scope, state);

    const findings = evaluateFailoverChurn(state, nodes, timestamp);
    for (const finding of findings) {
      const severity =
        finding.severity === 'critical' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING;
      const prefix = finding.severity === 'critical' ? 'CRITICAL' : 'WARNING';
      const event: AnomalyEvent = {
        id: randomUUID(),
        timestamp,
        metricType: MetricType.FAILOVER_CHURN,
        anomalyType: AnomalyType.SPIKE,
        severity,
        value: finding.changes,
        baseline: 0,
        zScore: 0,
        stdDev: 0,
        threshold: FAILOVER_CHURN_MIN_CHANGES,
        message: `${prefix}: ${finding.message}`,
        resolved: false,
        connectionId: ctx.connectionId,
        nodeSubject: {
          nodeId: finding.ownerId,
          address: nodes.find((node) => node.id === finding.ownerId)?.address,
        },
      };
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
      await this.addAnomaly(event, ctx);
      acknowledgeChurnFinding(state, finding.shardKey, timestamp);
    }
  }

  /**
   * Primary without replicas (#714): a primary whose shard normally has
   * replicas has had no synced replica past the grace period. `self` is the
   * node's own CLUSTER NODES line, or null on a standalone node. `nodeAddr` is
   * set when the node is read through another connection's fan-out.
   */
  private async detectPrimaryWithoutReplicas(
    info: Record<string, string>,
    ctx: ConnectionContext,
    timestamp: number,
    self: ClusterNode | null,
    nodeAddr?: string,
  ): Promise<void> {
    this.sweepPrimaryReplicaShards(timestamp);
    if (!nodeAddr) this.ownReplicaShards.delete(ctx.connectionId);
    if (info.role !== 'master') return;

    let key: string;
    let slots: string | null = null;
    if (self) {
      const clusterKey = this.connectionClusterKeys.get(ctx.connectionId);
      if (!clusterKey || self.slots.length === 0) return;
      slots = canonicalSlotKey(self.slots);
      key = this.clusterShardReplicaKey(clusterKey, self);
      if (!nodeAddr) this.ownReplicaShards.set(ctx.connectionId, key);
    } else {
      const path = nodeAddr ? `node:${nodeAddr}` : `connection:${ctx.connectionId}`;
      key = this.primaryReplicaKeyOf(path, info, timestamp);
    }
    await this.reconcilePrimaryReplicaAlert(key);
    const state = this.primaryReplicaState.get(key) ?? createShardReplicaState(timestamp);
    this.primaryReplicaState.set(key, state);
    if (nodeAddr) this.primaryReplicaNodeKeys.set(state, topologyStateKey(ctx.connectionId, nodeAddr));
    const primaryId = self ? self.id : info.master_replid;
    if (primaryId) state.primaryId = primaryId;

    // A node that has not learnt its own address yet announces `:port`.
    const announced = self ? this.clientAddress(self.address) : '';
    const address =
      announced && !announced.startsWith(':') ? announced : (nodeAddr ?? `${ctx.host}:${ctx.port}`);
    const finding = evaluatePrimaryWithoutReplicas(
      state,
      {
        role: info.role,
        ownsSlots: self ? true : null,
        primary: self ? `${address} (${self.id.substring(0, 8)})` : address,
        slots,
        attached: this.parseNumber(info.connected_slaves) ?? 0,
        synced: syncedReplicaCount(info),
        persistenceOff: nodeAddr ? null : this.persistenceKnownOff(ctx.connectionId, info),
        observer: ctx.connectionId,
        timestamp,
      },
      this.primaryReplicaConfig,
    );

    if (finding) {
      const critical = finding.severity === 'critical';
      const event: AnomalyEvent = {
        id: randomUUID(),
        timestamp,
        metricType: MetricType.PRIMARY_WITHOUT_REPLICAS,
        anomalyType: AnomalyType.DROP,
        severity: critical ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
        value: finding.synced,
        baseline: finding.expected,
        zScore: 0,
        stdDev: 0,
        threshold: finding.expected,
        message: `${critical ? 'CRITICAL' : 'WARNING'}: ${finding.message}`,
        resolved: false,
        connectionId: ctx.connectionId,
        // A cluster event also names its primary: see adoptPrimaryReplicaEvents.
        dedupeKey: self ? `${key}@${self.id}` : key,
        ...(nodeAddr ? { nodeAddr } : {}),
      };
      this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
      this.primaryReplicaEvents.set(key, [
        ...(this.primaryReplicaEvents.get(key) ?? []),
        { id: event.id, connectionId: ctx.connectionId, level: finding.severity },
      ]);
      await this.addAnomaly(event, ctx);
    }

    if (state.alerted === 'none') {
      const events = this.primaryReplicaEvents.get(key) ?? [];
      this.primaryReplicaEvents.delete(key);
      for (const { id } of events) await this.resolveAnomalyOutcome(id);
    }
  }

  /**
   * State key of a cluster shard: its cluster and slot ranges. A reshard
   * changes the ranges, so a shard without a state of its own continues the
   * state last seen with the same primary. It keeps the expected replica
   * count and the open episode with its events, and a shard that took slots
   * from it starts on its own. An event is stored with the node ID of its
   * primary, so a state rebuilt from an open event after a restart is found
   * in the same way.
   */
  private clusterShardReplicaKey(clusterKey: string, self: ClusterNode): string {
    const prefix = `${clusterKey}:`;
    const key = prefix + canonicalSlotKey(self.slots);
    if (this.primaryReplicaState.has(key)) return key;
    const former = [...this.primaryReplicaState].find(
      ([candidate, state]) => candidate.startsWith(prefix) && state.primaryId === self.id,
    )?.[0];
    if (former === undefined) return key;
    this.primaryReplicaState.set(key, this.primaryReplicaState.get(former)!);
    this.primaryReplicaState.delete(former);
    const events = this.primaryReplicaEvents.get(former);
    if (events) {
      this.primaryReplicaEvents.set(key, events);
      this.primaryReplicaEvents.delete(former);
    }
    return key;
  }

  /**
   * State key of a primary outside a cluster: the replication ID it was first
   * seen with. Fan-out and the primary's own connection both read that ID, so
   * every path to one primary shares one state, and an event picked up after a
   * restart is under the key the next poll looks for. `path` is the connection
   * or fan-out address the primary is read through. A path keeps its state
   * when the ID changes: a restarted primary is still the same primary.
   */
  private primaryReplicaKeyOf(
    path: string,
    info: Record<string, string>,
    timestamp: number,
  ): string {
    const replid = info.master_replid;
    const used = this.primaryReplicaPaths.get(path);
    let key = used !== undefined && this.primaryReplicaState.has(used) ? used : undefined;
    if (key === undefined && replid) {
      const withReplid = (id: string) =>
        [...this.primaryReplicaState].find(([, state]) => state.primaryId === id);
      key = withReplid(replid)?.[0] ?? `replid:${replid}`;
      // A promoted replica reports the ID it replicated from as
      // `master_replid2`. It starts with the replica count that primary was
      // expected to have, so it alerts when the failover leaves it alone. The
      // count is copied, not shared: the former primary may still be observed.
      const former = withReplid(info.master_replid2 ?? '')?.[1];
      if (former && !this.primaryReplicaState.has(key)) {
        this.primaryReplicaState.set(key, {
          ...createShardReplicaState(timestamp),
          expectedReplicas: former.expectedReplicas,
          expectedSeenAt: former.expectedSeenAt,
        });
      }
    }
    key ??= path;
    this.primaryReplicaPaths.set(path, key);
    return key;
  }

  /**
   * An operator can resolve an event while the shard still has no synced
   * replica. The alert level then follows the events that are still open, so
   * the resolved level is raised again instead of staying silent for the rest
   * of the episode, as the other tracked detectors do.
   */
  private async reconcilePrimaryReplicaAlert(key: string): Promise<void> {
    const state = this.primaryReplicaState.get(key);
    const tracked = this.primaryReplicaEvents.get(key);
    if (!state || !tracked || state.alerted === 'none') return;
    const open: PrimaryReplicaEvent[] = [];
    for (const event of tracked) {
      const isOpen = await this.isTrackedEventOpen(
        event.id,
        event.connectionId,
        MetricType.PRIMARY_WITHOUT_REPLICAS,
      );
      if (isOpen) open.push(event);
    }
    // Another connection may have raised or closed an event in the meantime.
    if (open.length === tracked.length || this.primaryReplicaEvents.get(key) !== tracked) return;
    if (open.length > 0) this.primaryReplicaEvents.set(key, open);
    else this.primaryReplicaEvents.delete(key);
    state.alerted = open.some((event) => event.level === 'critical')
      ? 'critical'
      : open.length > 0
        ? 'warning'
        : 'none';
  }

  /**
   * True only when this node is known to persist nothing: AOF is off and
   * `save` is empty. `save` comes from the config-drift snapshot, so no extra
   * CONFIG GET is sent. Null when either value cannot be read.
   */
  private persistenceKnownOff(connectionId: string, info: Record<string, string>): boolean | null {
    const save = this.configSnapshot.get(connectionId)?.config.save;
    if (info.aof_enabled === undefined || save === undefined) return null;
    return info.aof_enabled === '0' && save === '';
  }

  /**
   * A shard no connection observes any more cannot keep its events current, so
   * they are closed. Its expected replica count is kept for the expectation
   * TTL: a primary that comes back alone after an outage must still alert.
   */
  private sweepPrimaryReplicaShards(timestamp: number): void {
    for (const [key, state] of [...this.primaryReplicaState]) {
      const nodeKey = this.primaryReplicaNodeKeys.get(state);
      const readEveryMs = nodeKey
        ? this.nodeReadIntervalMs(connectionOfStateKey(nodeKey), nodeKey)
        : this.getIntervalMs();
      const unobservedMs = Math.max(PRIMARY_REPLICA_UNOBSERVED_MS, 3 * readEveryMs);
      const idleMs = timestamp - state.lastSeenAt;
      if (idleMs <= unobservedMs) continue;
      this.closePrimaryReplicaEvents(key);
      if (idleMs <= this.primaryReplicaConfig.expectationTtlMs) {
        endPrimaryReplicaEpisode(state);
        continue;
      }
      this.primaryReplicaState.delete(key);
      for (const [path, used] of this.primaryReplicaPaths) {
        if (used === key) this.primaryReplicaPaths.delete(path);
      }
    }
  }

  private closePrimaryReplicaEvents(key: string): void {
    for (const { id } of this.primaryReplicaEvents.get(key) ?? []) this.closeLater(id);
    this.primaryReplicaEvents.delete(key);
  }

  /** After a restart, continue the episode of each open event instead of leaving it open for good. */
  private adoptPrimaryReplicaEvents(
    connectionId: string,
    open: StoredAnomalyEvent[],
    timestamp: number,
  ): void {
    for (const event of open) {
      // A cluster event is stored as `<state key>@<node ID of its primary>`.
      const [, shardKey, nodeId] = /^(cluster:.*)@(.*)$/.exec(event.dedupeKey ?? '') ?? [];
      const key = shardKey ?? event.dedupeKey;
      const tracked = key ? (this.primaryReplicaEvents.get(key) ?? []) : [];
      if (tracked.some((t) => t.id === event.id)) continue;
      if (!key) {
        this.closeLater(event.id);
        continue;
      }
      const level = event.severity === AnomalySeverity.CRITICAL ? 'critical' : 'warning';
      this.primaryReplicaEvents.set(key, [...tracked, { id: event.id, connectionId, level }]);
      const state = this.primaryReplicaState.get(key) ?? createShardReplicaState(timestamp);
      state.expectedReplicas = Math.max(state.expectedReplicas, event.baseline);
      state.zeroSince ??= event.timestamp;
      if (level === 'critical' || state.alerted === 'none') state.alerted = level;
      // Restore the primary, so the next poll finds this state: a cluster
      // shard whose slots changed since, or a primary outside a cluster read
      // through another connection. The key of the latter is its replication ID.
      if (nodeId) state.primaryId ??= nodeId;
      if (key.startsWith('replid:')) state.primaryId ??= key.slice('replid:'.length);
      // Until the shard is observed again, the adopting connection answers for it.
      state.observers.add(connectionId);
      this.primaryReplicaState.set(key, state);
      if (event.nodeAddr && !this.primaryReplicaNodeKeys.has(state)) {
        this.primaryReplicaNodeKeys.set(state, topologyStateKey(connectionId, event.nodeAddr));
      }
    }
  }

  private convertInfoToRecord(infoResponse: any): Record<string, string> {
    const info: Record<string, string> = {};

    // Flatten all sections into a single record
    for (const section of Object.values(infoResponse)) {
      if (typeof section === 'object' && section !== null) {
        Object.assign(info, section);
      }
    }

    // Convert all values to strings
    for (const key of Object.keys(info)) {
      if (typeof info[key] !== 'string') {
        info[key] = String(info[key]);
      }
    }

    return info;
  }

  private toStoredAnomalyEvent(anomaly: AnomalyEvent, ctx?: ConnectionContext): StoredAnomalyEvent {
    return {
      id: anomaly.id,
      timestamp: anomaly.timestamp,
      metricType: anomaly.metricType,
      anomalyType: anomaly.anomalyType,
      severity: anomaly.severity,
      value: anomaly.value,
      baseline: anomaly.baseline,
      stdDev: anomaly.stdDev,
      zScore: anomaly.zScore,
      threshold: anomaly.threshold,
      message: anomaly.message,
      correlationId: anomaly.correlationId,
      relatedMetrics: anomaly.relatedMetrics,
      replicaAddr: anomaly.replicaAddr,
      nodeAddr: anomaly.nodeAddr,
      ...(anomaly.node ? { node: anomaly.node } : {}),
      dedupeKey: anomaly.dedupeKey,
      commands: anomaly.commands,
      eventSequence: anomaly.eventSequence,
      kind: anomaly.kind,
      ...(anomaly.retryTrigger ? { retryTrigger: anomaly.retryTrigger } : {}),
      ...(anomaly.fleetEpisodeId ? { fleetEpisodeId: anomaly.fleetEpisodeId } : {}),
      ...(anomaly.fleetJoinedLate ? { fleetJoinedLate: true } : {}),
      ...(anomaly.clusterWide
        ? {
            clusterWide: true,
            affectedConnections: anomaly.affectedConnections,
            scopeConnections: anomaly.scopeConnections,
          }
        : {}),
      resolved: anomaly.resolved || false,
      resolvedAt: anomaly.resolvedAt,
      durationMs:
        anomaly.resolvedAt === undefined
          ? undefined
          : Math.max(0, anomaly.resolvedAt - anomaly.timestamp),
      sourceHost: ctx?.host || this.configService.get('database.host'),
      sourcePort: ctx?.port || this.configService.get('database.port'),
      connectionId: ctx?.connectionId || anomaly.connectionId,
      scopeId: anomaly.scopeId,
    };
  }

  private rememberIncidentEvent(anomaly: AnomalyEvent): void {
    const connectionId = anomaly.connectionId ?? '';
    const events = this.incidentEvents.get(connectionId) ?? [];
    let at = events.length;
    while (at > 0 && events[at - 1].timestamp > anomaly.timestamp) at -= 1;
    events.splice(at, 0, anomaly);
    this.incidentEventsById.set(anomaly.id, anomaly);
    const liveFrom = events[events.length - 1].timestamp - 2 * DEFAULT_INCIDENT_TIMELINE_OPTIONS.maxSpanMs;
    if (events.length > MAX_INCIDENT_EVENTS_PER_CONNECTION) {
      const stale = events.findIndex((event) => event.timestamp >= liveFrom);
      events
        .splice(0, stale === -1 ? events.length : stale)
        .forEach((event) => this.dropIncidentEvent(connectionId, event));
    }
    while (events.length > MAX_INCIDENT_EVENTS_PER_CONNECTION) {
      const at = this.incidentEventToEvict(events);
      const [evicted] = events.splice(at, 1);
      if (at === 0) this.dropIncidentEvent(connectionId, evicted);
      else this.incidentEventsById.delete(evicted.id);
      this.extendDroppedSpan(connectionId, evicted);
    }
    this.pruneDroppedSpans(connectionId, liveFrom);
    this.incidentEvents.set(connectionId, events);
    this.incidentsDirty = true;
  }

  private dropIncidentEvent(connectionId: string, evicted: AnomalyEvent): void {
    this.incidentEventsById.delete(evicted.id);
    const droppedThrough = this.incidentEventsDroppedThrough.get(connectionId) ?? evicted.timestamp;
    this.incidentEventsDroppedThrough.set(connectionId, Math.max(droppedThrough, evicted.timestamp));
  }

  private extendDroppedSpan(connectionId: string, evicted: AnomalyEvent): void {
    const gapMs = DEFAULT_INCIDENT_TIMELINE_OPTIONS.gapMs;
    const merged: DroppedSpan = {
      from: evicted.timestamp,
      through: evicted.timestamp,
      scopeId: evicted.scopeId,
    };
    const kept: DroppedSpan[] = [];
    for (const span of this.incidentEventsDroppedSpans.get(connectionId) ?? []) {
      if (
        span.scopeId === merged.scopeId &&
        span.from - merged.through <= gapMs &&
        merged.from - span.through <= gapMs
      ) {
        merged.from = Math.min(merged.from, span.from);
        merged.through = Math.max(merged.through, span.through);
      } else {
        kept.push(span);
      }
    }
    kept.push(merged);
    this.incidentEventsDroppedSpans.set(
      connectionId,
      kept.sort((a, b) => a.from - b.from),
    );
  }

  private pruneDroppedSpans(connectionId: string, liveFrom: number): void {
    const spans = this.incidentEventsDroppedSpans.get(connectionId);
    if (!spans) return;
    const live = spans.filter((span) => span.through >= liveFrom);
    if (live.length > 0) this.incidentEventsDroppedSpans.set(connectionId, live);
    else this.incidentEventsDroppedSpans.delete(connectionId);
  }

  private incidentEventToEvict(events: AnomalyEvent[]): number {
    const keys = events.map(signalKey);
    const first = new Map<string, number>();
    keys.forEach((key, i) => first.has(key) || first.set(key, i));
    const last = new Map(keys.map((key, i) => [key, i]));
    const middle = keys.findIndex((key, i) => first.get(key)! < i && i < last.get(key)!);
    return middle === -1 ? 0 : middle;
  }

  private forgetIncidentEvents(
    connectionId: string,
    forgotten: (anomaly: AnomalyEvent) => boolean,
  ): void {
    const events = this.incidentEvents.get(connectionId) ?? [];
    const kept = events.filter((a) => !forgotten(a));
    events
      .filter((a) => forgotten(a))
      .forEach((a) => this.incidentEventsById.delete(a.id));
    if (kept.length > 0) this.incidentEvents.set(connectionId, kept);
    else this.incidentEvents.delete(connectionId);
    this.incidentsDirty = true;
  }

  private findIncidentEvent(anomalyId: string): AnomalyEvent | undefined {
    return this.incidentEventsById.get(anomalyId);
  }

  private stamp(anomaly: AnomalyEvent, connectionId = anomaly.connectionId, readBy = connectionId): void {
    anomaly.scopeId ??= this.correlationScopeOf(connectionId) || undefined;
    anomaly.eventSequence ??= this.nextEventSequence++;
    this.stampNode(anomaly, connectionId, readBy);
  }

  private stampNode(anomaly: AnomalyEvent, connectionId: string | undefined, readBy = connectionId): void {
    const node = connectionId ? this.nodeInClusterView(anomaly, connectionId, readBy) : anomaly.node;
    if (node) anomaly.node = node;
    if (anomaly.peerNode && !anomaly.peerNode.shardId && readBy) {
      const directory = this.clusterNodeViews.view(this.nodeViewKeyOf(readBy))?.directory;
      const peer = resolveNodeRef(directory, { nodeId: anomaly.peerNode.nodeId });
      if (peer?.shardId) anomaly.peerNode = { ...anomaly.peerNode, shardId: peer.shardId };
    }
    delete anomaly.nodeSubject;
  }

  private nodeInClusterView(
    anomaly: EventNodeSource & Pick<AnomalyEvent, 'timestamp'>,
    connectionId: string,
    readBy = connectionId,
  ): ClusterNodeRef | undefined {
    const view = this.clusterNodeViews.view(this.nodeViewKeyOf(readBy));
    const staleMs = this.nodeViewStaleMs();
    const roleKnown = !view || Math.abs(anomaly.timestamp - view.readAt) <= staleMs;
    const own = this.clusterNodeViews.ownRole(connectionId);
    const ownRoleIsCurrent =
      own !== undefined &&
      (!view || own.readAt >= view.readAt || own.readAt === anomaly.timestamp) &&
      Math.abs(anomaly.timestamp - own.readAt) <= staleMs;
    return nodeOfEvent(
      anomaly,
      view?.directory,
      this.connectionRegistry.getObservedNodeId(connectionId),
      roleKnown,
      ownRoleIsCurrent ? own.role : undefined,
    );
  }

  private nodeViewStaleMs(): number {
    return Math.max(3 * this.getIntervalMs(), AnomalyService.NODE_VIEW_STALE_MS);
  }

  private nodeViewKeyOf(connectionId: string): string {
    return (
      this.clusterNodeViews.keyOf(connectionId) ?? this.connectionClusterKeys.get(connectionId) ?? connectionId
    );
  }

  private rememberClusterNodes(
    connectionId: string,
    nodes: ClusterNode[],
    shards: ClusterShard[] | undefined,
    readAt: number,
    shardsRead = true,
    publishOwnNode = true,
  ): void {
    const zones = this.connectionRegistry.getNodeAvailabilityZones(connectionId);
    const viewKey = this.clusterKeyOfNodes(nodes) ?? connectionId;
    this.clusterNodeViews.remember(
      connectionId,
      viewKey,
      nodes,
      readAt,
      () => withConfiguredZones(withShardMetadata(nodes, shards), zones),
      shardsRead,
    );
    const ownNodeId = ownNodeIdOf(nodes);
    if (ownNodeId && publishOwnNode) this.connectionRegistry.noteObservedNodeId(connectionId, ownNodeId);
    this.connectionRegistry.noteOutsideCluster(connectionId, false);
  }

  private savedMembershipOf(connectionId: string): string {
    const membership = this.connectionRegistry.getConfig(connectionId)?.membership;
    return membership ? `${membership.nodeId}:${membership.retiredAt ?? ''}` : '';
  }

  private takesTopologyRead(
    connectionId: string,
    info: Record<string, string>,
    timestamp: number,
    asksAhead: boolean,
  ): boolean {
    const hasTurn =
      this.clusterIdentity?.takeTopologyRead(
        connectionId,
        AnomalyService.TOPOLOGY_READS,
        timestamp,
        asksAhead,
        this.readerTopologyReadEveryMs(),
      ) ?? true;
    return (
      hasTurn ||
      !this.ownLineReads.has(connectionId) ||
      this.ownLineIsDue(connectionId, info) ||
      this.divergenceRoundIsDue(connectionId, timestamp) ||
      this.rebalanceFollowIsDue(connectionId, timestamp) ||
      this.holdsNewShardLoad(connectionId, timestamp) ||
      !this.hasLatestClusterNodes(connectionId, timestamp)
    );
  }

  private rebalanceFollowIsDue(connectionId: string, timestamp: number): boolean {
    const follower = this.slotMoveFollower;
    if (!follower?.followsWithOwnRead(connectionId)) return false;
    if (follower.followIsDue(connectionId, Date.now())) return true;
    return this.slotMigrationCheckIsDue(connectionId, timestamp);
  }

  private holdsNewShardLoad(connectionId: string, timestamp: number): boolean {
    return this.isNewShardLoad(connectionId, this.shardLoad?.getLatest(connectionId) ?? null, timestamp);
  }

  private isNewShardLoad(
    connectionId: string,
    sample: { timestamp: number } | null,
    timestamp: number,
  ): boolean {
    return (
      sample !== null &&
      sample.timestamp > (this.hotShardSampleAt.get(connectionId) ?? -Infinity) &&
      timestamp - sample.timestamp <= HOT_SHARD_BLIND_MS
    );
  }

  private divergenceRoundIsDue(connectionId: string, timestamp: number): boolean {
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    if (!this.topologyDivergenceSettings.enabled || !clusterKey) return false;
    if (!this.clusterIdentity?.isReader(connectionId)) return false;
    return this.topologyDivergence.roundIsDue(
      clusterKey,
      connectionId,
      timestamp,
      this.divergenceIntervalMs(),
      this.pollJitterMs(),
    );
  }

  private divergenceIntervalMs(): number {
    return Math.max(this.topologyDivergenceSettings.intervalMs, this.getIntervalMs());
  }

  private readerTopologyReadEveryMs(): number {
    return AnomalyService.READER_TOPOLOGY_READ_MS - this.pollJitterMs();
  }

  private pollJitterMs(): number {
    return this.getIntervalMs() / 2;
  }

  private hasOwnNodeFinding(connectionId: string): boolean {
    return (
      !!this.ownLineReads.get(connectionId)?.movesSlots ||
      this.waitsToWarnOfOrphanedKeys(connectionId) ||
      !!this.reshardSkewFirstSeen.get(connectionId)?.size
    );
  }

  private waitsToWarnOfOrphanedKeys(connectionId: string): boolean {
    const open = this.activeOrphanedSlots.get(connectionId);
    const seen = this.orphanedSlotFirstSeen.get(connectionId);
    return [...(seen?.keys() ?? [])].some((signature) => !open?.has(signature));
  }

  private ownLineIsDue(connectionId: string, info: Record<string, string>): boolean {
    const read = this.ownLineReads.get(connectionId);
    if (!read) return false;
    if (read.role !== info.role) return true;
    const shardKey = this.ownReplicaShards.get(connectionId);
    const shard = shardKey === undefined ? undefined : this.primaryReplicaState.get(shardKey);
    if (!shard) return false;
    if (shard.alerted !== 'none' || shard.zeroSince !== null) return true;
    return shard.expectedReplicas > 0 && syncedReplicaCount(info) === 0;
  }

  private ownReadAheadPolls(connectionId: string, intervalMs: number): number {
    const aheadPolls = this.ownTopologyReadPolls(connectionId, true, intervalMs);
    if (this.ownLineReads.get(connectionId)?.sawMoveAhead) return aheadPolls;
    return Math.min(this.ownTopologyReadPolls(connectionId, false, intervalMs), aheadPolls + 1);
  }

  private ownTopologyReadPolls(connectionId: string, readsAhead: boolean, intervalMs: number): number {
    return (
      this.clusterIdentity?.topologyReadPolls(
        connectionId,
        AnomalyService.TOPOLOGY_READS,
        readsAhead,
        intervalMs,
      ) ?? 1
    );
  }

  private hasLatestClusterNodes(connectionId: string, timestamp: number): boolean {
    const viewKey = this.clusterNodeViews.keyOf(connectionId);
    const readAt = viewKey === undefined ? undefined : this.clusterNodeViews.readAt(viewKey);
    return readAt !== undefined && timestamp - readAt <= this.nodeViewStaleMs();
  }

  private latestClusterNodes(connectionId: string, timestamp: number): readonly ClusterNode[] | undefined {
    if (!this.hasLatestClusterNodes(connectionId, timestamp)) return undefined;
    const viewKey = this.clusterNodeViews.keyOf(connectionId);
    return viewKey === undefined ? undefined : this.clusterNodeViews.nodes(viewKey)?.nodes;
  }

  private otherPrimariesOfCluster(connectionId: string, timestamp: number): TopologyScope | undefined {
    const latest = this.latestClusterNodes(connectionId, timestamp);
    if (!latest) return undefined;
    const ownNodeId = this.connectionRegistry.getObservedNodeId(connectionId);
    const isRegistered = this.registeredAddresses();
    const nodes = latest.map((node) =>
      node.flags.includes('myself')
        ? { ...node, flags: node.flags.filter((flag) => flag !== 'myself') }
        : node,
    );
    const isCovered: RegisteredAddress = (host, port, nodeId) =>
      nodeId === ownNodeId || isRegistered(host, port, nodeId);
    return withHeldTargets(
      clusterTargets(nodes, isCovered),
      this.ownTopologyScopes.get(connectionId),
      isCovered,
      nodes,
    );
  }

  private readIsCurrent(ctx: ConnectionContext, membershipAtRead: string): boolean {
    return (
      this.connectionRegistry.isRegisteredClient(ctx.connectionId, ctx.client) &&
      this.savedMembershipOf(ctx.connectionId) === membershipAtRead
    );
  }

  private forgetClusterNodes(connectionId: string): void {
    this.clusterNodeViews.forget(connectionId);
    this.connectionRegistry.noteObservedNodeId(connectionId, undefined);
    this.connectionRegistry.noteOutsideCluster(connectionId, false);
  }

  private async addAnomaly(
    anomaly: AnomalyEvent,
    ctx?: ConnectionContext,
    onDrop?: () => void,
  ): Promise<void> {
    const filedUnder = ctx?.connectionId || anomaly.connectionId;
    this.stamp(anomaly, filedUnder, (ctx && this.eventReaders.get(ctx)) ?? filedUnder);
    this.addRecentAnomaly(anomaly, filedUnder);
    this.rememberIncidentEvent(anomaly);

    if (ctx) this.anomalyContexts.set(anomaly, ctx);
    this.rememberClusterAlertAudience(anomaly, ctx);
    this.countAnomaly(anomaly, this.anomalyConnectionId(anomaly));

    try {
      await this.persistAnomaly(anomaly, ctx);
    } catch (err) {
      this.logger.error('Failed to persist anomaly event:', err);
      this.persistenceOutbox.enqueueSave(anomaly, ctx, Date.now(), () => {
        anomaly.resolved = true;
        anomaly.resolvedAt = Date.now();
        this.incidentsDirty = true;
        onDrop?.();
      });
    }
  }

  private async addSpikeAnomaly(anomaly: AnomalyEvent, ctx: ConnectionContext): Promise<void> {
    anomaly.connectionId ??= ctx.connectionId;
    this.spikeContexts.set(anomaly, ctx);
    this.fleetSpikes.offer(anomaly);
    await this.spikeSaves.get(anomaly);
  }

  private emitSpikeAnomaly(anomaly: AnomalyEvent, notify: boolean, audience: string[] = []): void {
    if (!notify) {
      this.anomalySaveHooks.set(anomaly, (stored) => {
        if (audience.length === 0) return;
        this.anomalyWebhookSink?.dispatchScopedAnomalyWebhook(stored, audience).catch((err) => {
          this.logger.error(`Failed to dispatch webhook for anomaly ${anomaly.id}`, err);
        });
      });
    } else if (audience.length > 0) {
      this.clusterAlertAudiences.set(anomaly, audience);
    }
    const save = this.addAnomaly(anomaly, this.spikeContexts.get(anomaly)).catch((err) => {
      this.logger.error(`Failed to save spike anomaly ${anomaly.id}`, err);
    });
    this.spikeSaves.set(anomaly, save);
    this.pendingSpikeSaves.add(save);
    void save.finally(() => this.pendingSpikeSaves.delete(save));
  }

  private nodeKeyOf(connectionId: string): string {
    return (
      this.connectionRegistry.getObservedNodeId(connectionId) ??
      this.connectionRegistry.getConfig(connectionId)?.membership?.nodeId ??
      connectionId
    );
  }

  private updateFleetLeader(leader: AnomalyEvent): void {
    if (this.automaticRaftLeaderClose(leader.id)) this.reopenRaftLeader(leader);
    this.persistAnomaly(leader, this.spikeContexts.get(leader)).catch((err) => {
      this.logger.error(`Failed to update fleet alert ${leader.id}`, err);
      this.persistenceOutbox.enqueueRewrite(leader, Date.now());
    });
  }

  private nodesAmong(connectionIds: string[]): number {
    return new Set(connectionIds.map((id) => this.nodeKeyOf(id))).size;
  }

  private connectionsInScope(scope: string): string[] {
    return this.connectionRegistry
      .list()
      .map(({ id }) => id)
      .filter((id) => this.correlationScopeOf(id) === scope);
  }

  private async addLatchedAnomaly(
    anomaly: AnomalyEvent,
    ctx: ConnectionContext | undefined,
    scope: string,
    rearm: () => void,
    forget?: () => void,
  ): Promise<void> {
    const latch = `${anomaly.metricType}:${scope}`;
    this.latchHolders.set(latch, anomaly.id);
    this.anomalyLatches.set(anomaly, latch);
    await this.addAnomaly(anomaly, ctx, () => {
      forget?.();
      if (this.releaseLatch(anomaly)) rearm();
    });
  }

  private releaseLatch(anomaly: AnomalyEvent): boolean {
    const latch = this.anomalyLatches.get(anomaly);
    if (latch === undefined || this.latchHolders.get(latch) !== anomaly.id) return false;
    this.latchHolders.delete(latch);
    return true;
  }

  // Read when the alert is raised, not when it is saved: a save the outbox
  // retries can run after the reader was removed.
  private rememberClusterAlertAudience(anomaly: AnomalyEvent, ctx?: ConnectionContext): void {
    const reader = ctx && this.eventReaders.get(ctx);
    if (!reader) return;
    const others = (this.clusterIdentity?.otherClusterConnections(reader) ?? [])
      .map(({ connectionId }) => connectionId)
      .filter((connectionId) => connectionId !== ctx.connectionId);
    if (others.length > 0) this.clusterAlertAudiences.set(anomaly, others);
  }

  // The context for an alert about the whole cluster. It is a copy even when the
  // reader files under its own id: eventReaders is what tells these alerts apart
  // from the reader's per-connection ones, which use the original.
  private clusterEventContext(ctx: ConnectionContext): ConnectionContext {
    if (!this.clusterIdentity) return ctx;
    const filedUnder = this.clusterIdentity.eventConnectionOf(ctx.connectionId);
    const config = filedUnder === ctx.connectionId ? null : this.connectionRegistry.getConfig(filedUnder);
    const filed = config
      ? {
          ...ctx,
          connectionId: filedUnder,
          connectionName: config.name ?? ctx.connectionName,
          host: config.host ?? ctx.host,
          port: config.port ?? ctx.port,
        }
      : { ...ctx };
    this.eventReaders.set(filed, ctx.connectionId);
    return filed;
  }

  private clusterScopeOf(connectionId: string): string {
    return this.clusterIdentity?.clusterKeyOf(connectionId) ?? connectionId;
  }

  private readsForCluster(connectionId: string, timestamp: number, readIsCurrent: boolean): boolean {
    const identity = this.clusterIdentity;
    if (!identity) return true;
    if (!readIsCurrent) return false;
    const scope = identity.clusterKeyOf(connectionId);
    const previous = this.clusterScopes.get(connectionId);
    this.clusterScopes.set(connectionId, scope);
    this.clusterScopeReadAt.set(connectionId, timestamp);
    if (previous !== undefined && previous !== scope) this.clusterScopesLeft.set(connectionId, previous);
    const left = this.clusterScopesLeft.get(connectionId);
    if (left !== undefined && !this.isScopeRead(left, timestamp)) {
      this.clusterScopesLeft.delete(connectionId);
      this.moveClusterScope(left, scope);
    }
    return identity.claimReader(
      connectionId,
      timestamp,
      this.dialsDataNodes(connectionId),
      this.getIntervalMs(),
    );
  }

  private followClusterJoins(): void {
    this.stopFollowingClusterJoins?.();
    this.stopFollowingClusterJoins = this.clusterIdentity?.onKeysJoined((from, to) =>
      this.joinClusterScope(from, to),
    );
  }

  private joinClusterScope(from: string, to: string): void {
    this.moveClusterScope(from, to);
    for (const [member, key] of this.clusterScopes) {
      if (key === from) this.clusterScopes.set(member, to);
    }
  }

  private isScopeRead(scope: string, now: number): boolean {
    const graceMs = readerGraceMs(this.getIntervalMs());
    return [...this.clusterScopeReadAt].some(
      ([connectionId, readAt]) => now - readAt <= graceMs && this.clusterScopeOf(connectionId) === scope,
    );
  }

  private moveClusterScope(from: string, to: string): void {
    this.clusterScopeMoves += 1;
    // Two scopes that each raised a warning for one signature keep one: close the other.
    for (const eventIdsByScope of [this.replicaSlotEventIds, this.failureDomainEventIds]) {
      const kept = eventIdsByScope.get(to);
      for (const [signature, id] of eventIdsByScope.get(from) ?? []) {
        const keptId = kept?.get(signature);
        if (keptId !== undefined && keptId !== id) this.closeLater(id);
      }
    }
    for (const firstSeen of this.clusterFirstSeenState()) {
      const keptSeen = firstSeen.get(to);
      for (const [signature, seenAt] of firstSeen.get(from) ?? []) {
        if (keptSeen && seenAt < (keptSeen.get(signature) ?? -Infinity)) keptSeen.set(signature, seenAt);
      }
    }
    const bringsOldRows = (this.legacyReplicaSlotEvents.get(from)?.length ?? 0) > 0;
    for (const state of this.clusterScopedState()) {
      if (!state.has(from)) continue;
      state.set(to, this.joinedScopeState(state.get(to), state.get(from)));
      state.delete(from);
    }
    if (bringsOldRows) this.legacyReplicaSlotRead.delete(to);
    this.replicaSlotRotation.forget(from);
  }

  private joinedScopeState(kept: unknown, joined: unknown): unknown {
    if (kept === undefined || kept === joined) return joined;
    if (kept instanceof Set && joined instanceof Set) {
      joined.forEach((value) => kept.add(value));
      this.mergedScopeState.set(joined, kept);
      return kept;
    }
    if (kept instanceof Map && joined instanceof Map) {
      joined.forEach((value, key) => {
        if (!kept.has(key)) kept.set(key, value);
      });
      this.mergedScopeState.set(joined, kept);
      return kept;
    }
    if (Array.isArray(kept) && Array.isArray(joined)) return [...kept, ...joined];
    return kept;
  }

  private liveScopeState<S extends object>(state: S): S {
    let live = state;
    for (let next = this.mergedScopeState.get(live); next !== undefined; next = this.mergedScopeState.get(live)) {
      live = next as S;
    }
    return live;
  }

  private asksReplicasForOwnLine(connectionId: string): boolean {
    return Boolean(this.clusterDiscovery) && this.dialsDataNodes(connectionId);
  }

  private leaveClusterScope(connectionId: string): string | undefined {
    const scope = this.clusterScopes.get(connectionId) ?? connectionId;
    this.clusterScopes.delete(connectionId);
    this.clusterScopeReadAt.delete(connectionId);
    this.clusterScopesLeft.delete(connectionId);
    return [...this.clusterScopes.values()].includes(scope) ? undefined : scope;
  }

  private forgetClusterScope(scope: string): void {
    for (const id of this.emptyShardPrimaryEventIds.get(scope)?.values() ?? []) {
      this.emptyShardPrimaryEventOwners.delete(id);
    }
    this.clusterScopedState().forEach((state) => state.delete(scope));
    this.replicaSlotRotation.forget(scope);
  }

  private clusterScopedState(): Array<Map<string, unknown>> {
    return [
      this.activeTopologyConflicts,
      this.emptyShardPrimaryFindings,
      this.emptyShardPrimaryFirstSeen,
      this.emptyShardPrimaryEventIds,
      this.stuckReplicaFirstSeen,
      this.activeStuckReplicas,
      this.hostnameStalenessFirstSeen,
      this.activeHostnameStaleness,
      this.failureDomainFirstSeen,
      this.activeFailureDomains,
      this.failureDomainEventIds,
      this.failureDomainEventOwners,
      this.failureDomainEventMessages,
      this.failureDomainAdopted,
      this.failureDomainZonesSeen,
      this.ghostMemberFirstSeen,
      this.activeGhostMembers,
      this.ghostMemberFindings,
      this.ghostHistories,
      this.ghostHistoryReaders,
      this.failoverChurnState,
      this.replicaSlotFirstSeen,
      this.activeReplicaSlotAnomalies,
      this.replicaSlotFindings,
      this.replicaSlotEventIds,
      this.replicaFanoutUnreachable,
      this.replicaSlotUnreachable,
      this.legacyReplicaSlotRead,
      this.legacyReplicaSlotEvents,
      this.replicaSlotEventOwners,
    ];
  }

  private clusterFirstSeenState(): Array<Map<string, Map<string, number>>> {
    return [
      this.emptyShardPrimaryFirstSeen,
      this.stuckReplicaFirstSeen,
      this.hostnameStalenessFirstSeen,
      this.failureDomainFirstSeen,
      this.ghostMemberFirstSeen,
      this.replicaSlotFirstSeen,
    ];
  }

  private connectionClaims<T>(byConn: Map<string, T>, connectionId: string, create: () => T): T {
    const existing = byConn.get(connectionId);
    if (existing !== undefined) return existing;
    const claims = create();
    byConn.set(connectionId, claims);
    return claims;
  }

  private persistAnomaly(anomaly: AnomalyEvent, ctx?: ConnectionContext): Promise<boolean> {
    const { id } = anomaly;
    const save = (this.saveTails.get(id) ?? Promise.resolve()).then(() =>
      this.writeAnomaly(anomaly, ctx),
    );
    const tail = save
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.saveTails.get(id) === tail) this.saveTails.delete(id);
      });
    this.saveTails.set(id, tail);
    return save;
  }

  private async writeAnomaly(anomaly: AnomalyEvent, ctx?: ConnectionContext): Promise<boolean> {
    const context = ctx ?? this.anomalyContexts.get(anomaly);
    const connectionId = context?.connectionId || anomaly.connectionId;
    if (!connectionId) return false;
    const wasResolved = anomaly.resolved;
    const firstSave = !anomaly.persisted;
    const stored = this.toStoredAnomalyEvent(anomaly, context);
    await this.storage.saveAnomalyEvent(stored, connectionId);
    anomaly.persisted = true;
    this.releaseLatch(anomaly);
    if (firstSave) {
      const dedicatedHook = this.anomalySaveHooks.get(anomaly);
      dedicatedHook?.(this.withServedNode(stored));
      this.announceSaved(anomaly, { ...stored, connectionId });
      if (!dedicatedHook) {
        const audience = this.clusterAlertAudiences.get(anomaly);
        const alert: Parameters<AnomalyWebhookSink['dispatchAnomalyWebhook']> = audience
          ? [this.withServedNode(stored), audience]
          : [this.withServedNode(stored)];
        this.anomalyWebhookSink?.dispatchAnomalyWebhook(...alert).catch((err) => {
          this.logger.error(`Failed to dispatch webhook for anomaly ${anomaly.id}`, err);
        });
      }
    }
    const onCloseDrop = this.persistenceOutbox.settleSave(anomaly.id);
    if (anomaly.resolved && !wasResolved) {
      const now = Date.now();
      this.persistenceOutbox.enqueueResolve(anomaly.id, anomaly.resolvedAt ?? now, now, onCloseDrop);
    }
    return stored.resolved;
  }

  private announceSaved(anomaly: AnomalyEvent, saved: SavedAnomaly): void {
    if (anomaly.resolved || Date.now() - anomaly.timestamp > ANOMALY_ANNOUNCE_MAX_AGE_MS) return;
    this.anomalySaved?.publish(saved);
  }

  private async correlationTick(): Promise<void> {
    if (!this.correlationTicking) {
      this.correlationTicking = true;
      this.scopeSeeds = this.seedsByClusterKey();
      try {
        await this.correlateAnomalies();
        await this.tickIncidentTimelines().catch((err) => {
          this.logger.error('Failed to build incident timelines:', err);
        });
      } finally {
        this.scopeSeeds = null;
        this.correlationTicking = false;
      }
    }
    await this.outboxTick();
  }

  private async outboxTick(): Promise<void> {
    if (this.outboxDraining) return;
    this.outboxDraining = true;
    try {
      await this.drainPersistenceOutbox();
    } finally {
      this.outboxDraining = false;
    }
  }

  private async drainPersistenceOutbox(): Promise<void> {
    await this.sweepRemovedConnections();
    await this.retryRaftLeaderChecks();
    await this.retryGroupSaves();
    for (const entry of this.persistenceOutbox.due(Date.now())) {
      if (!this.persistenceOutbox.isCurrent(entry)) continue;
      if (!(await this.retryPersistence(entry))) return;
    }
  }

  private async retryGroupSaves(): Promise<void> {
    for (const [correlationId, { group, connectionId }] of this.unsavedGroups) {
      try {
        await this.storage.saveCorrelatedGroup(group, connectionId);
        this.unsavedGroups.delete(correlationId);
      } catch (err) {
        this.logger.debug(
          `Retry of group ${correlationId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
    }
  }

  private async saveGroup(group: StoredCorrelatedGroup, connectionId: string): Promise<void> {
    try {
      await this.storage.saveCorrelatedGroup(group, connectionId);
    } catch (err) {
      this.logger.error('Failed to persist correlated group:', err);
      if (this.unsavedGroups.size >= this.maxRecentGroups) {
        const oldest = this.unsavedGroups.keys().next().value as string;
        this.unsavedGroups.delete(oldest);
        this.logger.warn(`Dropping unsaved correlated group ${oldest}: queue is full`);
      }
      this.unsavedGroups.set(group.correlationId, { group, connectionId });
    }
  }

  private async retryRaftLeaderSave(entry: PendingSave): Promise<boolean> {
    const outcome = await this.closeRaftLeader(entry.id, async () =>
      (await this.persistAnomaly(entry.anomaly, entry.ctx)) ? 'resolved' : 'retry',
    );
    if (outcome === 'resolved') {
      await this.closeLanded(entry.id);
      return true;
    }
    if (outcome === 'held') {
      this.reopenRaftLeader(entry.anomaly);
      try {
        await this.persistAnomaly(entry.anomaly, entry.ctx);
        return true;
      } catch {
        this.persistenceOutbox.defer(entry.id, Date.now());
        return false;
      }
    }
    this.persistenceOutbox.defer(entry.id, Date.now());
    return false;
  }

  private automaticRaftLeaderClose(id: string): boolean {
    const close = this.raftCloses.get(id);
    return close !== undefined && !close.leaderId && this.connectionRegistry.getConfig(close.connectionId) !== undefined;
  }

  private reopenRaftLeader(leader: AnomalyEvent): void {
    this.raftCloses.delete(leader.id);
    this.persistenceOutbox.dropClose(leader.id);
    leader.resolved = false;
    leader.resolvedAt = undefined;
  }

  private async retryPersistence(entry: OutboxEntry): Promise<boolean> {
    const leaderClose = this.automaticRaftLeaderClose(entry.id);
    if (entry.kind === 'resolve') {
      let outcome = leaderClose ? await this.closeRaftLeader(entry.id) : await this.resolveAnomalyOutcome(entry.id);
      if (outcome === 'held' && this.dismissals.has(entry.id)) outcome = await this.resolveAnomalyOutcome(entry.id);
      if (outcome === 'resolved') await this.closeLanded(entry.id);
      if (outcome !== 'retry') {
        this.raftCloses.delete(entry.id);
        this.dismissals.delete(entry.id);
        this.persistenceOutbox.settle(entry.id);
        return true;
      }
      this.persistenceOutbox.defer(entry.id, Date.now());
      return this.persistenceOutbox.isRowMissing(entry.id);
    }
    if (entry.anomaly.persisted && !entry.rewrite && !entry.anomaly.resolved) {
      this.persistenceOutbox.settle(entry.id);
      return true;
    }
    if (leaderClose && entry.anomaly.resolved) return this.retryRaftLeaderSave(entry);
    try {
      const savedResolved = await this.persistAnomaly(entry.anomaly, entry.ctx);
      if (savedResolved) await this.closeLanded(entry.id);
      return true;
    } catch (err) {
      this.logger.debug(
        `Retry of anomaly ${entry.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.persistenceOutbox.defer(entry.id, Date.now());
      return false;
    }
  }

  // The connection an anomaly is stored and counted under: its poll context's,
  // else its own. The counter and the summary gauges both use this.
  private anomalyConnectionId(anomaly: AnomalyEvent): string | undefined {
    return this.anomalyContexts.get(anomaly)?.connectionId || anomaly.connectionId;
  }

  private countAnomaly(anomaly: AnomalyEvent, connectionId: string | undefined): void {
    // Metrics/telemetry emits are best-effort: a failure in the Prometheus counter
    // or the OTLP dispatch must never abort recording/persisting the anomaly, and
    // must never propagate out of addAnomaly (that would let one detector's emit
    // failure abort a later detector in the same poll — e.g. a churn-warning throw
    // skipping quorum-loss detection).
    try {
      this.prometheusService.incrementAnomalyEvent(
        anomaly.severity,
        anomaly.metricType,
        anomaly.anomalyType,
        connectionId,
      );
    } catch (err) {
      this.logger.error('Failed to increment anomaly metric:', err);
    }
    // OTLP export is decoupled from the Pro webhook: mirroring is its own opt-in
    // channel (gated only by the OTEL_* env vars inside the dispatcher, which
    // no-ops when disabled), so an operator can ship anomalies to their OTLP
    // collector without also configuring/enabling a webhook. Intentionally
    // broader than the webhook path too: OTLP includes command_p99 anomalies,
    // which are delivered as latency.regression.detected instead.
    try {
      this.otelEvents?.dispatch(
        WebhookEventType.ANOMALY_DETECTED,
        {
          severity: anomaly.severity,
          metricType: anomaly.metricType,
          anomalyType: anomaly.anomalyType,
        },
        connectionId,
      );
    } catch (err) {
      this.logger.error('Failed to dispatch anomaly OTLP event:', err);
    }
  }

  reportLatencyDegraded(connectionId: string, degraded: boolean | null): void {
    if (degraded === null) {
      this.latencyDegraded.delete(connectionId);
    } else {
      this.latencyDegraded.set(connectionId, { degraded, reportedAt: Date.now() });
    }
  }

  private freshLatencyVerdict(connectionId: string): boolean | undefined {
    const verdict = this.latencyDegraded.get(connectionId);
    if (verdict === undefined) return undefined;
    const age = Date.now() - verdict.reportedAt;
    return age <= RETRY_AMP_LATENCY_VERDICT_TTL_MS ? verdict.degraded : undefined;
  }

  stampExternalAnomaly(event: AnomalyEvent): void {
    this.stamp(event);
  }

  ingestExternalAnomaly(event: AnomalyEvent): void {
    if (this.recentAnomalies.some((a) => a.id === event.id)) return;
    const ingested = { ...event, persisted: true };
    this.stampExternalAnomaly(ingested);
    this.addRecentAnomaly(ingested);
    this.rememberIncidentEvent(ingested);
    this.countAnomaly(event, event.connectionId);
    this.announceSaved(event, event);
  }

  private reportClusterStateChange(
    ctx: ConnectionContext,
    lastState: string,
    clusterState: string,
    clusterInfo: Record<string, string>,
  ): void {
    const identity = this.clusterIdentity;
    const signature = clusterStateSignature(clusterState);
    const stateChangedAt = this.clusterStateChangedAt.get(ctx.connectionId);
    if (
      identity &&
      !identity.claimFailover(identity.clusterKeyOf(ctx.connectionId), signature, Date.now(), stateChangedAt)
    ) {
      return;
    }
    const filedUnder = identity?.eventConnectionOf(ctx.connectionId) ?? ctx.connectionId;
    const filedConfig = filedUnder === ctx.connectionId ? ctx : this.connectionRegistry.getConfig(filedUnder);
    const slotsFailed = parseInt(clusterInfo.cluster_slots_fail) || 0;
    const knownNodes = parseInt(clusterInfo.cluster_known_nodes) || 0;
    const outageReasons = slotsFailed > 0 ? ['cluster_state', 'slot_failures'] : ['cluster_state'];
    if (identity && clusterState === 'fail') {
      try {
        this.otelEvents?.dispatch(
          WebhookEventType.CLUSTER_FAILOVER,
          {
            clusterState,
            slotsFailed,
            knownNodes,
            reasons: outageReasons.join(','),
          },
          filedUnder,
        );
      } catch (err) {
        this.logger.error('Failed to dispatch cluster.failover OTLP event', err);
      }
    }
    this.webhookEventsProService
      ?.dispatchClusterFailover({
        clusterState,
        previousState: lastState,
        reasons: clusterState === 'fail' ? outageReasons : undefined,
        slotsAssigned: parseInt(clusterInfo.cluster_slots_assigned) || 0,
        slotsFailed,
        knownNodes,
        timestamp: Date.now(),
        instance: { host: filedConfig?.host ?? ctx.host, port: filedConfig?.port ?? ctx.port },
        connectionId: filedUnder,
        alsoScopedTo: identity?.otherClusterConnections(ctx.connectionId),
      })
      .catch((err) => {
        this.logger.error('Failed to dispatch cluster.failover webhook', err);
      });
  }

  private rememberClusterKey(connectionId: string, nodes: ClusterNode[], readIsCurrent: boolean): void {
    if (readIsCurrent) this.clusterIdentity?.observe(connectionId, nodes);
    const clusterKey = this.clusterKeyOfNodes(nodes);
    if (!clusterKey) {
      this.forgetClusterKey(connectionId);
      return;
    }
    const nodeIds = nodes.map((node) => node.id);
    const previousView = this.clusterViews.get(connectionId);
    this.clusterViews.set(connectionId, new Set(nodeIds));
    nodeIds.forEach((id) => this.clusterKeyByNode.set(id, clusterKey));
    this.connectionClusterKeys.set(connectionId, clusterKey);
    if (previousView) this.releaseClusterNodes(previousView);
  }

  private clusterKeyOfNodes(nodes: readonly ClusterNode[]): string | undefined {
    const liveKey = clusterKeyFromNodes(nodes);
    if (!liveKey) return undefined;
    return nodes.map((node) => this.clusterKeyByNode.get(node.id)).find(Boolean) ?? liveKey;
  }

  private holdsNodeOfCluster(nodes: readonly ClusterNode[], clusterKey: string): boolean {
    if (this.clusterKeyOfNodes(nodes) !== clusterKey) return false;
    return nodes.some((node) => this.clusterKeyByNode.get(node.id) === clusterKey);
  }

  private releaseClusterNodes(nodeIds: ReadonlySet<string>): void {
    const views = [...this.clusterViews.values()];
    for (const nodeId of nodeIds) {
      if (!views.some((view) => view.has(nodeId))) this.clusterKeyByNode.delete(nodeId);
    }
  }

  private async learnClusterKey(ctx: ConnectionContext, readAt: number): Promise<void> {
    try {
      const membershipAtRead = this.savedMembershipOf(ctx.connectionId);
      const nodes = await withTimeout(
        ctx.client.getClusterNodes(),
        this.infoTimeoutMs,
        'CLUSTER NODES timed out',
      );
      this.rememberClusterKey(ctx.connectionId, nodes, this.readIsCurrent(ctx, membershipAtRead));
      this.rememberClusterNodes(
        ctx.connectionId,
        nodes,
        undefined,
        readAt,
        false,
        this.readIsCurrent(ctx, membershipAtRead),
      );
    } catch (err) {
      this.logger.debug(
        `Failed to read cluster nodes for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private forgetClusterKey(connectionId: string): void {
    const view = this.clusterViews.get(connectionId);
    this.clusterViews.delete(connectionId);
    this.connectionClusterKeys.delete(connectionId);
    if (view) this.releaseClusterNodes(view);
  }

  private seedIdOf(connectionId: string): string | undefined {
    return this.connectionRegistry.getConfig(connectionId)?.membership?.seedId;
  }

  private seedsByClusterKey(): Map<string, string> {
    const seeds = new Map<string, string>();
    for (const [peer, clusterKey] of this.connectionClusterKeys) {
      if (seeds.has(clusterKey)) continue;
      const seedId = this.seedIdOf(peer);
      if (seedId) seeds.set(clusterKey, seedId);
    }
    return seeds;
  }

  private correlationScopeOf(
    connectionId: string | undefined,
    seeds?: Map<string, string>,
  ): string {
    if (!connectionId) return '';
    const membership = this.connectionRegistry.getConfig(connectionId)?.membership;
    if (membership) {
      return membership.group ? `${membership.seedId}/${membership.group}` : membership.seedId;
    }
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    if (!clusterKey) return connectionId;
    if (this.connectionRegistry.listMembers(connectionId).length > 0) return connectionId;
    return (seeds ?? this.scopeSeeds ?? this.seedsByClusterKey()).get(clusterKey) ?? clusterKey;
  }

  private incidentRecoveryProbe: RecoveryProbe = (signal) => this.probeRecovery(signal, true);
  private incidentHistoryProbe: RecoveryProbe = (signal) => this.probeRecovery(signal, false);
  private nextFiringCache = new Map<string, CachedFiring>();
  private nextFiringInFlight = new Map<string, Promise<AnomalyEvent | null>>();
  private skippedNextFirings = new Map<string, number>();

  private probeRecovery(
    signal: Parameters<RecoveryProbe>[0],
    remember: boolean,
  ): ReturnType<RecoveryProbe> {
    const settledAt = signal.since + DEFAULT_INCIDENT_TIMELINE_OPTIONS.settleMs;
    const key = `${signal.connectionId}\u0000${signal.metricType}\u0000${signal.since}`;
    const recovered = this.observedRecoveries.get(key);
    if (recovered !== undefined && (signal.until === null || recovered < signal.until)) {
      return recovered;
    }
    const observedFrom =
      signal.until === null ? (this.observedOpenThrough.get(key) ?? settledAt) : settledAt;
    const buffer = this.buffers.get(signal.connectionId)?.get(signal.metricType);
    const samples = buffer?.isReady() ? buffer.getSamples() : [];
    if (!buffer || samples.length === 0 || samples[0].timestamp > observedFrom) {
      if (POINT_IN_TIME_METRICS.has(signal.metricType)) {
        const quietAt = signal.since + POINT_IN_TIME_QUIET_MS;
        if (signal.until !== null && signal.until <= quietAt) return null;
        if (!this.buffers.has(signal.connectionId) || signal.kind !== 'sustained_degradation') {
          return undefined;
        }
        return signal.now < quietAt ? undefined : quietAt;
      }
      return !buffer && RESOLVER_BACKED_METRICS.has(signal.metricType) ? null : undefined;
    }
    const warningZ =
      this.detectors.get(signal.connectionId)?.get(signal.metricType)?.getConfig().warningZScore ??
      2;
    const inBand = (value: number) => {
      if (signal.stdDev > 0) return Math.abs(value - signal.baseline) / signal.stdDev < warningZ;
      if (signal.baseline === 0 && signal.threshold > 0) return value < signal.threshold;
      return (
        Math.abs(value - signal.baseline) <=
        Math.abs(signal.baseline) * FLAT_BASELINE_RECOVERY_TOLERANCE
      );
    };
    const backInBand = samples.find(
      (s) =>
        s.timestamp >= settledAt &&
        (signal.until === null || s.timestamp < signal.until) &&
        inBand(s.value),
    );
    if (backInBand) {
      if (remember) {
        this.observedOpenThrough.delete(key);
        this.rememberIncidentObservation(this.observedRecoveries, key, backInBand.timestamp);
      }
      return backInBand.timestamp;
    }
    const newest = samples[samples.length - 1].timestamp;
    const gapFrom = signal.until === null ? newest : observedFrom;
    if (!this.observedWithoutGap(samples, gapFrom, signal.until ?? signal.now)) {
      return undefined;
    }
    if (remember && signal.until === null) {
      this.rememberIncidentObservation(this.observedOpenThrough, key, newest);
    }
    return null;
  }

  private observedWithoutGap(samples: readonly MetricSample[], from: number, end: number): boolean {
    const maxGapMs = MAX_MISSED_RECOVERY_POLLS * this.getIntervalMs();
    let previous = samples[0].timestamp;
    for (const sample of samples) {
      if (sample.timestamp >= end) break;
      if (sample.timestamp > from && sample.timestamp - previous > maxGapMs) return false;
      previous = sample.timestamp;
    }
    return end - previous <= maxGapMs;
  }

  private rememberIncidentObservation(
    observations: Map<string, number>,
    key: string,
    at: number,
  ): void {
    observations.delete(key);
    observations.set(key, at);
    if (observations.size > this.maxRecentEvents) {
      observations.delete(observations.keys().next().value!);
    }
  }

  private async seedIncidentBoundaries(startTime: number): Promise<boolean> {
    try {
      this.liveBoundaries = await this.storage.getIncidentBoundaries({
        startTime: startTime - DEFAULT_INCIDENT_TIMELINE_OPTIONS.maxSpanMs,
      });
      this.incidentsDirty = true;
      const known = new Set([...this.incidentEvents.values()].flat().map((a) => a.id));
      const stored = await this.storedAnomaliesInRange(undefined, startTime, undefined);
      stored
        .filter((a) => !known.has(a.id))
        .sort((a, b) => a.timestamp - b.timestamp)
        .forEach((a) => this.rememberIncidentEvent({ ...a, persisted: true }));
      return true;
    } catch (err) {
      this.logger.warn(`Failed to read incident boundaries: ${err}`);
      return false;
    }
  }

  private async storeIncidentBoundaries(windowStart: number): Promise<void> {
    const key = (scope: string, startedAt: number) => `${scope}\u0000${startedAt}`;
    const known = new Set(this.liveBoundaries.map((b) => key(b.scopeId, b.startedAt)));
    const anchor = (incident: IncidentTimeline) =>
      incidentStartOf(incident.incidentId) ?? incident.startedAt;
    const incidents = new Map(
      this.liveIncidents.map((incident) => [key(incident.scope, anchor(incident)), incident]),
    );
    const withMembers = (boundary: IncidentBoundary): IncidentBoundary => {
      const incident = incidents.get(key(boundary.scopeId, boundary.startedAt));
      if (!incident) return boundary;
      const seen = incident.entries.flatMap((entry) => {
        const event = this.liveEventsById.get(entry.anomalyId);
        if (!event) return [];
        const {
          metricType,
          anomalyType,
          severity,
          retryTrigger,
          connectionId,
          nodeAddr,
          timestamp,
          node,
          peerNode,
        } = event;
        return [
          {
            metricType,
            anomalyType,
            severity,
            ...(retryTrigger ? { retryTrigger } : {}),
            connectionId,
            ...(nodeAddr ? { nodeAddr } : {}),
            timestamp,
            ...(node ? { node: shardIdentity(node) } : {}),
            ...(peerNode ? { peerNode: shardIdentity(peerNode) } : {}),
          },
        ];
      });
      return { ...boundary, members: mergeRuleSteps(boundary.members ?? [], seen) };
    };
    const kept = this.liveBoundaries
      .filter((b) => b.startedAt >= windowStart - DEFAULT_INCIDENT_TIMELINE_OPTIONS.maxSpanMs)
      .map(withMembers);
    const fresh = this.liveIncidents
      .filter((incident) => !known.has(key(incident.scope, anchor(incident))))
      .map((incident) => ({
        scopeId: incident.scope,
        startedAt: incident.startedAt,
        anomalyId: incident.entries[0].anomalyId,
      }));
    this.liveBoundaries = kept;
    if (fresh.length === 0) return;
    try {
      await this.storage.saveIncidentBoundaries(fresh);
      this.liveBoundaries = [...kept, ...fresh.map(withMembers)];
    } catch (err) {
      this.logger.error('Failed to save incident boundaries:', err);
    }
  }

  private async runSeed(
    backoff: SeedBackoff,
    now: number,
    seed: () => Promise<boolean>,
  ): Promise<boolean> {
    if (now < backoff.retryAt) return false;
    const seeded = await seed();
    if (seeded) return true;
    const delay = SEED_RETRY_BASE_MS * 2 ** backoff.failures;
    backoff.failures += 1;
    backoff.retryAt = now + Math.min(delay, SEED_RETRY_MAX_MS);
    return false;
  }

  private async tickIncidentTimelines(now = Date.now()): Promise<void> {
    const windowMs = 2 * DEFAULT_INCIDENT_TIMELINE_OPTIONS.maxSpanMs;
    const seeded = await (this.sequenceDedupeSeed ??= this.runSeed(
      this.sequenceDedupeBackoff,
      now,
      () => this.seedSequenceDedupe(now - windowMs),
    ));
    const boundariesSeeded = await (this.incidentBoundarySeed ??= this.runSeed(
      this.incidentBoundaryBackoff,
      now,
      () => this.seedIncidentBoundaries(now - windowMs),
    ));
    if (this.incidentsDirty || now - this.incidentsBuiltAt >= INCIDENT_REBUILD_INTERVAL_MS) {
      const known = [...[...this.incidentEvents.values()].flat(), ...this.recentAnomalies];
      const live = known.filter((a) => a.timestamp >= now - windowMs);
      this.liveEventsById = new Map(live.map((a) => [a.id, a]));
      this.liveIncidents = this.incidentTimelineBuilder.build(
        [...this.liveEventsById.values()],
        now,
        this.incidentRecoveryProbe,
        this.liveBoundaries,
        this.incidentEventsDroppedThrough,
        now - windowMs,
        this.incidentEventsDroppedSpans,
      );
      this.incidentsBuiltAt = now;
      this.incidentsDirty = false;
    }
    if (boundariesSeeded) await this.storeIncidentBoundaries(now - windowMs);
    else this.incidentBoundarySeed = null;
    if (!seeded) {
      this.sequenceDedupeSeedFailedAt ??= now;
      if (now - this.sequenceDedupeSeedFailedAt < windowMs) {
        this.sequenceDedupeSeed = null;
        return;
      }
      this.logger.warn('Sequence group dedupe seed kept failing; emitting without it');
      this.sequenceDedupeSeed = Promise.resolve(true);
    }

    for (const [key, at] of this.sequenceGroupedAnomalies) {
      if (at < now - windowMs) this.sequenceGroupedAnomalies.delete(key);
    }

    for (const incident of this.liveIncidents) {
      for (const match of incident.sequenceMatches) {
        const required = match.steps.filter((s) => s.step !== null).map((s) => s.anomalyId);
        const keys = required.map((id) => `${match.pattern}\u0000${id}`);
        if (keys.some((key) => this.sequenceGroupedAnomalies.has(key))) continue;
        const anomalies = match.anomalyIds
          .map((id) => this.liveEventsById.get(id))
          .filter((a): a is AnomalyEvent => a !== undefined);
        if (anomalies.length === 0) continue;
        const exclusive = anomalies.filter((a) => required.includes(a.id));
        exclusive.forEach((a) =>
          this.sequenceGroupedAnomalies.set(`${match.pattern}\u0000${a.id}`, a.timestamp),
        );
        const group: CorrelatedAnomalyGroup = {
          correlationId: randomUUID(),
          timestamp: anomalies[0].timestamp,
          anomalies,
          pattern: match.pattern,
          diagnosis: match.diagnosis,
          recommendations: match.recommendations,
          ...(match.values ? { values: match.values } : {}),
          severity: match.severity,
        };
        const recorded = await this.recordSequenceGroup(group);
        if (!recorded) {
          exclusive.forEach((a) =>
            this.sequenceGroupedAnomalies.delete(`${match.pattern}\u0000${a.id}`),
          );
          continue;
        }
        const served = { ...group, anomalies: group.anomalies.map((a) => this.withServedNode(a)) };
        this.anomalyWebhookSink?.dispatchSequenceWebhook(served).catch((err) => {
          this.logger.error(`Failed to dispatch webhook for sequence ${match.pattern}`, err);
        });
      }
    }
  }

  private async recordSequenceGroup(group: CorrelatedAnomalyGroup): Promise<boolean> {
    const connectionId = group.anomalies[0]?.connectionId;
    if (connectionId) {
      try {
        await this.storage.saveCorrelatedGroup(
          {
            correlationId: group.correlationId,
            timestamp: group.timestamp,
            pattern: group.pattern,
            severity: group.severity,
            diagnosis: group.diagnosis,
            recommendations: group.recommendations,
            anomalyCount: group.anomalies.length,
            metricTypes: group.anomalies.map((a) => a.metricType),
            sourceHost: this.configService.get('database.host'),
            sourcePort: this.configService.get('database.port'),
            anomalyIds: group.anomalies.map((a) => a.id),
            scopeId: group.anomalies[0]?.scopeId,
          },
          connectionId,
        );
      } catch (err) {
        this.logger.error('Failed to persist sequence group:', err);
        return false;
      }
    }
    this.logger.warn(
      `Sequence detected: ${group.pattern} (${group.severity}) - ${group.diagnosis}`,
    );
    const lastHourGroup = this.toLastHourGroup(group);
    this.countCorrelatedGroup(lastHourGroup);
    this.recentGroups.push(group);
    this.lastHourGroups.push(lastHourGroup);
    if (this.recentGroups.length > this.maxRecentGroups) {
      this.recentGroups = this.recentGroups.slice(-this.maxRecentGroups);
    }
    return true;
  }

  async getIncidentTimelines(
    connectionId?: string,
    startTime?: number,
    endTime?: number,
    limit = 50,
  ): Promise<IncidentTimeline[]> {
    const incidents = await this.readIncidentTimelines(connectionId, startTime, endTime, limit);
    return incidents.map((incident) => this.withServedNodes(incident));
  }

  private async readIncidentTimelines(
    connectionId: string | undefined,
    startTime: number | undefined,
    endTime: number | undefined,
    limit: number,
    strict: IncidentReadMode = false,
  ): Promise<IncidentTimeline[]> {
    const now = Date.now();
    const { maxSpanMs } = DEFAULT_INCIDENT_TIMELINE_OPTIONS;
    const from = Math.max(
      startTime ?? (endTime ?? now) - 24 * 60 * 60_000,
      now - MAX_INCIDENT_LOOKBACK_MS,
    );
    const window = await this.loadIncidentWindow(
      connectionId,
      from - 2 * maxSpanMs,
      endTime,
      strict,
    );
    return this.incidentsOf(window, (all) =>
      all
        .filter((t) => t.lastEventAt >= from && (endTime === undefined || t.startedAt <= endTime))
        .reverse()
        .slice(0, limit),
    );
  }

  private async incidentsOf(
    window: IncidentWindow,
    keep: (all: IncidentTimeline[]) => IncidentTimeline[],
  ): Promise<IncidentTimeline[]> {
    const kept = keep(this.buildIncidents(window.events, window.boundaries));
    if (window.openEnded || kept.length === 0) return kept;
    const entryIds = new Set(kept.flatMap((t) => t.entries.map((e) => e.anomalyId)));
    const next = await this.nextFiringsAfter(
      this.unresolvedSignals(window.events).filter((e) => entryIds.has(e.id)),
      window.loadedThrough,
    );
    if (next.length === 0) return kept;
    return keep(this.buildIncidents([...window.events, ...next], window.boundaries));
  }

  private unresolvedSignals(events: AnomalyEvent[]): AnomalyEvent[] {
    const latest = new Map<string, AnomalyEvent>();
    for (const event of events) {
      if (!event.connectionId) continue;
      const key = signalKey(event);
      const seen = latest.get(key);
      if (!seen || event.timestamp > seen.timestamp) latest.set(key, event);
    }
    return [...latest.values()].filter((e) => !(e.resolved && typeof e.resolvedAt === 'number'));
  }

  private buildIncidents(
    events: AnomalyEvent[],
    boundaries: StoredIncidentBoundary[],
  ): IncidentTimeline[] {
    return this.incidentTimelineBuilder.build(
      events,
      Date.now(),
      this.incidentHistoryProbe,
      boundaries,
      new Map(),
      Number.NEGATIVE_INFINITY,
      this.incidentEventsDroppedSpans,
    );
  }

  private async loadIncidentWindow(
    connectionId: string | undefined,
    rangeStart: number,
    rangeEnd: number | undefined,
    strict: IncidentReadMode = false,
  ): Promise<IncidentWindow> {
    const now = Date.now();
    const reach = 2 * DEFAULT_INCIDENT_TIMELINE_OPTIONS.maxSpanMs;
    const end = rangeEnd === undefined ? now : rangeEnd + reach;
    const openEnded = end >= now;
    const endTime = openEnded ? undefined : end;
    const own = await this.readIncidentBoundaries(
      connectionId,
      rangeStart - reach,
      endTime,
      strict,
    );
    const earliest = this.earliestCutoff(own, own, rangeStart);
    const loaded = await this.loadIncidentEvents(connectionId, earliest, endTime, strict);
    const earlier = await this.earlierScopeBoundaries(
      connectionId,
      loaded,
      rangeStart - reach,
      endTime,
      strict,
    );
    const boundaries = [...own, ...earlier];
    const earlierFrom = this.earliestCutoff(boundaries, earlier, rangeStart);
    const before =
      earlierFrom < earliest
        ? await this.loadIncidentEvents(connectionId, earlierFrom, earliest - 1, strict)
        : [];
    const cutoffs = this.incidentCutoffs(boundaries, rangeStart);
    const events = [...new Map([...before, ...loaded].map((e) => [e.id, e])).values()].filter(
      (e) => e.timestamp >= this.cutoffOf(cutoffs, this.incidentScopeOf(e), rangeStart),
    );
    return { events, boundaries, loadedThrough: endTime ?? now, openEnded };
  }

  private earliestCutoff(
    boundaries: StoredIncidentBoundary[],
    scopesOf: StoredIncidentBoundary[],
    rangeStart: number,
  ): number {
    const cutoffs = this.incidentCutoffs(boundaries, rangeStart);
    return Math.min(
      rangeStart,
      ...[...new Set(scopesOf.map((b) => b.scopeId))].map((scope) =>
        this.cutoffOf(cutoffs, scope, rangeStart),
      ),
    );
  }

  private async earlierScopeBoundaries(
    connectionId: string | undefined,
    events: AnomalyEvent[],
    startTime: number,
    endTime: number | undefined,
    strict: IncidentReadMode = false,
  ): Promise<StoredIncidentBoundary[]> {
    if (!connectionId) return [];
    const scope = this.correlationScopeOf(connectionId);
    const earlierScopes = [...new Set(events.map((e) => e.scopeId))].filter(
      (id): id is string => id !== undefined && id !== scope,
    );
    return earlierScopes.length > 0
      ? this.readBoundariesOf(earlierScopes, startTime, endTime, strict)
      : [];
  }

  private incidentCutoffs(
    boundaries: StoredIncidentBoundary[],
    startedAt: number,
  ): IncidentCutoffs {
    const reach = startedAt - 2 * DEFAULT_INCIDENT_TIMELINE_OPTIONS.maxSpanMs;
    const anchored = new Set<string>();
    const earlier = new Map<string, number>();
    for (const b of boundaries) {
      if (b.startedAt === startedAt) anchored.add(b.scopeId);
      else if (b.startedAt >= reach && b.startedAt < startedAt) {
        earlier.set(b.scopeId, Math.max(earlier.get(b.scopeId) ?? b.startedAt, b.startedAt));
      }
    }
    return { anchored, earlier };
  }

  private cutoffOf({ anchored, earlier }: IncidentCutoffs, scope: string, startedAt: number): number {
    const { maxSpanMs } = DEFAULT_INCIDENT_TIMELINE_OPTIONS;
    const previous = earlier.get(scope);
    if (anchored.has(scope)) return previous ?? startedAt - maxSpanMs;
    return previous !== undefined && previous >= startedAt - maxSpanMs ? previous : startedAt;
  }

  private incidentScopeOf(event: AnomalyEvent): string {
    if (event.scopeId !== undefined) return event.scopeId;
    return event.connectionId ? this.correlationScopeOf(event.connectionId) : '';
  }

  async getIncidentTimeline(
    incidentId: string,
    connectionId?: string,
    startTime?: number,
  ): Promise<IncidentTimeline | null> {
    const startedAt = incidentStartOf(incidentId);
    if (startedAt === null) {
      const timelines = await this.readIncidentTimelines(
        connectionId,
        startTime,
        undefined,
        Number.MAX_SAFE_INTEGER,
      );
      const found = timelines.find((t) => t.incidentId === incidentId);
      return found ? this.withServedNodes(found) : null;
    }
    const window = await this.loadIncidentWindow(connectionId, startedAt, startedAt);
    const [incident] = await this.incidentsOf(window, (all) =>
      all.filter((t) => t.incidentId === incidentId),
    );
    return incident ? this.withServedNodes(incident) : null;
  }

  async findIncidentIdByEvent(
    anomalyId: string,
    at: number,
    connectionId?: string,
  ): Promise<string | null> {
    if (at < Date.now() - MAX_INCIDENT_LOOKBACK_MS) return null;
    const { maxSpanMs } = DEFAULT_INCIDENT_TIMELINE_OPTIONS;
    const window = await this.loadIncidentWindow(connectionId, at - 2 * maxSpanMs, at);
    const incident = this.buildIncidents(window.events, window.boundaries).find((t) =>
      t.entries.some((e) => e.anomalyId === anomalyId),
    );
    return incident?.incidentId ?? null;
  }

  private async nextFiringsAfter(signals: AnomalyEvent[], after: number): Promise<AnomalyEvent[]> {
    const recent = new Map<string, AnomalyEvent>();
    for (const e of this.recentAnomalies) {
      if (e.timestamp <= after) continue;
      const key = signalKey(e);
      const seen = recent.get(key);
      if (!seen || e.timestamp < seen.timestamp) recent.set(key, e);
    }
    const later: AnomalyEvent[] = [];
    const failures: { key: string; error: unknown }[] = [];
    let skippedCount = 0;
    const deadline = Date.now() + NEXT_FIRING_BUDGET_MS;
    const ordered = this.skippedLookupsFirst(signals);
    for (let i = 0; i < ordered.length; i += NEXT_FIRING_CONCURRENCY) {
      const remaining = deadline - Date.now();
      const batch = await Promise.all(
        ordered.slice(i, i + NEXT_FIRING_CONCURRENCY).map(async (signal) => {
          const key = signalKey(signal);
          const cacheKey = `${after}\u0000${key}`;
          const cached = this.cachedNextFiring(cacheKey);
          const skipped =
            cached === undefined &&
            (remaining < NEXT_FIRING_MIN_REMAINING_MS || !this.canStartNextFiring(cacheKey));
          this.markLookupSkipped(key, skipped);
          if (skipped) skippedCount++;
          const stored =
            cached !== undefined
              ? cached
              : skipped
                ? null
                : await withTimeout(
                    this.nextFiring(signal, after),
                    remaining,
                    NEXT_FIRING_BUDGET_EXHAUSTED,
                  ).catch((error: unknown) => {
                    failures.push({ key, error });
                    return null;
                  });
          const live = recent.get(key) ?? null;
          if (!stored || !live) return stored ?? live;
          return live.timestamp < stored.timestamp ? live : stored;
        }),
      );
      later.push(...batch.filter((e): e is AnomalyEvent => e !== null));
    }
    if (failures.length > 0) this.warnNextFiringFailures(failures);
    if (skippedCount > 0) {
      this.logger.debug(
        `Skipped ${skippedCount} next-firing lookups (budget spent or ${NEXT_FIRING_MAX_OUTSTANDING} reads outstanding)`,
      );
    }
    return later;
  }

  private canStartNextFiring(cacheKey: string): boolean {
    return (
      this.nextFiringInFlight.has(cacheKey) ||
      this.nextFiringInFlight.size < NEXT_FIRING_MAX_OUTSTANDING
    );
  }

  private skippedLookupsFirst(signals: AnomalyEvent[]): AnomalyEvent[] {
    const skippedSince = (s: AnomalyEvent) => this.skippedNextFirings.get(signalKey(s)) ?? Infinity;
    return [...signals].sort((a, b) => skippedSince(a) - skippedSince(b));
  }

  private markLookupSkipped(key: string, skipped: boolean): void {
    if (!skipped) {
      this.skippedNextFirings.delete(key);
      return;
    }
    if (this.skippedNextFirings.has(key)) return;
    if (this.skippedNextFirings.size >= NEXT_FIRING_CACHE_SIZE) {
      this.skippedNextFirings.delete(this.skippedNextFirings.keys().next().value!);
    }
    this.skippedNextFirings.set(key, Date.now());
  }

  private warnNextFiringFailures(failures: { key: string; error: unknown }[]): void {
    const [first] = failures;
    const reason = first.error instanceof Error ? first.error.message : String(first.error);
    const count = failures.length === 1 ? '1 signal' : `${failures.length} signals`;
    this.logger.warn(
      `Next-firing lookup failed for ${count}, treating as no later firing (first: ${first.key}): ${reason}`,
    );
  }

  private nextFiring(signal: AnomalyEvent, after: number): Promise<AnomalyEvent | null> {
    const cacheKey = `${after}\u0000${signalKey(signal)}`;
    const cached = this.cachedNextFiring(cacheKey);
    if (cached !== undefined) return Promise.resolve(cached);
    const inFlight = this.nextFiringInFlight.get(cacheKey);
    if (inFlight) return inFlight;
    const lookup = this.lookUpNextFiring(signal, after, cacheKey).finally(() =>
      this.nextFiringInFlight.delete(cacheKey),
    );
    this.nextFiringInFlight.set(cacheKey, lookup);
    return lookup;
  }

  private cachedNextFiring(cacheKey: string): AnomalyEvent | null | undefined {
    const cached = this.nextFiringCache.get(cacheKey);
    return cached && cached.expiresAt > Date.now() ? cached.event : undefined;
  }

  private async lookUpNextFiring(
    signal: AnomalyEvent,
    after: number,
    cacheKey: string,
  ): Promise<AnomalyEvent | null> {
    const [row] = await this.storage.getAnomalyEvents({
      startTime: after + 1,
      metricType: signal.metricType,
      connectionId: signal.connectionId,
      nodeAddr: signal.nodeAddr || null,
      ...(POINT_IN_TIME_METRICS.has(signal.metricType) ? { commands: signal.commands ?? [] } : {}),
      ...(SIGNAL_PER_DEDUPE_KEY_METRICS.has(signal.metricType) && signal.dedupeKey !== undefined
        ? { dedupeKeys: [signal.dedupeKey] }
        : {}),
      order: 'asc',
      limit: 1,
    });
    const event = row ? this.storedToAnomalyEvent(row) : null;
    this.nextFiringCache.delete(cacheKey);
    this.nextFiringCache.set(cacheKey, { event, expiresAt: Date.now() + NEXT_FIRING_TTL_MS });
    if (this.nextFiringCache.size > NEXT_FIRING_CACHE_SIZE) {
      this.nextFiringCache.delete(this.nextFiringCache.keys().next().value!);
    }
    return event;
  }

  private async readIncidentBoundaries(
    connectionId: string | undefined,
    startTime: number,
    endTime: number | undefined,
    strict: IncidentReadMode = false,
  ): Promise<StoredIncidentBoundary[]> {
    return this.readBoundariesOf(
      connectionId ? [this.correlationScopeOf(connectionId)] : undefined,
      startTime,
      endTime,
      strict,
    );
  }

  private async readBoundariesOf(
    scopeIds: string[] | undefined,
    startTime: number,
    endTime: number | undefined,
    strict: IncidentReadMode = false,
  ): Promise<StoredIncidentBoundary[]> {
    try {
      return await this.storage.getIncidentBoundaries({ scopeIds, startTime, endTime });
    } catch (err) {
      if (strict) throw err;
      this.logger.warn(`Failed to read incident boundaries: ${err}`);
      return [];
    }
  }

  private async loadIncidentEvents(
    connectionId: string | undefined,
    loadFrom: number,
    endTime: number | undefined,
    strict: IncidentReadMode = false,
    savedAfter?: number,
  ): Promise<AnomalyEvent[]> {
    const scope = connectionId ? this.scopeFilter(connectionId) : undefined;
    const stored = await this.storedAnomaliesInRange(
      scope,
      loadFrom,
      endTime,
      strict,
      savedAfter,
    );
    const members = new Set(scope?.connectionIds);
    const cached = [...this.recentAnomalies, ...this.persistenceOutbox.unsavedAnomalies()].filter(
      (e) =>
        e.timestamp >= loadFrom &&
        (!endTime || e.timestamp <= endTime) &&
        (!scope ||
          e.scopeId === scope.id ||
          (e.connectionId !== undefined && members.has(e.connectionId))),
    );
    // Computed values live only in memory. recentAnomalies holds the newest
    // 1,000; incidentEvents still has values for a live incident after that.
    const valuesOf = new Map<string, RecommendationValue[]>();
    const rememberValues = (event: AnomalyEvent) => {
      if (event.values && event.values.length > 0) valuesOf.set(event.id, event.values);
    };
    for (const event of cached) rememberValues(event);
    const live = scope
      ? [...members].flatMap((id) => this.incidentEvents.get(id) ?? [])
      : [...this.incidentEventsById.values()];
    for (const event of live) {
      if (!valuesOf.has(event.id)) rememberValues(event);
    }
    for (const event of stored) {
      if (valuesOf.has(event.id)) continue;
      const liveEvent = this.incidentEventsById.get(event.id);
      if (liveEvent) rememberValues(liveEvent);
    }
    // peerNode is not stored: a stored copy replacing a live event keeps the live one's.
    const peerOf = new Map<string, NonNullable<AnomalyEvent['peerNode']>>();
    for (const event of [...cached, ...live]) {
      if (event.peerNode && !peerOf.has(event.id)) peerOf.set(event.id, event.peerNode);
    }
    const kept = stored.map((event) => {
      const values = valuesOf.get(event.id);
      const peerNode = event.peerNode ?? peerOf.get(event.id);
      return {
        ...event,
        ...(values ? { values } : {}),
        ...(peerNode ? { peerNode } : {}),
      };
    });
    return [...new Map([...cached, ...kept].map((e) => [e.id, e])).values()];
  }

  private scopeFilter(connectionId: string): AnomalyScopeFilter {
    return {
      id: this.correlationScopeOf(connectionId),
      connectionIds: this.scopeConnectionIds(connectionId),
    };
  }

  private async storedAnomaliesInRange(
    scope: AnomalyScopeFilter | undefined,
    startTime: number,
    endTime: number | undefined,
    strict: IncidentReadMode = false,
    savedAfter?: number,
  ): Promise<AnomalyEvent[]> {
    const events: AnomalyEvent[] = [];
    let after: AnomalyEventCursor | undefined;
    while (events.length < MAX_SCANNED_CALLER_EVENTS) {
      const page = await this.storage.getAnomalyEvents({
        startTime,
        endTime,
        scope,
        limit: INCIDENT_HISTORY_PAGE_SIZE,
        after,
        ...(savedAfter !== undefined ? { savedAfter } : {}),
      });
      events.push(...page.map((s) => this.storedToAnomalyEvent(s)));
      if (page.length < INCIDENT_HISTORY_PAGE_SIZE) return events;
      after = page[page.length - 1];
    }
    if (strict) {
      strict.cutAt = Math.max(
        strict.cutAt ?? Number.NEGATIVE_INFINITY,
        events[events.length - 1].timestamp,
      );
    }
    const warnedFor = scope?.id ?? 'all connections';
    const now = Date.now();
    const warnedAt = this.historyCapWarnedAt.get(warnedFor);
    if (warnedAt === undefined || now - warnedAt >= HISTORY_CAP_WARN_EVERY_MS) {
      this.historyCapWarnedAt.set(warnedFor, now);
      this.logger.warn(`Incident history for ${warnedFor} stopped at ${events.length} events`);
    }
    return events;
  }

  private scopeConnectionIds(connectionId: string): string[] {
    const seeds = this.seedsByClusterKey();
    const scope = this.correlationScopeOf(connectionId, seeds);
    const membership = this.connectionRegistry.getConfig(connectionId)?.membership;
    const seedId = membership?.seedId ?? scope;
    const group = membership?.group;
    const members = this.connectionRegistry
      .listMembers(seedId)
      .filter((m) => m.membership?.group === group);
    const peers = [...this.connectionClusterKeys]
      .filter(([, clusterKey]) => (seeds.get(clusterKey) ?? clusterKey) === scope)
      .map(([peer]) => peer);
    return [
      ...new Set([
        connectionId,
        ...(!group && this.connectionRegistry.getConfig(seedId) ? [seedId] : []),
        ...members.map((m) => m.id),
        ...peers.filter((peer) => this.correlationScopeOf(peer, seeds) === scope),
      ]),
    ];
  }

  private async correlateAnomalies(): Promise<void> {
    try {
      const uncorrelated = this.recentAnomalies.filter((a) => !a.correlationId && !a.resolved);
      if (uncorrelated.length === 0) return;

      const newGroups = this.correlator.correlate(uncorrelated);
      if (newGroups.length === 0) return;

      this.logger.log(
        `Correlated ${uncorrelated.length} anomalies into ${newGroups.length} pattern groups`,
      );

      const lastHourGroups: LastHourGroup[] = [];
      for (const group of newGroups) {
        const storedGroup: StoredCorrelatedGroup = {
          correlationId: group.correlationId,
          timestamp: group.timestamp,
          pattern: group.pattern,
          severity: group.severity,
          diagnosis: group.diagnosis,
          recommendations: group.recommendations,
          anomalyCount: group.anomalies.length,
          metricTypes: group.anomalies.map((a) => a.metricType),
          sourceHost: this.configService.get('database.host'),
          sourcePort: this.configService.get('database.port'),
          scopeId: group.anomalies[0]?.scopeId,
        };

        // Get connectionId from first anomaly in group (all should have same connectionId)
        const connectionId = group.anomalies[0]?.connectionId;
        if (connectionId) await this.saveGroup(storedGroup, connectionId);

        this.logger.warn(
          `Pattern detected: ${group.pattern} (${group.severity}) - ${group.diagnosis}`,
        );
        if (connectionId) {
          for (const anomaly of group.anomalies) anomaly.connectionId ??= connectionId;
        }
        const lastHourGroup = this.toLastHourGroup(group);
        this.countCorrelatedGroup(lastHourGroup);
        lastHourGroups.push(lastHourGroup);

        if (!connectionId) continue;
        for (const anomaly of group.anomalies) {
          try {
            await this.persistAnomaly(anomaly);
          } catch (err) {
            this.logger.error('Failed to persist correlated group member:', err);
            this.persistenceOutbox.enqueueRewrite(anomaly, Date.now());
          }
        }
      }

      this.recentGroups.push(...newGroups);
      this.lastHourGroups.push(...lastHourGroups);
      if (this.recentGroups.length > this.maxRecentGroups) {
        this.recentGroups = this.recentGroups.slice(-this.maxRecentGroups);
      }
    } catch (error) {
      this.logger.error('Failed to correlate anomalies:', error);
    }
  }

  // Public API methods

  getHotShards(connectionId: string): ServedHotShardDetail[] {
    const eventIds = this.hotShardEventIds.get(connectionId);
    const resolvedByHand = (signature: string) => {
      const eventId = eventIds?.get(signature);
      return eventId !== undefined && this.eventInMemory(eventId)?.resolved === true;
    };
    return [...(this.hotShardDetails.get(connectionId) ?? [])]
      .filter(([signature]) => !resolvedByHand(signature))
      .map(([, detail]) => ({
        ...this.withExecution(connectionId, detail),
        ...this.servedNodeOf(connectionId, { nodeId: detail.shardId }),
      }))
      .sort((a, b) => b.cpu.ratio - a.cpu.ratio);
  }

  setSlotMoveFollower(follower: SlotMoveFollower | null): void {
    this.slotMoveFollower = follower;
  }

  seedOf(connectionId: string): string {
    return this.seedIdOf(connectionId) ?? connectionId;
  }

  knows(connectionId: string): boolean {
    return this.connectionRegistry.getConfig(connectionId) !== undefined;
  }

  cancelBlocker(connectionId: string): RebalanceExecutionBlocker | null {
    if (!this.clusterDiscovery || !this.dialsDataNodes(connectionId)) return 'not_dialed';
    return null;
  }

  async prepareSlotMove(
    connectionId: string,
    shardId: string,
    confirmed: readonly ConfirmedMove[],
    options: { part?: boolean } = {},
  ): Promise<SlotMovePrepared | RebalanceRunResult> {
    if (!this.slotMigrationEnabled()) return { status: 'blocked', blockedBy: 'flag_off' };
    const matches = (plan: RebalancePlan) =>
      options.part ? pickMoves(plan, confirmed) !== null : sameMoves(plan, confirmed);
    const signature = hotShardSignature(shardId);
    const changed = (
      reason: Extract<RebalanceRunResult, { status: 'changed' }>['reason'],
    ): RebalanceRunResult => {
      const detail = this.hotShardDetails.get(connectionId)?.get(signature);
      return {
        status: 'changed',
        reason,
        rebalance: detail && this.withExecution(connectionId, detail, false).rebalance,
      };
    };
    const missing = (verdict: RebalanceVerdict | undefined): RebalanceRunResult => {
      if (!this.clusterDiscovery || !this.dialsDataNodes(connectionId)) {
        return { status: 'blocked', blockedBy: 'not_dialed' };
      }
      if (this.slotMigrationRunning(connectionId, false)) {
        return { status: 'blocked', blockedBy: 'migration_running' };
      }
      if (options.part && !(verdict && isDefinitiveNoPlan(verdict))) {
        return { status: 'blocked', blockedBy: 'gate', blockers: [PLAN_NOT_READY] };
      }
      return changed('no_plan');
    };
    const cached = this.hotShardRebalance.get(connectionId)?.get(signature)?.verdict;
    if (cached?.kind !== 'plan') return missing(cached);
    let plan = cached;
    const blockedBy = this.rebalanceExecution(connectionId, plan, false).blockedBy;
    if (blockedBy) return { status: 'blocked', blockedBy };
    if (!matches(plan)) return changed('plan_changed');
    const discovery = this.clusterDiscovery;
    if (!discovery) return { status: 'blocked', blockedBy: 'not_dialed' };
    let nodes: DiscoveredNode[];
    let migration: SlotMigrationState = 'none';
    let jobsBefore: string[] = [];
    try {
      const [discovered, report] = await Promise.all([
        discovery.discoverNodesIsolated(connectionId, AnomalyService.FANOUT_COMMAND_TIMEOUT_MS),
        this.clusterMetrics?.readSlotMigrations(connectionId),
      ]);
      nodes = discovered;
      if (report) {
        migration = this.slotMigrationStateOf(connectionId, report);
        jobsBefore = jobNamesOf(report);
      }
    } catch (err) {
      return { status: 'refused', message: `Could not re-check the cluster: ${errorText(err)}` };
    }
    if (migration === 'running') return { status: 'blocked', blockedBy: 'migration_running' };
    if (migration === 'unknown') {
      return {
        status: 'refused',
        message: 'Could not confirm that no slot migration is running on every primary',
      };
    }
    const latest = this.hotShardRebalance.get(connectionId)?.get(signature)?.verdict;
    if (latest !== cached) {
      if (latest?.kind !== 'plan') return missing(latest);
      const remade =
        matches(latest) &&
        latest.support === plan.support &&
        !this.refusedRebalancePlans.has(latest);
      if (!remade) return changed('plan_changed');
      plan = latest;
    }
    let policy: RebalancePolicy;
    try {
      policy = await this.rebalancePolicyFor(connectionId);
    } catch (err) {
      return {
        status: 'refused',
        message: `Could not read the placement policy: ${errorText(err)}`,
      };
    }
    const approved: RebalancePlan = options.part
      ? { ...plan, moves: pickMoves(plan, confirmed) ?? [] }
      : plan;
    const excluded = movesExcludedBy(approved, {
      ...policy,
      excludedShardIds: excludedPrimaryIds(
        policy.excludedShardIds,
        nodes.map((node) => ({ id: node.id, master: node.masterId ?? '-' })),
      ),
    });
    let failure = recheckFailure(approved, nodes) ?? (excluded ? 'policy_excludes' : undefined);
    const source = nodes.find((node) => node.id === plan.sourceShardId);
    if (
      !failure &&
      source &&
      (await this.moveTargetsUnreadableEmpty(connectionId, approved, nodes))
    ) {
      failure = 'policy_excludes';
    }
    if (failure || !source) {
      this.hotShardRebalance.get(connectionId)?.delete(signature);
      this.refusedRebalancePlans.set(plan, 'plan_outdated');
      return changed(failure ?? 'source_unhealthy');
    }
    const bytesPerKey = await this.bytesPerKeyOf(connectionId, plan.sourceShardId);
    return { status: 'ready', plan: approved, nodes, jobsBefore, bytesPerKey };
  }

  async bytesPerKeyOf(connectionId: string, shardId: string): Promise<number | null> {
    const memory = await this.readShardInfo(connectionId, shardId)
      .then((info) => info && shardMemoryFromInfo(info))
      .catch(() => undefined);
    if (!memory) return null;
    return memory.keyCount === 0 ? 0 : memory.usedBytes / memory.keyCount;
  }

  async readSlotMoves(connectionId: string, nodes?: readonly RunNode[]): Promise<SlotMoveRead> {
    const metrics = this.clusterMetrics;
    const discovery = this.clusterDiscovery;
    if (!metrics || !discovery) {
      throw new Error('the monitor does not connect to the cluster nodes directly');
    }
    const [report, discovered] = await Promise.all([
      metrics.readSlotMigrations(connectionId),
      nodes
        ? undefined
        : discovery.discoverNodesIsolated(connectionId, AnomalyService.FANOUT_COMMAND_TIMEOUT_MS),
    ]);
    return { report, nodes: discovered ?? [] };
  }

  async sendMigrateSlots(
    connectionId: string,
    source: SlotMoveNode,
    move: { targetNodeId: string; ranges: Array<[number, number]> },
  ): Promise<SlotMoveCall> {
    const budget = AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
    const timedOut = `CLUSTER MIGRATESLOTS did not answer within ${budget}ms; the migration may still have started`;
    let sent = false;
    try {
      await this.writeShard(connectionId, source, timedOut, (client) => {
        sent = true;
        return client.call(
          'CLUSTER',
          'MIGRATESLOTS',
          'SLOTSRANGE',
          ...move.ranges.flatMap(([start, end]) => [String(start), String(end)]),
          'NODE',
          move.targetNodeId,
        );
      });
      return { status: 'sent' };
    } catch (err) {
      const late = err instanceof Error && err.message === timedOut;
      if (!sent) {
        return {
          status: 'not_sent',
          message: late
            ? `Could not connect to the hot shard within ${budget}ms; no migration was started`
            : `Could not connect to the hot shard (${errorText(err)}); no migration was started`,
        };
      }
      if (err instanceof Error && err.name === 'ReplyError' && !late) {
        return { status: 'reply_error', message: errorText(err) };
      }
      return {
        status: 'maybe_sent',
        message: late
          ? errorText(err)
          : `The connection to the hot shard closed after CLUSTER MIGRATESLOTS was sent (${errorText(err)}); the migration may still have started`,
      };
    }
  }

  async cancelSlotMigrations(connectionId: string, source: SlotMoveNode): Promise<SlotMoveCall> {
    const budget = AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
    const timedOut = `CLUSTER CANCELSLOTMIGRATIONS did not answer within ${budget}ms`;
    let sent = false;
    try {
      await this.writeShard(connectionId, source, timedOut, (client) => {
        sent = true;
        return client.call('CLUSTER', 'CANCELSLOTMIGRATIONS');
      });
      return { status: 'sent' };
    } catch (err) {
      const late = err instanceof Error && err.message === timedOut;
      if (sent && !(err instanceof Error && err.name === 'ReplyError')) {
        return {
          status: 'maybe_sent',
          message: late
            ? `${timedOut}; the cancel may still have taken effect`
            : `The connection to the hot shard closed after CLUSTER CANCELSLOTMIGRATIONS was sent (${errorText(err)}); the cancel may still have taken effect`,
        };
      }
      if (sent) return { status: 'reply_error', message: errorText(err) };
      return {
        status: 'not_sent',
        message: late
          ? `Could not connect to the hot shard within ${budget}ms; no cancel was sent`
          : `Could not connect to the hot shard (${errorText(err)}); no cancel was sent`,
      };
    }
  }

  stuckSlotMigrations(connectionId: string): SlotMigrationFinding[] {
    return [...(this.stuckSlotMigrationFindings.get(connectionId) ?? [])];
  }

  /**
   * Stale-twin ghost memberships (valkey#1757) of the cluster this connection belongs to
   * that have been alerted, i.e. passed the re-MEET grace window, with when each was first
   * seen. The other ghost reasons are left out: CLUSTER FORGET is not their fix.
   */
  ghostMembers(connectionId: string): { finding: GhostMember; since: number }[] {
    // The reader may be another connection of the cluster: its findings sit under the
    // cluster's key, which a seed with no topology read of its own finds through identity.
    const scope = this.clusterScopes.get(connectionId) ?? this.clusterScopeOf(connectionId);
    const held = this.ghostMemberFindings.get(scope);
    const active = this.activeGhostMembers.get(scope);
    const firstSeen = this.ghostMemberFirstSeen.get(scope);
    if (!held || !active || !firstSeen) return [];
    return [...held].flatMap(([signature, finding]) => {
      const since = firstSeen.get(signature);
      return finding.reason === 'stale_twin' && active.has(signature) && since !== undefined
        ? [{ finding, since }]
        : [];
    });
  }

  /** The cluster's members as the seed lists them, without the slot migration scan. */
  async readClusterMembers(connectionId: string): Promise<SlotMoveNode[]> {
    const discovery = this.clusterDiscovery;
    if (!discovery) throw new Error('the monitor does not connect to the cluster nodes directly');
    return discovery.discoverNodesIsolated(connectionId, AnomalyService.FANOUT_COMMAND_TIMEOUT_MS);
  }

  /**
   * Primaries of this connection's cluster that own no slots in the same shard as the primary
   * that owns its slots (valkey#2261) and have been alerted, with when each was first seen.
   */
  emptyShardPrimaries(connectionId: string): (EmptyShardPrimary & { since: number })[] {
    const scope = this.clusterScopes.get(connectionId) ?? this.clusterScopeOf(connectionId);
    const held = this.emptyShardPrimaryFindings.get(scope);
    const active = this.activeTopologyConflicts.get(scope);
    const firstSeen = this.emptyShardPrimaryFirstSeen.get(scope);
    if (!held || !active || !firstSeen) return [];
    return [...held].flatMap(([signature, finding]) => {
      const since = firstSeen.get(signature);
      return active.has(signature) && since !== undefined ? [{ ...finding, since }] : [];
    });
  }

  /**
   * Replicas of this connection's cluster that report slots as migrating or importing on their
   * own line (valkey#1664) and have been alerted, with the slots and when each was first seen.
   * Slot-view divergence is left out: SETSLOT STABLE is not its fix.
   */
  replicaSlotFlags(
    connectionId: string,
  ): { replicaId: string; replicaAddress: string; slots: number[]; since: number }[] {
    const scope = this.clusterScopes.get(connectionId) ?? this.clusterScopeOf(connectionId);
    const held = this.replicaSlotFindings.get(scope);
    const active = this.activeReplicaSlotAnomalies.get(scope);
    const firstSeen = this.replicaSlotFirstSeen.get(scope);
    if (!held || !active || !firstSeen) return [];
    return [...held].flatMap(([signature, finding]) => {
      const since = firstSeen.get(signature);
      return finding.reason !== 'slot_view_divergence' && active.has(signature) && since !== undefined
        ? [
            {
              replicaId: finding.replicaId,
              replicaAddress: finding.replicaAddress,
              slots: [...finding.affectedSlots],
              since,
            },
          ]
        : [];
    });
  }

  isRaftCluster(connectionId: string): boolean | null {
    return this.raftMode.get(connectionId) ?? null;
  }

  isSlotMigrationStuck(connectionId: string, jobName: string): boolean | null {
    const watch = this.slotMigrationWatch.get(connectionId);
    return watch ? isStuckSlotMigration(watch, jobName) : null;
  }

  // With `runId`, the command goes out only on a socket whose INFO server shows that run_id:
  // behind a VIP each socket may reach another node.
  async callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
    runId?: string,
  ): Promise<NodeCommandCall> {
    const budget = AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
    const name = args.slice(0, 2).join(' ');
    const timedOut = `${name} did not answer within ${budget}ms`;
    let sent = false;
    let otherNode: string | null = null;
    try {
      const reply = await this.writeShard(connectionId, node, timedOut, async (client) => {
        if (runId !== undefined) {
          const server = String(await client.call('INFO', 'server'));
          const answered = /^run_id:(\S+)/m.exec(server)?.[1] ?? 'unknown';
          if (answered !== runId) {
            otherNode = `${node.address} answered as run_id ${answered}, not ${runId}; ${name} was not sent`;
            throw new Error(otherNode);
          }
        }
        sent = true;
        return client.call(args[0], ...args.slice(1));
      });
      return { status: 'replied', reply };
    } catch (err) {
      const late = err instanceof Error && err.message === timedOut;
      if (otherNode !== null) return { status: 'not_sent', message: otherNode };
      if (!sent) {
        return {
          status: 'not_sent',
          message: late
            ? `Could not connect to ${node.address} within ${budget}ms; ${name} was not sent`
            : `Could not connect to ${node.address} (${errorText(err)}); ${name} was not sent`,
        };
      }
      if (err instanceof Error && err.name === 'ReplyError' && !late) {
        return { status: 'reply_error', message: errorText(err) };
      }
      return {
        status: 'maybe_sent',
        message: late
          ? `${timedOut}; it may still have taken effect`
          : `The connection to ${node.address} closed after ${name} was sent (${errorText(err)}); it may still have taken effect`,
      };
    }
  }

  refusePlan(connectionId: string, sourceShardId: string, moves: readonly ConfirmedMove[]): void {
    const verdict = this.hotShardRebalance
      .get(connectionId)
      ?.get(hotShardSignature(sourceShardId))?.verdict;
    if (verdict?.kind === 'plan' && pickMoves(verdict, moves) !== null) {
      this.refusedRebalancePlans.set(verdict, 'server_refused');
    }
  }

  private slotMovePeersOf(connectionId: string): string[] {
    const seedId = this.seedOf(connectionId);
    return [
      ...new Set([
        connectionId,
        seedId,
        ...this.connectionRegistry.listMembers(seedId).map((config) => config.id),
      ]),
    ];
  }

  slotMoveStarted(connectionId: string): void {
    for (const peer of this.slotMovePeersOf(connectionId)) {
      this.slotMigrationCheckedAt.delete(peer);
      this.slotMigrationReadOnPoll.delete(peer);
      this.holdRebalance(peer, 'migration_running');
    }
  }

  slotMoveEnded(connectionId: string): void {
    for (const peer of this.slotMovePeersOf(connectionId)) this.slotMigrationCheckedAt.delete(peer);
  }

  sampleOf(connectionId: string): ShardLoadSample | null {
    return this.shardLoad?.getLatest(connectionId) ?? null;
  }

  slotCpuOf(
    connectionId: string,
    nodeId: string,
    ranges: ReadonlyArray<[number, number]>,
  ): number | null {
    const moved = (this.shardLoad?.getSlots(connectionId, nodeId) ?? []).filter((each) =>
      ranges.some(([start, end]) => each.slot >= start && each.slot <= end),
    );
    return moved.length === 0
      ? null
      : moved.reduce((total, each) => total + each.cpuUsecPerSecond, 0);
  }

  /**
   * Inbound bytes of every command on the moved slots. Reads count too, but a read's request is
   * a key name, so on most workloads the writes dominate; this makes the forecast lean high,
   * never low. null when the sample is stale or any of the slots has no rate: rates outlive a
   * failed CLUSTER SLOT-STATS, and a partial sum would read as quiet.
   */
  slotBytesInOf(
    connectionId: string,
    nodeId: string,
    ranges: ReadonlyArray<[number, number]>,
  ): number | null {
    const sample = this.sampleOf(connectionId);
    if (!sample || Date.now() - sample.timestamp > this.prometheusService.shardLoadStalenessMs) {
      return null;
    }
    const rates = new Map(
      (this.shardLoad?.getSlots(connectionId, nodeId) ?? []).map((each) => [
        each.slot,
        each.networkBytesInPerSecond,
      ]),
    );
    const wanted = slotsOf(ranges);
    if (wanted.some((slot) => !rates.has(slot))) return null;
    return wanted.reduce((total, slot) => total + rates.get(slot)!, 0);
  }

  placementActionProposed(connectionId: string, action: PlacementAction): void {
    const base = this.buildConnectionContext(connectionId);
    if (!base) return;
    const ctx = this.clusterEventContext(base);
    const { moves, slots, sentence } = placementMovesOf(action);
    this.webhookEventsProService
      ?.dispatchPlacementActionProposed({
        actionId: action.id,
        sourceShardId: action.sourceShardId,
        moves,
        slots,
        message: `Proposes moving ${sentence}`,
        expiresAt: action.createdAt + PLACEMENT_PROPOSAL_TTL_MS,
        timestamp: Date.now(),
        instance: { host: ctx.host, port: ctx.port },
        connectionId: ctx.connectionId,
      })
      .catch((err) => {
        this.logger.error('Failed to dispatch placement.action.proposed webhook', err);
      });
  }

  async placementActionStarted(
    connectionId: string,
    action: PlacementAction,
    _step: PlacementStep,
  ): Promise<string | null> {
    const base = this.buildConnectionContext(connectionId);
    if (!base) return null;
    const ctx = this.clusterEventContext(base);
    const { moves, slots, sourceAddr, sentence } = placementMovesOf(action);
    const rollback = action.kind === 'rollback';
    const message = rollback
      ? `Rolling back the slot move off ${sourceAddr ?? action.sourceShardId}.`
      : `Moving ${sentence}`;
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp: Date.now(),
      metricType: rollback ? MetricType.PLACEMENT_ROLLBACK : MetricType.PLACEMENT_ACTION,
      anomalyType: AnomalyType.SPIKE,
      severity: rollback ? AnomalySeverity.WARNING : AnomalySeverity.INFO,
      value: slots,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message,
      dedupeKey: `placement:${action.id}`,
      resolved: false,
      connectionId: ctx.connectionId,
      nodeSubject: {
        nodeId: action.sourceShardId,
        ...(sourceAddr ? { address: sourceAddr } : {}),
      },
    };
    this.anomalySaveHooks.set(event, () => {
      if (event.resolved) return;
      this.webhookEventsProService
        ?.dispatchPlacementActionStarted({
          actionId: action.id,
          kind: action.kind,
          mode: action.modeAtCreation,
          approvedBy: action.approvedBy?.source ?? null,
          sourceShardId: action.sourceShardId,
          moves,
          slots,
          message,
          timestamp: event.timestamp,
          instance: { host: ctx.host, port: ctx.port },
          connectionId: ctx.connectionId,
          ...this.webhookNodeOf(event),
        })
        .catch((err) => {
          this.logger.error('Failed to dispatch placement.action.started webhook', err);
        });
    });
    await this.addAnomaly(event, ctx);
    return event.id;
  }

  async placementGuardTripped(
    connectionId: string,
    action: PlacementAction,
    message: string,
  ): Promise<void> {
    const base = this.buildConnectionContext(connectionId);
    if (!base) return;
    const ctx = this.clusterEventContext(base);
    const dedupeKey = `placement-guard:${action.id}`;
    if (this.recentAnomalies.some((event) => event.dedupeKey === dedupeKey && !event.resolved)) {
      return;
    }
    const sourceAddr = (action.plan as Partial<RebalancePlan> | null)?.projection?.find(
      (row) => row.role === 'source',
    )?.nodeAddr;
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp: Date.now(),
      metricType: MetricType.PLACEMENT_ROLLBACK,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: 0,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message: `Stopping the slot move off ${sourceAddr ?? action.sourceShardId}: ${message}`,
      dedupeKey,
      resolved: false,
      connectionId: ctx.connectionId,
      nodeSubject: {
        nodeId: action.sourceShardId,
        ...(sourceAddr ? { address: sourceAddr } : {}),
      },
    };
    this.stamp(event, ctx.connectionId, this.eventReaders.get(ctx) ?? ctx.connectionId);
    const stored = await this.saveGuardEvent(event, ctx, action.id);
    if (!stored) return;
    event.persisted = true;
    this.addRecentAnomaly(event, ctx.connectionId);
    this.rememberIncidentEvent(event);
    this.anomalyContexts.set(event, ctx);
    this.countAnomaly(event, this.anomalyConnectionId(event));
    this.announceSaved(event, { ...stored, connectionId: ctx.connectionId });
  }

  private async saveGuardEvent(
    claim: AnomalyEvent,
    ctx: ConnectionContext,
    actionId: string,
  ): Promise<StoredAnomalyEvent | null> {
    const stored = this.toStoredAnomalyEvent(claim, ctx);
    for (let attempt = 1; ; attempt += 1) {
      try {
        const saved = await this.storage.saveAnomalyEventIfNoneOpen(stored, ctx.connectionId);
        return saved ? stored : null;
      } catch (err) {
        if (attempt >= GUARD_EVENT_SAVE_ATTEMPTS) {
          this.logger.error(
            `Could not save the guard event of placement action ${actionId}; raising none`,
            err,
          );
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, GUARD_EVENT_SAVE_RETRY_MS));
      }
    }
  }

  private async placementOutcomeEvent(action: PlacementAction): Promise<string | null> {
    const warning = placementWarningOf(action);
    if (!warning) return null;
    const { dedupeKey } = warning;
    const base = this.buildConnectionContext(action.connectionId);
    if (!base) return null;
    const ctx = this.clusterEventContext(base);
    const { sourceAddr } = placementMovesOf(action);
    const off = `the slot move off ${sourceAddr ?? action.sourceShardId}`;
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp: Date.now(),
      metricType: warning.metricType,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: 0,
      baseline: 0,
      zScore: 0,
      stdDev: 0,
      threshold: 0,
      message: warning.message(off),
      dedupeKey,
      resolved: false,
      connectionId: ctx.connectionId,
      nodeSubject: {
        nodeId: action.sourceShardId,
        ...(sourceAddr ? { address: sourceAddr } : {}),
      },
    };
    this.anomalySaveHooks.set(event, () => {});
    await this.addAnomaly(event, ctx);
    return event.id;
  }

  async placementActionOutcome(
    action: PlacementAction,
    rollback?: PlacementAction,
    stoppedSteps?: readonly PlacementStep[],
  ): Promise<void> {
    const warning = await this.placementOutcomeEvent(action);
    if (warning !== null) await this.resolveAnomalyOutcome(warning);
    this.placementOutcomeWebhook(
      this.clusterIdentity?.eventConnectionOf(action.connectionId) ?? action.connectionId,
      action,
      rollback,
      stoppedSteps,
    );
  }

  // The placement_action event is saved before placement.action.started goes out, so
  // a saved one, resolved or not, is the start's durable evidence for any monitor.
  async placementStartSaved(action: PlacementAction): Promise<boolean> {
    const dedupeKey = `placement:${action.id}`;
    if (this.recentAnomalies.some((event) => event.dedupeKey === dedupeKey && event.persisted)) {
      return true;
    }
    const stored = await this.storage.getAnomalyEvents({
      connectionId:
        this.clusterIdentity?.eventConnectionOf(action.connectionId) ?? action.connectionId,
      dedupeKeys: [dedupeKey],
      startTime: action.createdAt,
      limit: 1,
    });
    return stored.length > 0;
  }

  async placementActionEnded(action: PlacementAction): Promise<void> {
    const keys = [`placement:${action.id}`, `placement-guard:${action.id}`];
    const ids = new Set(action.anomalyEventIds);
    for (const event of this.recentAnomalies) {
      if (keys.includes(event.dedupeKey ?? '') && !event.resolved) ids.add(event.id);
    }
    const connectionId =
      this.clusterIdentity?.eventConnectionOf(action.connectionId) ?? action.connectionId;
    let stored: StoredAnomalyEvent[];
    try {
      stored = await this.storage.getAnomalyEvents({
        connectionId,
        dedupeKeys: keys,
        resolved: false,
        startTime: action.createdAt,
      });
    } catch (err) {
      for (const id of ids) await this.resolveAnomalyOutcome(id);
      throw err;
    }
    for (const event of stored) ids.add(event.id);
    for (const id of ids) await this.resolveAnomalyOutcome(id);
  }

  // Decides the one webhook a terminal action sends: completed for a verified move,
  // rolled_back for a rollback or a guard abort, stopped for a started move that
  // ended failed, aborted by an admin or expired before every step finished.
  private placementOutcomeWebhook(
    connectionId: string,
    action: PlacementAction,
    rollback?: PlacementAction,
    stoppedSteps?: readonly PlacementStep[],
  ): void {
    const completed = placementCompletedOf(action);
    const rolledBack = completed ? null : placementRolledBackOf(action);
    if (!completed && !rolledBack) {
      const stopped = placementStoppedOf(action, stoppedSteps);
      if (stopped) this.placementStoppedWebhook(connectionId, action, stopped);
      return;
    }
    const base = this.buildConnectionContext(connectionId);
    if (!base) return;
    const ctx = this.clusterEventContext(base);
    const { sourceAddr } = placementMovesOf(action);
    const movedBy =
      rolledBack?.trigger === 'verdict'
        ? (rollback ?? (action.rolledBackBy === null ? null : action))
        : action;
    // A guard stop says how far the move got when the runner passed its steps;
    // without them (the start event was never raised) it reports the plan.
    const reached =
      rolledBack?.trigger === 'guard' && stoppedSteps && stoppedSteps.length > 0
        ? stoppedMovesOf(stoppedSteps)
        : null;
    const { moves, slots } =
      reached ?? (movedBy ? placementMovesOf(movedBy) : { moves: [], slots: 0 });
    const off = `the slot move off ${sourceAddr ?? action.sourceShardId}`;
    const shared = {
      sourceShardId: action.sourceShardId,
      moves,
      slots,
      timestamp: Date.now(),
      instance: { host: ctx.host, port: ctx.port },
      connectionId: ctx.connectionId,
      ...this.servedNodeOf(ctx.connectionId, {
        nodeId: action.sourceShardId,
        ...(sourceAddr ? { address: sourceAddr } : {}),
      }),
    };
    if (completed) {
      this.webhookEventsProService
        ?.dispatchPlacementActionCompleted({
          ...completed,
          ...shared,
          message: `${capitalized(off)} ${COMPLETED_SENTENCE[completed.verdict]}${staleClientsSentence(completed.redirects, action, sourceAddr)}`,
        })
        .catch((err) => {
          this.logger.error('Failed to dispatch placement.action.completed webhook', err);
        });
      return;
    }
    if (!rolledBack) return;
    const why = action.message === null ? '' : `: ${action.message}`;
    const stoppedAt = reached
      ? `${off} after moving ${reached.slotsMoved} of ${reached.slots} slots (${reached.stepsText})`
      : off;
    this.webhookEventsProService
      ?.dispatchPlacementActionRolledBack({
        ...rolledBack,
        ...shared,
        ...(reached ? { slotsMoved: reached.slotsMoved } : {}),
        message: ROLLED_BACK_SENTENCE[rolledBack.state](stoppedAt, why),
      })
      .catch((err) => {
        this.logger.error('Failed to dispatch placement.action.rolled_back webhook', err);
      });
  }

  private placementStoppedWebhook(
    connectionId: string,
    action: PlacementAction,
    stopped: Omit<PlacementActionStoppedData, 'timestamp' | 'instance' | 'connectionId' | 'node'>,
  ): void {
    const { sourceAddr } = placementMovesOf(action);
    // The registry drops a removed connection before the runner ends its open
    // actions, so then name the hot shard, which the plan stored at its start.
    const base = this.buildConnectionContext(connectionId);
    const fromSource = sourceAddr ? splitHostPort(sourceAddr) : null;
    const where = base
      ? this.clusterEventContext(base)
      : fromSource
        ? { ...fromSource, connectionId }
        : null;
    if (!where) {
      this.logger.warn(
        `Could not send placement.action.stopped for ${action.id}: the connection is gone and the plan names no source address`,
      );
      return;
    }
    this.webhookEventsProService
      ?.dispatchPlacementActionStopped({
        ...stopped,
        timestamp: action.endedAt ?? Date.now(),
        instance: { host: where.host, port: where.port },
        connectionId: where.connectionId,
        // Resolved now, not at the start, so `collected` describes the cluster as it is.
        ...this.servedNodeOf(where.connectionId, {
          nodeId: action.sourceShardId,
          ...(sourceAddr ? { address: sourceAddr } : {}),
        }),
      })
      .catch((err) => {
        this.logger.error('Failed to dispatch placement.action.stopped webhook', err);
      });
  }

  private async followRebalanceRunsOnPoll(
    connectionId: string,
    timestamp: number,
    nodes: readonly ClusterNode[] | undefined,
  ): Promise<void> {
    this.pollWriteStreams(connectionId);
    const read = this.slotMigrationReadOnPoll.get(connectionId);
    this.slotMigrationReadOnPoll.delete(connectionId);
    await this.slotMoveFollower?.followOnPoll(connectionId, {
      report: read?.timestamp === timestamp ? read.report : undefined,
      // The poll takes its timestamp before it reads.
      reportReadFrom: timestamp,
      nodes: nodes ? runNodesOf(nodes) : undefined,
    });
  }

  private slotMigrationEnabled(): boolean {
    return String(this.configService.get<string | boolean>('BETTERDB_SLOT_MIGRATION')) === 'true';
  }

  private rebalanceExecution(
    connectionId: string,
    plan: RebalancePlan,
    countStarting = true,
  ): RebalanceExecution {
    const blockedBy =
      executionBlocker(plan, {
        enabled: this.slotMigrationEnabled(),
        dialed: !!this.clusterDiscovery && this.dialsDataNodes(connectionId),
        migrationRunning: this.slotMigrationRunning(connectionId, countStarting),
      }) ?? this.refusedRebalancePlans.get(plan);
    return blockedBy ? { available: false, blockedBy } : { available: true };
  }

  private slotMigrationRunning(connectionId: string, countStarting: boolean): boolean {
    return (
      (this.slotMoveFollower?.actionOpen(connectionId, countStarting) ?? false) ||
      this.slotMigrationsListed.has(connectionId)
    );
  }

  private withExecution(
    connectionId: string,
    detail: HotShardDetail,
    countStarting = true,
  ): HotShardDetail {
    if (detail.rebalance?.kind !== 'plan') return detail;
    return {
      ...detail,
      rebalance: {
        ...detail.rebalance,
        execution: this.rebalanceExecution(connectionId, detail.rebalance, countStarting),
      },
    };
  }

  getTopologyDivergence(connectionId: string): TopologyDivergenceReport {
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    const round = clusterKey ? this.topologyDivergence.lastRound(clusterKey) : undefined;
    if (!clusterKey || !round) {
      return {
        status: 'not_sampled',
        sampledAt: null,
        observers: [],
        unanswered: [],
        divergences: [],
        partialMembership: [],
      };
    }
    const found = this.partialMembershipRounds.get(clusterKey)?.found ?? [];
    const shown = <G>(
      open: Map<string, OpenDivergence<G>> | undefined,
      eventIds: Map<string, string> | undefined,
      groupOf: (signature: string, entry: OpenDivergence<G>) => G | undefined,
    ) =>
      [...(open ?? [])].flatMap(([signature, entry]) => {
        const eventId = eventIds?.get(signature);
        const group = groupOf(signature, entry);
        if (!group || eventId === undefined) return [];
        if ((this.eventInMemory(eventId) ?? this.findIncidentEvent(eventId))?.resolved === true) return [];
        return [{ signature, eventId, group }];
      });

    const tracked = this.countedTopologyDivergences(clusterKey);
    const trackedBySignature = new Map(tracked.map((group) => [group.signature, group]));
    const raisedGroups = shown(
      this.topologyDivergenceOpen.get(clusterKey),
      this.topologyEventStores.divergence.eventIds.get(round.anchorConnectionId),
      (signature, entry) => raisedDivergenceGroup(trackedBySignature.get(signature), entry.group ?? entry.observed),
    );
    const raised = raisedGroups.map(({ group, eventId }) =>
      buildDivergenceDetail(
        group,
        round.nodes,
        { eventId, confirmed: true },
        unclaimedByPartialMembership(group.disagreements, found),
      ),
    );
    const raisedSignatures = new Set(raisedGroups.map(({ signature }) => signature));
    const counting = tracked
      .filter((group) => !raisedSignatures.has(group.signature))
      .map((group) => buildDivergenceDetail(group, round.nodes, { eventId: null, confirmed: false }));

    const seen = new Map(found.map((finding) => [finding.signature, finding]));
    const raisedFindings = shown(
      this.partialMembershipOpen.get(clusterKey),
      this.topologyEventStores.partial.eventIds.get(round.anchorConnectionId),
      (signature, entry) => seen.get(signature) ?? entry.group ?? entry.observed,
    );
    const raisedIds = new Map(raisedFindings.map(({ signature, eventId }) => [signature, eventId]));
    const listed = disagreementsByFinding(
      found.map((finding) => ({ finding, eventId: raisedIds.get(finding.signature) ?? null })),
      round.disagreements,
    );
    const detailOf = (finding: PartialMembership, state: { eventId: string | null; confirmed: boolean }) =>
      buildPartialMembershipDetail(finding, listed.get(finding.signature) ?? [], round.nodes, state);
    const raisedPartial = raisedFindings.map(({ signature, eventId, group }) =>
      seen.has(signature)
        ? detailOf(group, { eventId, confirmed: true })
        : closingPartialMembershipDetail(group, round.nodes, eventId),
    );
    const countingPartial = found
      .filter((finding) => !raisedIds.has(finding.signature))
      .map((finding) => detailOf(finding, { eventId: null, confirmed: false }));
    return {
      status: round.status,
      sampledAt: round.at,
      observers: round.observers.map((id) => toDivergenceNode(id, round.nodes)),
      unanswered: round.unanswered.map((id) => toDivergenceNode(id, round.nodes)),
      divergences: [...raised, ...counting],
      partialMembership: [...raisedPartial, ...countingPartial],
    };
  }

  getTopologyDisagreements(connectionId: string): TopologyDisagreementReport {
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    const round = clusterKey ? this.topologyDivergence.lastRound(clusterKey) : undefined;
    const eventOf = clusterKey ? this.topologyDisagreementEventOf(clusterKey, connectionId) : eventOfRaised([]);
    return { ...summarizeDisagreements(round, eventOf), fullCheck: this.getTopologyFullCheck(connectionId) };
  }

  getTopologyFullCheck(connectionId: string): TopologyFullCheckView {
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    const now = Date.now();
    const check = clusterKey ? this.topologyFullChecks.state(clusterKey, now) : ({ state: 'none' } as const);
    const view = fullCheckView(check, this.topologyFullCheckBlocker(connectionId), now);
    if (!view.summary) return view;
    return { ...view, summary: withEventConnections(view.summary, this.topologyEventPlaceFor(connectionId)) };
  }

  async startTopologyFullCheck(connectionId: string): Promise<TopologyFullCheckStart> {
    if (!this.connectionRegistry.getConfig(connectionId)) return { result: 'unknown_connection' };
    const blocker = this.topologyFullCheckBlocker(connectionId);
    if (blocker) return { result: 'unavailable', reason: blocker, text: FULL_CHECK_BLOCKER_TEXT[blocker] };
    const clusterKey = this.connectionClusterKeys.get(connectionId) as string;
    const refusal = this.topologyFullChecks.blocked(clusterKey, Date.now());
    if (refusal) return refusal;

    let nodes: ClusterNode[];
    try {
      nodes = await this.topologyFullCheckNodes(connectionId);
    } catch (err) {
      this.logger.debug(
        `Full topology check could not read the node list of ${connectionId}: ${err instanceof Error ? err.message : err}`,
      );
      return { result: 'view_unreadable' };
    }
    if (!this.connectionRegistry.getConfig(connectionId)) return { result: 'unknown_connection' };
    if (this.connectionClusterKeys.get(connectionId) !== clusterKey) return { result: 'view_unreadable' };
    const blockerNow = this.topologyFullCheckBlocker(connectionId);
    if (blockerNow) return { result: 'unavailable', reason: blockerNow, text: FULL_CHECK_BLOCKER_TEXT[blockerNow] };
    if (!this.holdsNodeOfCluster(nodes, clusterKey)) return { result: 'view_unreadable' };

    const started = this.topologyFullChecks.start(clusterKey, Date.now(), nodes.length, async (onProgress) => {
      const outcome = await runFullCheck({
        nodes,
        readView: (node, signal) => this.readTopologyViewOnce(connectionId, node, signal),
        now: () => Date.now(),
        onProgress,
      });
      const sampled = this.topologyDivergence.lastRound(clusterKey)?.disagreements ?? [];
      return fullCheckResult(
        outcome,
        this.topologyDisagreementEventOf(clusterKey, connectionId, (holder) => holder, sampled),
      );
    });
    if (started.result === 'started') this.topologyFullCheckOwners.set(clusterKey, connectionId);
    return started;
  }

  private topologyEventPlaceFor(connectionId: string): (holder: string) => string {
    const reachable = new Set(this.scopeConnectionIds(connectionId));
    return (holder) => (reachable.has(holder) ? connectionId : holder);
  }

  private topologyDisagreementEventOf(
    clusterKey: string,
    connectionId: string,
    placed: (holder: string) => string = this.topologyEventPlaceFor(connectionId),
    sampled?: readonly TopologyDisagreement[],
  ): DisagreementEventOf {
    const anchor = this.topologyDivergence.lastRound(clusterKey)?.anchorConnectionId;
    const lineEvent = this.topologyLineEventOf(connectionId, anchor, placed);
    const ofGroup = eventOfRaised(this.topologyDisagreementEvents(clusterKey, anchor, lineEvent));
    const store = this.topologyEventStores.partial;
    const eventIds = anchor === undefined ? undefined : store.eventIds.get(anchor);
    const closedByHand = anchor === undefined ? undefined : store.closedByHand.get(anchor);
    const findings = (this.partialMembershipRounds.get(clusterKey)?.found ?? []).map((finding) => ({
      finding,
      eventId: eventIds?.get(finding.signature) ?? null,
    }));
    return (disagreement) => {
      const { subjectIds } = disagreement;
      const holderOf = (key: string) => findingThatHolds(findings, { key, subjectIds });
      const key = sampled
        ? trackedKeyOf(sampled, disagreement, (tracked) => (holderOf(tracked)?.eventId ?? null) !== null)
        : disagreement.key;
      const holder = key === undefined ? undefined : holderOf(key);
      if (!holder) return ofGroup(disagreement);
      if (holder.eventId !== null) return lineEvent(holder.eventId, MetricType.PARTIAL_MEMBERSHIP);
      return closedByHand?.has(holder.finding.signature) ? lineEvent(null, MetricType.PARTIAL_MEMBERSHIP) : undefined;
    };
  }

  private topologyLineEventOf(
    connectionId: string,
    anchor: string | undefined,
    placed: (holder: string) => string,
  ): (eventId: string | null, raisedAs: MetricType) => DisagreementEvent {
    return (eventId, raisedAs) => {
      if (eventId === null) {
        return { eventId: '', eventType: raisedAs, eventAt: null, connectionId, resolvedByHand: true };
      }
      const event = this.eventInMemory(eventId) ?? this.findIncidentEvent(eventId);
      const holder = this.topologyDivergenceEventOwners.get(eventId) ?? anchor ?? connectionId;
      return {
        eventId,
        eventType: event?.metricType ?? raisedAs,
        eventAt: this.topologyDivergenceEventAt.get(eventId) ?? event?.timestamp ?? null,
        connectionId: placed(holder),
        resolvedByHand: event?.resolved === true,
      };
    };
  }

  private topologyDisagreementEvents(
    clusterKey: string,
    anchor: string | undefined,
    lineEvent: (eventId: string | null, raisedAs: MetricType) => DisagreementEvent,
  ): RaisedDivergence[] {
    const raised: RaisedDivergence[] = [];
    const store = this.topologyEventStores.divergence;
    const eventIds = anchor === undefined ? undefined : store.eventIds.get(anchor);
    const closedByHand = anchor === undefined ? undefined : store.closedByHand.get(anchor);
    const open = this.topologyDivergenceOpen.get(clusterKey);
    for (const [signature, { group, confirmedAt }] of open ?? []) {
      if (!group) continue;
      const eventId = eventIds?.get(signature) ?? null;
      if (eventId === null && !closedByHand?.has(signature)) continue;
      raised.push({
        group,
        event: lineEvent(eventId, MetricType.TOPOLOGY_DIVERGENCE),
        confirmedAt: confirmedAt ?? 0,
      });
    }
    const dropped = [...(closedByHand ?? [])].filter((signature) => !open?.get(signature)?.group);
    if (dropped.length === 0) return raised;
    const counted = new Map(this.countedTopologyDivergences(clusterKey).map((group) => [group.signature, group]));
    for (const signature of dropped) {
      const group = counted.get(signature);
      if (group) raised.push({ group, event: lineEvent(null, MetricType.TOPOLOGY_DIVERGENCE), confirmedAt: 0 });
    }
    return raised;
  }

  private countedTopologyDivergences(clusterKey: string): DivergenceGroup[] {
    const round = this.topologyDivergence.lastRound(clusterKey);
    const found = this.partialMembershipRounds.get(clusterKey)?.found ?? [];
    return round ? groupDivergences(unclaimedByPartialMembership(round.disagreements, found)) : [];
  }

  private topologyFullCheckBlocker(connectionId: string): FullCheckBlocker | null {
    if (!this.clusterDiscovery || !this.dialsDataNodes(connectionId)) return 'no_direct_access';
    if (this.connectionRegistry.getConfig(connectionId)?.sshTunnel?.enabled) return 'ssh_tunnel';
    if (this.raftMode.get(connectionId)) return 'raft_cluster';
    return this.connectionClusterKeys.has(connectionId) ? null : 'no_cluster_view';
  }

  private async topologyFullCheckNodes(connectionId: string): Promise<ClusterNode[]> {
    const client = this.connectionRegistry.get(connectionId);
    const [nodes, shards] = await Promise.all([
      withTimeout(client.getClusterNodes(), this.infoTimeoutMs, 'CLUSTER NODES timed out'),
      withTimeout(
        (async () => client.getClusterShards())(),
        this.infoTimeoutMs,
        'CLUSTER SHARDS timed out',
      ).catch(() => undefined),
    ]);
    return withConfiguredZones(
      withShardMetadata(nodes, shards),
      this.connectionRegistry.getNodeAvailabilityZones(connectionId),
    ).filter(isKnownMember);
  }

  private readTopologyViewOnce(connectionId: string, node: ClusterNode, signal: AbortSignal): Promise<ClusterNode[]> {
    return this.clusterDiscovery!.onNodeClientOnce(
      node,
      connectionId,
      AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
      async (client) => MetricsParser.parseClusterNodes((await client.call('CLUSTER', 'NODES')) as string),
      signal,
    );
  }

  private forgetTopologyFullChecks(connectionId: string): void {
    for (const [clusterKey, owner] of [...this.topologyFullCheckOwners]) {
      if (owner !== connectionId) continue;
      this.topologyFullChecks.forget(clusterKey);
      this.topologyFullCheckOwners.delete(clusterKey);
    }
  }

  getRecentEvents(limit = 100, metricType?: MetricType): AnomalyEvent[] {
    let events = [...this.recentAnomalies].reverse();

    if (metricType) {
      events = events.filter((e) => e.metricType === metricType);
    }

    return events.slice(0, limit);
  }

  private storedToAnomalyEvent(s: StoredAnomalyEvent): AnomalyEvent {
    return {
      id: s.id,
      timestamp: s.timestamp,
      metricType: s.metricType as MetricType,
      anomalyType: s.anomalyType === 'spike' ? AnomalyType.SPIKE : AnomalyType.DROP,
      severity: s.severity as AnomalySeverity,
      value: s.value,
      baseline: s.baseline,
      stdDev: s.stdDev,
      zScore: s.zScore,
      threshold: s.threshold,
      message: s.message,
      correlationId: s.correlationId,
      relatedMetrics: s.relatedMetrics as MetricType[],
      replicaAddr: s.replicaAddr,
      nodeAddr: s.nodeAddr,
      ...(s.node ? { node: s.node } : {}),
      dedupeKey: s.dedupeKey,
      commands: s.commands,
      eventSequence: s.eventSequence,
      ...(isRetryTrigger(s.retryTrigger) ? { retryTrigger: s.retryTrigger } : {}),
      ...(s.fleetEpisodeId ? { fleetEpisodeId: s.fleetEpisodeId } : {}),
      ...(s.fleetJoinedLate ? { fleetJoinedLate: true } : {}),
      ...(s.clusterWide
        ? { clusterWide: true, affectedConnections: s.affectedConnections, scopeConnections: s.scopeConnections }
        : {}),
      kind: s.kind,
      resolved: s.resolved,
      resolvedAt: s.resolvedAt,
      connectionId: s.connectionId,
      scopeId: s.scopeId,
    };
  }

  async getRecentAnomalies(
    startTime?: number,
    endTime?: number,
    severity?: AnomalySeverity,
    metricType?: MetricType,
    limit = 100,
    connectionId?: string,
    activeOnly = false,
    fleet: FleetEventFilter = {},
  ): Promise<ServedAnomalyEvent[]> {
    const readConnectionId = fleet.episodeId ? undefined : connectionId;
    const events = await this.readRecentAnomalies(
      startTime,
      endTime,
      severity,
      metricType,
      limit,
      readConnectionId,
      activeOnly,
      { ...this.fleetQueryOf(connectionId, fleet), ...this.aboutNodeQueryOf(readConnectionId) },
    );
    return events.map((event) => this.withServedNode(event));
  }

  private inConnectionOrAboutNode(
    connectionId: string | undefined,
    about: AnomalyQueryOptions['aboutNode'],
  ): (event: AnomalyEvent) => boolean {
    return (e) =>
      !connectionId ||
      e.connectionId === connectionId ||
      (about !== undefined &&
        e.connectionId !== undefined &&
        about.connectionIds.includes(e.connectionId) &&
        e.node?.nodeId === about.nodeId);
  }

  private aboutNodeQueryOf(connectionId: string | undefined): Pick<AnomalyQueryOptions, 'aboutNode'> {
    if (!connectionId) return {};
    const nodeId = this.knownNodeIdOf(connectionId);
    const clusterKey = this.connectionClusterKeys.get(connectionId);
    if (nodeId === undefined || clusterKey === undefined) return {};
    const peers = new Set(
      [...this.connectionClusterKeys]
        .filter(([peer, peerKey]) => peer !== connectionId && peerKey === clusterKey)
        .map(([peer]) => peer),
    );
    const filedUnder = this.clusterIdentity?.eventConnectionOf(connectionId);
    if (filedUnder !== undefined && filedUnder !== connectionId) peers.add(filedUnder);
    const connectionIds = [...peers];
    return connectionIds.length > 0 ? { aboutNode: { nodeId, connectionIds } } : {};
  }

  async getFleetEpisodeMembers(episodeId: string): Promise<ServedAnomalyEvent[]> {
    const inEpisode = (e: AnomalyEvent) => e.id === episodeId || e.fleetEpisodeId === episodeId;
    const firsts = new Map<string, AnomalyEvent>();
    const keep = (event: AnomalyEvent) => {
      const key = `${event.fleetJoinedLate === true}:${event.connectionId ?? event.id}`;
      const kept = firsts.get(key);
      if (!kept || event.timestamp < kept.timestamp) firsts.set(key, event);
    };
    let after: AnomalyEventCursor | undefined;
    for (;;) {
      const page = await this.storage.getAnomalyEvents({
        fleetEpisodeId: episodeId,
        order: 'asc',
        limit: FLEET_MEMBER_PAGE_SIZE,
        after,
      });
      page.forEach((stored) => keep(this.storedToAnomalyEvent(stored)));
      if (page.length < FLEET_MEMBER_PAGE_SIZE) break;
      after = page[page.length - 1];
    }
    this.recentAnomalies.filter(inEpisode).forEach(keep);
    const members = [...firsts.values()].sort((a, b) => a.timestamp - b.timestamp);
    const original = new Set(members.filter((e) => !e.fleetJoinedLate).map((e) => e.connectionId ?? e.id));
    return members
      .filter((e) => !e.fleetJoinedLate || !original.has(e.connectionId ?? e.id))
      .map((event) => this.withServedNode(event));
  }

  private fleetQueryOf(
    connectionId: string | undefined,
    fleet: FleetEventFilter,
  ): Pick<AnomalyQueryOptions, 'excludeFleetMembers' | 'fleetEpisodeId'> {
    if (fleet.episodeId) return { fleetEpisodeId: fleet.episodeId };
    return !connectionId && !fleet.includeMembers ? { excludeFleetMembers: true } : {};
  }

  private servedNode(node: ClusterNodeRef, eventConnectionId: string | undefined): ServedClusterNodeRef {
    const connectionId =
      this.connectionRegistry.findIdObservingNode(node.nodeId) ??
      this.connectionAtAddressOf(node, eventConnectionId);
    return connectionId ? { ...node, collected: true, connectionId } : { ...node, collected: false };
  }

  private webhookNodeOf(event: { node?: ClusterNodeRef; connectionId?: string }): { node?: ServedClusterNodeRef } {
    return event.node ? { node: this.servedNode(event.node, event.connectionId) } : {};
  }

  private servedNodeOf(connectionId: string, subject: NodeSubject): { node?: ServedClusterNodeRef } {
    const directory = this.clusterNodeViews.view(this.nodeViewKeyOf(connectionId))?.directory;
    const node = resolveNodeRef(directory, subject);
    return node ? { node: this.servedNode(node, connectionId) } : {};
  }

  private connectionAtAddressOf(node: ClusterNodeRef, eventConnectionId: string | undefined): string | undefined {
    const address = splitHostPort(node.address);
    const found = address ? this.connectionRegistry.findIdByHostPort(address.host, address.port) : null;
    if (!found || this.connectionRegistry.isOutsideCluster(found)) return undefined;
    const readNodeId =
      this.connectionRegistry.getObservedNodeId(found) ??
      this.connectionRegistry.getConfig(found)?.membership?.nodeId ??
      node.nodeId;
    if (readNodeId !== node.nodeId) return undefined;
    if (found === eventConnectionId) return found;
    const clusterKey =
      this.clusterKeyByNode.get(node.nodeId) ??
      (eventConnectionId ? this.connectionClusterKeys.get(eventConnectionId) : undefined);
    return clusterKey !== undefined && this.connectionClusterKeys.get(found) === clusterKey ? found : undefined;
  }

  private withServedNode<T extends { node?: ClusterNodeRef; connectionId?: string }>(
    item: T,
  ): Omit<T, 'node'> & { node?: ServedClusterNodeRef } {
    const { node, ...rest } = item;
    return node ? { ...rest, node: this.servedNode(node, item.connectionId) } : rest;
  }

  private withServedNodes(incident: IncidentTimeline): IncidentTimeline {
    return { ...incident, entries: incident.entries.map((entry) => this.withServedNode(entry)) };
  }

  private async readRecentAnomalies(
    startTime: number | undefined,
    endTime: number | undefined,
    severity: AnomalySeverity | undefined,
    metricType: MetricType | undefined,
    limit: number,
    connectionId: string | undefined,
    activeOnly: boolean,
    query: Pick<AnomalyQueryOptions, 'excludeFleetMembers' | 'fleetEpisodeId' | 'aboutNode'>,
  ): Promise<AnomalyEvent[]> {
    const inConnection = this.inConnectionOrAboutNode(connectionId, query.aboutNode);
    const inFleetQuery = (e: AnomalyEvent) =>
      (!query.excludeFleetMembers || !e.fleetEpisodeId) &&
      (!query.fleetEpisodeId ||
        e.id === query.fleetEpisodeId ||
        e.fleetEpisodeId === query.fleetEpisodeId);
    // Active-incident feed (e.g. the data-loss banner): return every UNRESOLVED
    // event of any age. Must query durable storage — the in-memory cache is
    // capped and lost on restart, and a lingering open incident can be older
    // than any time window — with no startTime floor so old-but-open incidents
    // are never filtered out.
    if (activeOnly) {
      const stored = await this.storage.getAnomalyEvents({
        endTime,
        severity: severity as string,
        metricType: metricType as string,
        resolved: false,
        limit,
        connectionId,
        ...query,
      });
      const storedEvents = stored.map((s) => this.storedToAnomalyEvent(s));

      // Union with in-memory unresolved events not yet in storage: a persist failure in
      // addAnomaly() still leaves the incident in the cache, so the banner must surface it
      // rather than wait for the outbox to make it durable. Dedupe by id (storage wins),
      // apply the same filters.
      const seen = new Set(storedEvents.map((e) => e.id));
      const inMemory = this.recentAnomalies.filter(
        (e) =>
          !e.resolved &&
          !seen.has(e.id) &&
          inConnection(e) &&
          (!metricType || e.metricType === metricType) &&
          (!severity || e.severity === severity) &&
          (!endTime || e.timestamp <= endTime) &&
          inFleetQuery(e),
      );

      return [...storedEvents, ...inMemory]
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, limit);
    }

    const stored = await this.storage.getAnomalyEvents({
      startTime,
      endTime,
      severity: severity as string,
      metricType: metricType as string,
      limit,
      connectionId,
      ...query,
    });
    const storedEvents = stored.map((s) => this.storedToAnomalyEvent(s));

    // Union with the in-memory cache like the activeOnly branch above: the
    // cache can hold events whose persist failed, while storage holds events
    // the cache has already evicted. Neither side alone is complete; storage
    // wins on id.
    const cacheThreshold = Date.now() - this.cacheTtlMs;
    if (!startTime || startTime >= cacheThreshold) {
      const seen = new Set(storedEvents.map((e) => e.id));
      const cached = this.recentAnomalies.filter(
        (e) =>
          !seen.has(e.id) &&
          inConnection(e) &&
          (!metricType || e.metricType === metricType) &&
          (!severity || e.severity === severity) &&
          (!endTime || e.timestamp <= endTime) &&
          (!startTime || e.timestamp >= startTime) &&
          inFleetQuery(e),
      );
      return [...storedEvents, ...cached].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
    }

    return storedEvents;
  }

  getRecentGroups(limit = 50, pattern?: AnomalyPattern): CorrelatedAnomalyGroup[] {
    let groups = [...this.recentGroups].reverse();

    if (pattern) {
      groups = groups.filter((g) => g.pattern === pattern);
    }

    return groups.slice(0, limit);
  }

  private async seedSequenceDedupe(since: number): Promise<boolean> {
    const rules = new Map(getSequenceRules().map((r) => [r.pattern, r]));
    const patterns = new Set(rules.keys());
    if (patterns.size === 0) return true;
    try {
      const groups = await Promise.all(
        [...patterns].map((pattern) =>
          this.storage.getCorrelatedGroups({ startTime: since, pattern, limit: 1000 }),
        ),
      );
      for (const group of groups.flat()) {
        const rule = rules.get(group.pattern as AnomalyPattern);
        const optional = rule?.optionalMetrics ?? [];
        const latestStepAt = group.timestamp + (rule?.maxSpanMs ?? 0);
        const ids = group.anomalyIds ?? [];
        const typed = group.metricTypes?.length === ids.length;
        ids
          .filter((_, i) => !typed || !optional.includes(group.metricTypes[i] as MetricType))
          .forEach((id) =>
            this.sequenceGroupedAnomalies.set(`${group.pattern}\u0000${id}`, latestStepAt),
          );
      }
      return true;
    } catch (error) {
      this.logger.warn(
        `Failed to seed sequence group dedupe: ${error instanceof Error ? error.message : error}`,
      );
      return false;
    }
  }

  async getRecentCorrelatedGroups(
    startTime?: number,
    endTime?: number,
    pattern?: AnomalyPattern,
    limit = DEFAULT_CORRELATED_GROUP_RESULTS,
    connectionId?: string,
  ): Promise<ServedCorrelatedAnomalyGroup[]> {
    const groups = await this.readCorrelatedGroups(startTime, endTime, pattern, limit, connectionId);
    return groups.map((group) => ({
      ...group,
      anomalies: group.anomalies.map((event) => this.withServedNode(event)),
    }));
  }

  private async readCorrelatedGroups(
    startTime: number | undefined,
    endTime: number | undefined,
    pattern: AnomalyPattern | undefined,
    limit: number,
    connectionId: string | undefined,
  ): Promise<CorrelatedAnomalyGroup[]> {
    const cacheThreshold = Date.now() - this.cacheTtlMs;
    const boundedLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(Math.trunc(limit), MAX_CORRELATED_GROUP_RESULTS))
      : DEFAULT_CORRELATED_GROUP_RESULTS;

    if (!startTime || startTime >= cacheThreshold) {
      let groups = [...this.recentGroups];
      if (connectionId)
        groups = groups.filter((g) => g.anomalies.some((a) => a.connectionId === connectionId));
      if (pattern) groups = groups.filter((g) => g.pattern === pattern);
      if (startTime) groups = groups.filter((g) => g.timestamp >= startTime);
      if (endTime) groups = groups.filter((g) => g.timestamp <= endTime);
      return groups.sort((a, b) => b.timestamp - a.timestamp).slice(0, boundedLimit);
    }

    const stored = await this.storage.getCorrelatedGroups({
      startTime,
      endTime,
      pattern: pattern as string,
      limit: boundedLimit,
      involvingConnectionId: connectionId,
    });
    const truncated = new Set<string>();
    const budget = { rows: MAX_CORRELATED_MEMBER_ROWS };
    const members = new Map<string, AnomalyEvent>();
    for (let i = 0; i < stored.length; i += CORRELATION_ID_CHUNK_SIZE) {
      const chunk = stored.slice(i, i + CORRELATION_ID_CHUNK_SIZE);
      for (const member of await this.readGroupMembers(chunk, truncated, budget)) {
        members.set(member.id, this.storedToAnomalyEvent(member));
      }
    }
    const ordered = [...members.values()].sort(
      (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id),
    );

    const cachedValues = new Map(
      this.recentGroups.flatMap((group) => (group.values ? [[group.correlationId, group.values] as const] : [])),
    );
    return stored.map((s) => {
      const ids = new Set(s.anomalyIds);
      const values = cachedValues.get(s.correlationId);
      return {
        correlationId: s.correlationId,
        timestamp: s.timestamp,
        pattern: s.pattern as AnomalyPattern,
        severity: s.severity as AnomalySeverity,
        diagnosis: s.diagnosis,
        recommendations: s.recommendations,
        anomalies: ordered.filter((a) => a.correlationId === s.correlationId || ids.has(a.id)),
        ...(values ? { values } : {}),
        ...(truncated.has(s.correlationId) ? { truncated: true } : {}),
      };
    });
  }

  private async readGroupMembers(
    groups: StoredCorrelatedGroup[],
    truncated: Set<string>,
    budget: { rows: number },
  ): Promise<StoredAnomalyEvent[]> {
    if (budget.rows <= 0) {
      groups.forEach((group) => truncated.add(group.correlationId));
      return [];
    }
    const limit = Math.min(this.maxRecentEvents * groups.length, budget.rows);
    const members = await this.storage.getCorrelatedGroupMembers(
      groups.map((group) => group.correlationId),
      groups.flatMap((group) => group.anomalyIds ?? []),
      this.maxRecentEvents,
      limit,
    );
    if (members.length < limit || groups.length === 1) {
      budget.rows -= members.length;
      if (members.length >= limit) truncated.add(groups[0].correlationId);
      return members;
    }
    const middle = Math.ceil(groups.length / 2);
    return [
      ...(await this.readGroupMembers(groups.slice(0, middle), truncated, budget)),
      ...(await this.readGroupMembers(groups.slice(middle), truncated, budget)),
    ];
  }

  async getReplicationDivergenceHistory(
    connectionId: string,
    startTime: number,
    endTime: number,
  ): Promise<ReplicaDivergenceHistory[]> {
    // A node registered as its own connection is tracked there and retired
    // from the seed's fan-out, so the seed's own rows stop at that point.
    const members = this.connectionRegistry
      .listMembers(connectionId)
      .filter((member) => member.membership?.retiredAt === undefined);
    const histories = await Promise.all(
      [connectionId, ...members.map((member) => member.id)].map((id) =>
        this.connectionDivergenceHistory(id, startTime, endTime),
      ),
    );
    return histories.length === 1 ? histories[0] : mergeReplicaHistories(histories);
  }

  private async connectionDivergenceHistory(
    connectionId: string,
    startTime: number,
    endTime: number,
  ): Promise<ReplicaDivergenceHistory[]> {
    const keys = this.divergenceKeysOf(connectionId);
    const captured = keys.flatMap((key) => {
      const state = this.divergenceState.get(key);
      return state ? [{ key, state }] : [];
    });
    const states = captured.map(({ state }) => state);
    const nodeKeys = new Map(
      captured.filter(({ key }) => key !== connectionId).map(({ key, state }) => [state, key] as const),
    );
    const stateOf = (replica: string) =>
      states.find((s) => s.replicas.has(replica) || s.observed.has(replica)) ?? states[0];
    const series = new Map<string, DivergenceWindow[]>();
    try {
      const retiredEnd = this.divergenceRetiredWindowEnd.get(connectionId) ?? -Infinity;
      const held =
        states.length > 0 &&
        startTime > retiredEnd &&
        states.every((s) => divergenceWindowsHeld(s, startTime));
      const stored = held
        ? []
        : await this.storage.getReplicationDivergenceWindows({
            connectionId,
            startTime,
            endTime,
            limit: DIVERGENCE_HISTORY_QUERY_WINDOWS,
          });
      for (const row of stored) {
        const windows = series.get(row.replicaAddr) ?? [];
        windows.push({
          start: row.windowStart,
          end: row.windowEnd,
          gapBytes: row.gapBytes,
          bytesPerSec: row.bytesPerSec,
          secondsBehind: row.secondsBehind,
          replicaGapBytes: row.replicaGapBytes,
          replicaView: row.replicaView,
        });
        series.set(row.replicaAddr, windows);
      }
    } catch (err) {
      this.logger.warn(
        `Failed to read replication divergence windows, using in-memory history: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const inMemory = [
      ...states.flatMap((s) =>
        [...s.replicas.values()].flatMap((r) => r.windows.map((w) => ({ ...w, addr: r.addr }))),
      ),
      ...(this.divergencePendingWindows.get(connectionId) ?? []),
    ]
      .filter((w) => w.end >= startTime && w.end <= endTime)
      .sort((a, b) => a.end - b.end);
    const seenEnds = new Map(
      [...series.entries()].map(([addr, windows]) => [addr, new Set(windows.map((w) => w.end))]),
    );
    for (const { addr, ...window } of inMemory) {
      const ends = seenEnds.get(addr) ?? new Set<number>();
      seenEnds.set(addr, ends);
      if (ends.has(window.end)) continue;
      ends.add(window.end);
      series.set(addr, [...(series.get(addr) ?? []), window]);
    }
    for (const windows of series.values()) windows.sort((a, b) => a.end - b.end);
    const now = Date.now();
    const staleAfterOf = (state: DivergenceConnectionState | undefined) => {
      const nodeKey = state && nodeKeys.get(state);
      return divergenceWindowMs(nodeKey ? this.nodeReadIntervalMs(connectionId, nodeKey) : this.getIntervalMs());
    };
    const orphaned = new Set(keys.flatMap((key) => [...(this.divergenceOrphans.get(key)?.keys() ?? [])]));
    return [...series.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([replica, windows]) => {
        const state = stateOf(replica);
        const staleAfterMs = staleAfterOf(state);
        const observed = replicaObservedLevel(
          state,
          replica,
          now,
          staleAfterMs,
          endTime >= now - staleAfterMs ? windows[windows.length - 1] : undefined,
        );
        const level = observed === 'none' && orphaned.has(replica) ? 'behind' : observed;
        const latest =
          level === 'unobserved' ? null : (staleAckWindow(state, replica) ?? windows[windows.length - 1] ?? null);
        return {
          replica,
          level,
          latest: latest && withReplicaView(latest),
          windows: windows.map(withReplicaView),
        };
      });
  }

  private async detectRecoveryAmplification(
    sample: ReplicationStreamSample,
    info: Record<string, string>,
    ctx: ConnectionContext,
    nodeAddr?: string,
  ): Promise<void> {
    const key = nodeAddr ? topologyStateKey(ctx.connectionId, nodeAddr) : ctx.connectionId;
    const coverage = this.backlogCoverage.get(key) ?? createBacklogCoverageState();
    this.backlogCoverage.set(key, coverage);
    const coverageSec = observeBacklogCoverage(coverage, sample);
    const levelBefore = coverage.level;
    const step = stepBacklogCoverage(coverage, coverageSec);
    if (step.escalatedTo) {
      try {
        await this.emitBacklogCoverageRisk(
          ctx,
          sample,
          coverageSec!,
          step.escalatedTo,
          levelBefore,
          key,
          nodeAddr,
        );
      } catch (err) {
        coverage.level = levelBefore;
        throw err;
      }
    }
    this.noteBacklogHeld(key, nodeAddr ?? `${ctx.host}:${ctx.port}`, coverage.level, coverageSec, sample);
    if (step.cleared) await this.settleBacklogCoverageEvent(key);
    if (backlogCoverageRecovered(coverageSec)) {
      await this.settleEvents(this.staleBacklogEventIds, key);
    }
    await this.settleResyncEvents(sample, key);

    if (sample.role !== 'primary') {
      this.resyncEscalation.delete(key);
      return;
    }
    const counters = {
      full: this.parseNumber(info.sync_full) ?? 0,
      partialOk: this.parseNumber(info.sync_partial_ok) ?? 0,
      partialErr: this.parseNumber(info.sync_partial_err) ?? 0,
    };
    const state = this.resyncEscalation.get(key) ?? createResyncEscalationState();
    this.resyncEscalation.set(key, state);
    for (const escalation of observeResyncEscalation(state, sample, counters, coverageSec)) {
      const event = this.buildResyncEscalationEvent(ctx, escalation, nodeAddr);
      await this.addAnomaly(event, ctx);
      this.resyncEscalationEvents.set(key, [
        ...(this.resyncEscalationEvents.get(key) ?? []),
        { id: event.id, addr: escalation.addr, since: sample.timestamp },
      ]);
    }
  }

  private async settleResyncEvents(
    sample: ReplicationStreamSample,
    key: string,
  ): Promise<void> {
    const tracked = this.resyncEscalationEvents.get(key);
    if (!tracked) return;
    const pending: TrackedResyncEvent[] = [];
    for (const event of tracked) {
      if (
        !resyncSettled(sample, event.addr, event.since) ||
        (await this.resolveAnomalyOutcome(event.id)) === 'retry'
      ) {
        pending.push(event);
      }
    }
    if (pending.length > 0) this.resyncEscalationEvents.set(key, pending);
    else this.resyncEscalationEvents.delete(key);
  }

  // A primary held at warning or above keeps its hold, with the highest write rate read in it,
  // until the coverage recovers. A poll that cannot judge the coverage keeps the hold as it was;
  // a new backlog size starts it again, since the pressure was judged against the old one.
  private noteBacklogHeld(
    key: string,
    nodeAddr: string,
    level: BacklogCoverageLevel,
    coverageSec: number | null,
    sample: ReplicationStreamSample,
  ): void {
    if (level === 'none' || sample.role !== 'primary') {
      this.backlogHeld.delete(key);
      return;
    }
    const { replBacklogSize, bytesPerSec, bytesPerSecEwma } = sample;
    if (
      coverageSec === null ||
      !Number.isFinite(coverageSec) ||
      replBacklogSize === null ||
      bytesPerSec === null ||
      bytesPerSecEwma === null
    ) {
      return;
    }
    const previous = this.backlogHeld.get(key);
    const going = previous !== undefined && previous.replBacklogSize === replBacklogSize;
    const rate = Math.max(bytesPerSec, bytesPerSecEwma);
    this.backlogHeld.set(key, {
      nodeAddr,
      level,
      since: going ? previous.since : sample.timestamp,
      lastAt: sample.timestamp,
      coverageSec,
      bytesPerSecEwma,
      bytesPerSecPeak: going ? Math.max(previous.bytesPerSecPeak, rate) : rate,
      replBacklogSize,
    });
  }

  /**
   * Primaries of this connection's cluster (the seed and its members) whose replication backlog
   * covers less than a minute of writes, with when that began, the highest write rate read since
   * and the backlog size it was judged against, in bytes.
   */
  backlogPressure(connectionId: string): BacklogHeld[] {
    const peers = new Set(this.slotMovePeersOf(connectionId));
    const now = Date.now();
    return [...this.backlogHeld]
      .filter(([key, held]) => peers.has(connectionOfStateKey(key)) && now - held.lastAt <= BACKLOG_HELD_MS)
      .map(([, held]) => ({ ...held }));
  }

  private async emitBacklogCoverageRisk(
    ctx: ConnectionContext,
    sample: ReplicationStreamSample,
    coverageSec: number,
    level: BacklogCoverageLevel,
    levelBefore: BacklogCoverageLevel,
    key: string,
    nodeAddr?: string,
  ): Promise<void> {
    const severity = level === 'critical' ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING;
    const threshold =
      level === 'critical' ? BACKLOG_COVERAGE_CRITICAL_SEC : BACKLOG_COVERAGE_WARNING_SEC;
    const rate = Math.max(sample.bytesPerSec ?? 0, sample.bytesPerSecEwma ?? 0);
    // Size to cover the warning window at the rate the coverage was measured
    // with, plus 25%: 75s, past the 72s at which the warning clears.
    const values =
      sample.replBacklogSize !== null && rate > 0
        ? [
            {
              setting: 'repl-backlog-size',
              current: megabytes(sample.replBacklogSize, false),
              target: megabytes(rate * BACKLOG_COVERAGE_WARNING_SEC * 1.25, true),
              unit: 'MB',
            },
          ]
        : undefined;
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp: sample.timestamp,
      metricType: MetricType.BACKLOG_COVERAGE_RISK,
      anomalyType: AnomalyType.DROP,
      severity,
      value: coverageSec,
      baseline: threshold,
      stdDev: 0,
      zScore: 0,
      threshold,
      ...(values ? { values } : {}),
      message:
        `Replication backlog covers only ${coverageSec.toFixed(1)}s of writes at ` +
        `${Math.round(rate)} bytes/s: a replica disconnected for longer than that needs a full ` +
        `resync. Raise repl-backlog-size or reduce the write rate.`,
      resolved: false,
      connectionId: ctx.connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    const previous = this.backlogCoverageEventIds.get(key);
    this.backlogCoverageEventIds.set(key, event.id);
    await this.addLatchedAnomaly(event, ctx, key, () => {
      const coverage = this.backlogCoverage.get(key);
      if (coverage?.level === level) coverage.level = levelBefore;
      if (this.backlogCoverageEventIds.get(key) === event.id) {
        this.backlogCoverageEventIds.delete(key);
      }
    });
    if (previous) await this.closeBacklogEvent(key, previous);
  }

  private async settleBacklogCoverageEvent(key: string): Promise<void> {
    const id = this.backlogCoverageEventIds.get(key);
    if (!id) return;
    this.backlogCoverageEventIds.delete(key);
    await this.closeBacklogEvent(key, id);
  }

  private async closeBacklogEvent(key: string, id: string): Promise<void> {
    if ((await this.resolveAnomalyOutcome(id)) !== 'retry') return;
    this.staleBacklogEventIds.set(key, [...(this.staleBacklogEventIds.get(key) ?? []), id]);
  }

  private buildResyncEscalationEvent(
    ctx: ConnectionContext,
    escalation: ResyncEscalation,
    nodeAddr?: string,
  ): AnomalyEvent {
    const seconds = escalation.disconnectedForMs / 1000;
    const coverage =
      escalation.coverageSec === null || !Number.isFinite(escalation.coverageSec)
        ? 'unknown'
        : `${escalation.coverageSec.toFixed(1)}s`;
    const counters = [
      escalation.fullSyncs > 0 ? `sync_full +${escalation.fullSyncs}` : null,
      escalation.partialSyncErrors > 0 ? `sync_partial_err +${escalation.partialSyncErrors}` : null,
    ]
      .filter((part) => part !== null)
      .join(', ');
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp: escalation.occurredAt,
      metricType: MetricType.RESYNC_ESCALATION,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: seconds,
      baseline: 0,
      stdDev: 0,
      zScore: 0,
      threshold: 0,
      message: escalation.syncState
        ? `Replica ${escalation.addr} could not resume from the backlog and is in a full resync ` +
          `(state ${escalation.syncState}, ${seconds.toFixed(0)}s after it disconnected; ` +
          `backlog coverage at disconnect ${coverage}).`
        : `Replica ${escalation.addr} came back after ${seconds.toFixed(0)}s and could not resume ` +
          `from the backlog (${counters}; backlog coverage at disconnect ${coverage}).`,
      replicaAddr: escalation.addr,
      resolved: false,
      connectionId: ctx.connectionId,
      ...(nodeAddr ? { nodeAddr } : {}),
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${event.message}`);
    return event;
  }

  private async detectReplicationDivergence(
    sample: ReplicationStreamSample,
    ctx: ConnectionContext,
    nodeAddr?: string,
    readPrimary: () => Promise<Record<string, string>> = () => this.readReplicationInfo(ctx.client),
  ): Promise<void> {
    this.reclaimRemovedConnection(ctx.connectionId);
    const key = nodeAddr ? topologyStateKey(ctx.connectionId, nodeAddr) : ctx.connectionId;
    const state = this.divergenceState.get(key) ?? createDivergenceState();
    this.divergenceState.set(key, state);
    try {
      if (!this.divergenceOrphansSwept.has(key)) {
        await this.collectOrphanedDivergenceEvents(state, ctx, key, nodeAddr);
      }

      const windowsBefore = state.closedWindowCount;
      const observed = observeDivergence(
        state,
        sample,
        divergenceWindowMs(nodeAddr ? this.nodeReadIntervalMs(ctx.connectionId, key) : this.getIntervalMs()),
      );
      const windowClosed = state.closedWindowCount > windowsBefore;
      const samples = windowClosed
        ? await this.sampleReplicas(ctx, replicasToSample(state, observed), !nodeAddr, readPrimary)
        : new Map<string, ReplicaSample>();
      const outcomes = windowClosed ? applyReplicaViews(state, observed, replicaReadings(samples)) : observed;
      for (const outcome of outcomes) {
        if (outcome.kind === 'divergence') {
          const view = samples.get(outcome.addr)?.view ?? null;
          if (view && outcome.reason !== 'not_acking' && replicaCaughtUp(view)) {
            this.logger.debug(
              `Replica ${outcome.addr} of ${ctx.connectionName} reports it is caught up; skipping the divergence alert.`,
            );
            continue;
          }
          await this.emitReplicationDivergence(state, outcome, ctx, sample.timestamp, key, nodeAddr, view);
        } else if (outcome.kind === 'views_disagree') {
          await this.emitViewDisagreement(state, outcome, ctx, sample.timestamp, nodeAddr);
        } else if (outcome.kind === 'views_agree') {
          await this.resolveViewDisagreement(state, outcome, key);
        } else {
          await this.resolveReplicationDivergence(state, outcome, ctx, sample.timestamp, key);
        }
      }
      await this.settleOrphanedDivergenceEvents(state, ctx, key);
      await this.persistDivergenceWindows(state, ctx);
      if (!nodeAddr) await this.pruneDivergenceWindows(ctx, sample.timestamp);
    } finally {
      this.publishReplicationSignals(ctx, nodeAddr, state, sample);
    }
  }

  private publishReplicationSignals(
    ctx: ConnectionContext,
    nodeAddr: string | undefined,
    state: DivergenceConnectionState,
    sample: ReplicationStreamSample,
  ): void {
    const primary = sample.role === 'primary';
    const rate = primary ? sample.bytesPerSecEwma : null;
    const backlog = primary ? sample.replBacklogSize : null;
    const present = new Set(sample.replicas.map((line) => line.addr));
    try {
      this.prometheusService.updateReplicationSignals(
        ctx.connectionId,
        nodeAddr ?? `${ctx.host}:${ctx.port}`,
        {
          replicas: [...new Set([...state.replicas.keys(), ...state.staleAcks])]
            .filter((addr) => present.has(addr))
            .map((addr) => {
            const replica = state.replicas.get(addr);
            const latest = staleAckWindow(state, addr) ?? replica?.windows.at(-1);
            return {
              replica: addr,
              gapBytes: latest?.gapBytes ?? null,
              secondsBehind: latest?.secondsBehind ?? null,
              level: DIVERGENCE_LEVEL_GAUGE[replica?.level ?? 'none'],
            };
          }),
          writeRateBytesPerSecond: rate,
          backlogCoverageSeconds: rate !== null && rate > 0 && backlog !== null ? backlog / rate : null,
        },
      );
    } catch (err) {
      this.logger.debug(
        `Failed to update replication gauges for ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private clearRetrySignals(connectionId: string, node: string): void {
    try {
      this.prometheusService.clearRetrySignals(connectionId, node);
    } catch (err) {
      this.logger.debug(
        `Failed to clear retry amplification gauges for ${node}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private nodeDetectorKeysOf(connectionId: string): string[] {
    const keys = new Set<string>();
    for (const map of this.nodeDetectorMaps()) {
      for (const key of map.keys()) {
        if (key !== connectionId && isTopologyStateKeyOf(key, connectionId)) keys.add(key);
      }
    }
    return [...keys];
  }

  private nodeDetectorMaps(): Map<string, unknown>[] {
    return [
      this.backlogCoverage,
      this.backlogCoverageEventIds,
      this.backlogHeld,
      this.staleBacklogEventIds,
      this.resyncEscalation,
      this.resyncEscalationEvents,
      this.forkMemoryState,
      this.forkMemLastChanges,
      this.forkMemoryOnSharedHost,
      this.cobState,
      this.cobLastSyncFull,
      this.cobLimitCache,
      this.cobLimitRecheck,
      this.cobHeld,
      this.failedSnapshotHeld,
      this.fragmentedHeld,
      this.fanoutNodeEventIds,
      this.restoredCobLevel,
    ];
  }

  private nodeDetectorEventIds(key: string): string[] {
    const current = this.backlogCoverageEventIds.get(key);
    return [
      ...(current ? [current] : []),
      ...(this.staleBacklogEventIds.get(key) ?? []),
      ...(this.resyncEscalationEvents.get(key) ?? []).map((e) => e.id),
      ...(this.fanoutNodeEventIds.get(key)?.keys() ?? []),
    ];
  }

  private retireNodeDetectors(key: string): void {
    for (const id of this.nodeDetectorEventIds(key)) this.closeLater(id);
    this.forgetNodeDetectors(key);
  }

  private forgetNodeDetectors(key: string): void {
    for (const map of this.nodeDetectorMaps()) map.delete(key);
  }

  private clearFanoutNodeSignals(connectionId: string): void {
    const keys = new Set([...this.divergenceKeysOf(connectionId), ...this.retryAmplificationKeysOf(connectionId)]);
    for (const key of keys) {
      if (key !== connectionId) this.clearNodeSignals(connectionId, key);
    }
  }

  private clearNodeSignals(connectionId: string, key: string): void {
    try {
      this.prometheusService.clearNodeSignals(connectionId, key.slice(connectionId.length + 1));
    } catch (err) {
      this.logger.debug(
        `Failed to clear node gauges for ${key}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private async readReplicationInfo(client: DatabasePort): Promise<Record<string, string>> {
    return this.convertInfoToRecord(await client.getInfoParsed(['replication']));
  }

  private async sampleReplicas(
    ctx: ConnectionContext,
    addrs: string[],
    ownPrimary: boolean,
    readPrimary: () => Promise<Record<string, string>>,
  ): Promise<Map<string, ReplicaSample>> {
    const read = await Promise.all(
      addrs.map(async (addr) => [addr, await this.readReplica(ctx, addr, ownPrimary)] as const),
    );
    const attempted = read.filter(
      (entry): entry is readonly [string, Record<string, string> | Error] => entry[1] !== null,
    );
    if (attempted.length === 0) return new Map();
    let primary: Record<string, string> | null = null;
    if (attempted.some(([, replica]) => !(replica instanceof Error))) {
      try {
        const budget = this.crossCheckBudget(ctx.connectionId);
        primary = await withTimeout(readPrimary(), budget, 'Re-reading the primary timed out');
      } catch (err) {
        this.logger.debug(
          `Could not re-read the primary of ${ctx.connectionName} for the replica cross-check: ${
            err instanceof Error ? err.message : err
          }`,
        );
        return new Map();
      }
    }
    return new Map(
      attempted.map(([addr, replica]) => [
        addr,
        replica instanceof Error || primary === null ? UNREACHABLE_REPLICA : sampleReplicaView(replica, primary, addr),
      ]),
    );
  }

  private async readReplica(
    ctx: ConnectionContext,
    replicaAddr: string,
    ownPrimary: boolean,
  ): Promise<Record<string, string> | Error | null> {
    const address = splitHostPort(replicaAddr);
    if (!address) return null;
    const reader = this.replicaReader(ctx, address.host, address.port, ownPrimary);
    if (!reader) return null;
    const inFlight = `${ctx.connectionId}:${replicaAddr}:${reader.via}`;
    try {
      const budget = this.crossCheckBudget(ctx.connectionId, AnomalyService.PRIMARY_REREAD_RESERVE_MS);
      if (budget < AnomalyService.REPLICA_READ_MIN_MS) throw new Error('too little time left to read the replica');
      if (this.replicaReadsInFlight.has(inFlight)) throw new Error('the previous read has not returned');
      this.replicaReadsInFlight.add(inFlight);
      const pending = reader.read(Date.now() + budget);
      const release = () => {
        this.replicaReadsInFlight.delete(inFlight);
      };
      pending.then(release, release);
      return await withTimeout(pending, budget, `Reading replica ${replicaAddr} timed out`);
    } catch (err) {
      this.logger.debug(
        `Could not read replica ${replicaAddr} of ${ctx.connectionName}: ${err instanceof Error ? err.message : err}`,
      );
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  private crossCheckBudget(connectionId: string, reserveMs = 0): number {
    let deadline = this.crossCheckDeadline.get(connectionId);
    if (deadline === null) {
      deadline = Date.now() + AnomalyService.FANOUT_COMMAND_TIMEOUT_MS;
      this.crossCheckDeadline.set(connectionId, deadline);
    }
    const budget =
      Math.min(AnomalyService.FANOUT_COMMAND_TIMEOUT_MS, deadline === undefined ? Infinity : deadline - Date.now()) -
      reserveMs;
    if (budget <= 0) throw new Error('no time left in this poll');
    return budget;
  }

  private replicaReader(
    ctx: ConnectionContext,
    host: string,
    port: number,
    ownPrimary: boolean,
  ): { via: string; read: (deadline: number) => Promise<Record<string, string>> } | null {
    const connectionId = ctx.connectionId;
    const registeredId = this.connectionRegistry.findIdByHostPort(host, port);
    if (
      registeredId &&
      registeredId !== connectionId &&
      this.connectionRegistry.list().some((c) => c.id === registeredId && c.isConnected)
    ) {
      return { via: registeredId, read: () => this.readReplicationInfo(this.connectionRegistry.get(registeredId)) };
    }
    const discovery = this.clusterDiscovery;
    if (!discovery || !this.dialsDataNodes(connectionId)) return null;
    const readNode = async (
      pending: Promise<{ info(section: string): Promise<string>; disconnect(): void }>,
      deadline: number,
    ) => {
      const client = await pending;
      if (deadline <= Date.now()) throw new Error('no time left to read the replica');
      try {
        const reply = await withTimeout(
          client.info('replication'),
          AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
          AnomalyService.REPLICA_READ_TIMED_OUT,
        );
        return this.convertInfoToRecord(InfoParser.parse(reply));
      } catch (err) {
        if (err instanceof Error && err.message === AnomalyService.REPLICA_READ_TIMED_OUT) client.disconnect();
        throw err;
      }
    };
    const discovered = (read: (deadline: number) => Promise<Record<string, string>>) => ({ via: 'discovered', read });
    if (this.clusterViews.has(connectionId)) {
      return discovered(async (deadline) => {
        const nodes = await discovery.discoverNodes(connectionId);
        const node = nodes.find((n) => {
          const nodeAddress = splitHostPort(n.address);
          return n.role === 'replica' && nodeAddress?.host === host && nodeAddress.port === port;
        });
        if (!node) throw new Error(`${host}:${port} is not a replica in CLUSTER NODES`);
        return readNode(discovery.getNodeConnection(node.id, connectionId), deadline);
      });
    }
    const membership = this.connectionRegistry.getConfig(connectionId)?.membership;
    const seedId = membership?.source === 'sentinel' ? membership.seedId : connectionId;
    const wanted = `${host.toLowerCase()}:${port}`;
    const reported = [...(this.sentinelReplicaAddrs.get(seedId) ?? [])].find((a) => a.toLowerCase() === wanted);
    const sentinelAddress = reported ? splitHostPort(reported) : null;
    if (sentinelAddress && this.connectionRegistry.sentinelDataNodeCredentials(seedId) !== null) {
      return discovered((deadline) =>
        readNode(discovery.getAddressConnection(sentinelAddress.host, sentinelAddress.port, seedId), deadline),
      );
    }
    if (ownPrimary && !membership && !AnomalyService.connectionIsSentinel(ctx)) {
      return discovered(async (deadline) => {
        const [peers, addresses] = await Promise.all([
          ctx.client.getClients({ type: 'replica' }),
          this.resolveHost(host),
        ]);
        const connectedFrom = new Set(
          peers.flatMap((peer) => {
            const peerHost = splitHostPort(peer.addr)?.host;
            return peerHost === undefined ? [] : [normalizeIp(peerHost)];
          }),
        );
        const verified = [...addresses].find((address) => connectedFrom.has(address));
        if (!verified) throw new Error(`no replica is connected to the primary from ${host}`);
        const hostname = isIP(host) ? [] : [host];
        return readNode(discovery.getReplicaConnection(verified, port, connectionId, ...hostname), deadline);
      });
    }
    return null;
  }

  private async resolveHost(host: string): Promise<Set<string>> {
    if (isIP(host)) return new Set([normalizeIp(host)]);
    const resolved = await lookup(host, { all: true });
    return new Set(resolved.map(({ address }) => normalizeIp(address)));
  }

  private static readonly TOPOLOGY_CLAIM_STALE_MS = 30_000;
  private static readonly NODE_VIEW_STALE_MS = 30_000;
  private static readonly TOPOLOGY_BACKOFF_MAX_POLLS = 8;

  /** A fan-out read the node refused for its credentials, not for reachability. */
  private static isFanoutAuthError(err: unknown): boolean {
    return isAuthErrorReply(err instanceof Error ? err.message : String(err));
  }

  private topologyClaimStaleMs(): number {
    return Math.max(3 * this.getIntervalMs(), AnomalyService.TOPOLOGY_CLAIM_STALE_MS);
  }

  private dialsDataNodes(connectionId: string): boolean {
    return dialsDataNodes(this.connectionRegistry.getConfig(connectionId));
  }

  private sentinelDivergenceTargets(
    ctx: ConnectionContext,
  ): { scope: TopologyScope | null; gap: FanoutGap | null } {
    const masters = this.sentinelMastersSnapshot.get(ctx.connectionId);
    const known = masters ? sentinelTargets(masters, this.registeredAddresses()) : null;
    const reason = this.sentinelFanoutGap(ctx);
    if (reason) {
      // Without a topology there is nothing to tell apart from a real gap.
      const gap = known ? this.undialedGap(ctx.connectionId, known, reason) : { reason, notDialed: 0 };
      if (gap.reason === reason) this.noticeFanoutGap(ctx, reason);
      return { scope: { targets: [], members: new Set() }, gap };
    }
    this.fanoutGapNoticed.delete(ctx.connectionId);
    if (known) return { scope: known, gap: null };
    const unread = this.sentinelMastersFailed.has(ctx.connectionId) ? 'topology_unreadable' : 'topology_unknown';
    return { scope: null, gap: { reason: unread, notDialed: 0 } };
  }

  /**
   * A topology the connection does not dial. Its primaries that are registered
   * on their own, or checked by another connection, are no gap: a Sentinel
   * without data-node credentials whose primaries are all covered reports
   * `no_targets` or `covered_elsewhere`, not the missing credentials.
   */
  private undialedGap(connectionId: string, scope: TopologyScope, reason: FanoutCoverageReason): FanoutGap {
    const now = Date.now();
    const staleMs = this.topologyClaimStaleMs();
    const notDialed = [...scope.members].filter(
      (addr) => !this.topologyTargetClaims.heldByOther(connectionId, addr, now, staleMs),
    ).length;
    if (notDialed > 0) return { reason, notDialed };
    return { reason: scope.members.size > 0 ? 'covered_elsewhere' : 'no_targets', notDialed: 0 };
  }

  /**
   * Why a Sentinel connection's primaries cannot be dialed, or null when they
   * can. The Sentinel's own credentials are never sent to an address it
   * reports, so without data-node credentials the fan-out skips every primary
   * rather than trying without AUTH: that would fail on every authenticated
   * node, poll after poll, and read as "unreachable" instead of "not
   * configured".
   */
  private sentinelFanoutGap(ctx: ConnectionContext): FanoutCoverageReason | null {
    if (this.connectionRegistry.sentinelDataNodeCredentials(ctx.connectionId) !== null) return null;
    // Follows the checks sentinelDataNodeCredentials refuses on (bar
    // `membership`: a managed child is a data node, never a Sentinel), so the
    // reason names what actually blocks the fan-out.
    const config = this.connectionRegistry.getConfig(ctx.connectionId);
    if (config?.sshTunnel?.enabled) return 'ssh_tunnel';
    if (!dialsDataNodes(config) || ctx.connectionType === 'agent') return 'agent_connection';
    // A data-node password still marked encrypted after loading is one the
    // stored key could not decrypt.
    if (config?.nodePassword && config.nodePasswordEncrypted) return 'sentinel_credentials_unreadable';
    if (config?.nodeUsername === undefined && config?.nodePassword === undefined) {
      return config?.authMode === 'certificate' ? 'certificate_auth' : 'no_sentinel_credentials';
    }
    // Data-node credentials are set, but another stored secret (the password,
    // TLS key or SSH material) failed to decrypt.
    return config?.credentialStatus === 'decryption_failed' ? 'connection_secrets_unreadable' : 'no_sentinel_credentials';
  }

  private static readonly FANOUT_GAP_NOTICES: Partial<Record<FanoutCoverageReason, string>> = {
    no_sentinel_credentials:
      'the connection has no data-node credentials. Set nodeUsername/nodePassword ("Data node credentials" in the connection form, or DB_NODE_USERNAME/DB_NODE_PASSWORD for the connection from the environment), or "Connect to data nodes without a username" with an empty password when the data nodes need no AUTH.',
    sentinel_credentials_unreadable:
      'its stored data-node password could not be decrypted. Check that ENCRYPTION_KEY is set to the key the connection was saved with.',
    connection_secrets_unreadable:
      'its stored secrets (password, TLS key or SSH material) could not be decrypted. Check that ENCRYPTION_KEY is set to the key the connection was saved with.',
    certificate_auth:
      'the connection uses certificate auth, and the connection form stores no data-node settings in that mode. Add it through POST /api/connections with nodeUsername "" to check the data nodes with the client certificate, or with nodeUsername/nodePassword for AUTH. For the connection from the environment, set DB_NODE_USERNAME="" (or DB_NODE_USERNAME/DB_NODE_PASSWORD) and restart instead.',
  };

  /**
   * Logs a fan-out gap once per connection and reason. Only a different
   * reason, or the gap closing (sentinelDivergenceTargets clears it), re-arms
   * the notice: primaries flipping between covered and not as another
   * connection's claim comes and goes do not. Reasons with nothing to fix (an
   * SSH tunnel, the agent) are not logged.
   */
  private noticeFanoutGap(ctx: ConnectionContext, reason: FanoutCoverageReason): void {
    const notice = AnomalyService.FANOUT_GAP_NOTICES[reason];
    if (!notice || this.fanoutGapNoticed.get(ctx.connectionId) === reason) return;
    this.fanoutGapNoticed.set(ctx.connectionId, reason);
    this.logger.warn(
      `Node fan-out for ${ctx.connectionName}: the primaries this Sentinel monitors are not checked because ${notice}`,
    );
  }

  private recordFanoutCoverage(
    ctx: ConnectionContext,
    topology: FanoutCoverage['topology'],
    coverage: Pick<FanoutCoverage, FanoutCount | 'reason'>,
    pickedSweepPolls: number | null = null,
  ): void {
    const reading = coverage.reason === null && pickedSweepPolls !== null;
    const sweepPolls = reading ? pickedSweepPolls : 1;
    const sweepMs = this.getIntervalMs() * sweepPolls;
    this.fanoutCoverage.set(ctx.connectionId, {
      connectionId: ctx.connectionId,
      topology,
      ...coverage,
      tunnelled: !!this.connectionRegistry.getConfig(ctx.connectionId)?.sshTunnel?.enabled,
      targetLimit: TOPOLOGY_TARGET_LIMIT,
      sweepMs,
      sweepPolls,
      timeoutMs: AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
      timestamp: Date.now(),
    });
    this.fanoutCoverageWithdrawn.delete(ctx.connectionId);
    this.publishFanoutCoverage(
      ctx.connectionId,
      coverage.reason === 'not_applicable' ? null : coverage,
      reading ? sweepMs : null,
    );
  }

  private publishFanoutCoverage(
    connectionId: string,
    coverage: Pick<FanoutCoverage, FanoutCount | 'reason'> | null,
    sweepMs: number | null = null,
  ): void {
    try {
      this.prometheusService.updateFanoutCoverage(connectionId, coverage);
      this.prometheusService.updateFanoutSweep(connectionId, sweepMs);
    } catch (err) {
      this.logger.debug(
        `Failed to update fan-out coverage gauges for ${connectionId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Withdraws the gauges of coverage no poll has refreshed for a while: a
   * disconnected connection, or one whose polls fail before the topology is
   * read, would otherwise keep exporting its last cycle as current. The entry
   * itself stays, marked stale, so the dashboard says the checks stopped
   * rather than showing nothing, which reads as full coverage. Runs on every
   * poll, the summary timer and each API read.
   */
  private sweepStaleFanoutCoverage(now = Date.now()): void {
    const staleMs = this.topologyClaimStaleMs();
    for (const [connectionId, coverage] of this.fanoutCoverage) {
      if (now - coverage.timestamp <= staleMs || this.fanoutCoverageWithdrawn.has(connectionId)) continue;
      this.fanoutCoverageWithdrawn.add(connectionId);
      this.publishFanoutCoverage(connectionId, null);
    }
  }

  getFanoutCoverage(connectionId?: string): FanoutCoverage[] {
    const now = Date.now();
    this.sweepStaleFanoutCoverage(now);
    const entries = connectionId
      ? [this.fanoutCoverage.get(connectionId)].filter((c): c is StoredFanoutCoverage => c !== undefined)
      : [...this.fanoutCoverage.values()];
    // The age comes from the server clock, so a skewed browser clock cannot
    // make fresh coverage look old or the reverse.
    return entries
      .map((c) => ({ ...c, ageMs: now - c.timestamp, stale: this.fanoutCoverageWithdrawn.has(c.connectionId) }))
      .sort((a, b) => a.connectionId.localeCompare(b.connectionId));
  }

  private registeredAddresses(): RegisteredAddress {
    const connected = this.connectionRegistry.list().filter((c) => c.isConnected);
    const registered = new Set(connected.map((c) => `${c.host.toLowerCase()}:${c.port}`));
    // An agent connection is listed as "agent:0", never under its node's
    // address, so it is matched by the node it reported as itself.
    const clusterNodeIds = new Set(
      connected.flatMap((c) => {
        if (c.membership?.source === 'cluster') return [c.membership.nodeId];
        const observed = c.connectionType === 'agent' ? this.connectionRegistry.getObservedNodeId(c.id) : undefined;
        return observed ? [observed] : [];
      }),
    );
    return (host, port, nodeId) =>
      registered.has(`${host.toLowerCase()}:${port}`) || (!!nodeId && clusterNodeIds.has(nodeId));
  }

  private divergenceKeysOf(connectionId: string): string[] {
    const keys = new Set<string>();
    for (const map of [this.divergenceState, this.divergenceOrphans]) {
      for (const key of map.keys()) {
        if (isTopologyStateKeyOf(key, connectionId)) keys.add(key);
      }
    }
    for (const key of this.divergenceOrphansSwept) {
      if (isTopologyStateKeyOf(key, connectionId)) keys.add(key);
    }
    return [...keys];
  }

  private async detectTopologyAnomalies(
    ctx: ConnectionContext,
    scope: TopologyScope,
    gap: FanoutGap | null = null,
    topology: FanoutCoverage['topology'] = null,
  ): Promise<void> {
    if (!this.clusterDiscovery) {
      // Nothing can be dialed without cluster discovery. Say so rather than
      // record nothing, which reads as full coverage, and log it once per
      // connection: the dashboard points at the log for this reason.
      const recorded = gap ?? this.undialedGap(ctx.connectionId, scope, 'fanout_failed');
      if (recorded.reason === 'fanout_failed' && !this.fanoutUndialedNoticed.has(ctx.connectionId)) {
        this.fanoutUndialedNoticed.add(ctx.connectionId);
        this.logger.warn(
          `Node fan-out for ${ctx.connectionName}: the other primaries ${topology === 'sentinel' ? 'this Sentinel monitors' : 'the topology lists'} are not checked because cluster discovery is not available in this deployment.`,
        );
      }
      this.recordFanoutCoverage(ctx, topology, { ...EMPTY_FANOUT, ...recorded });
      return;
    }
    try {
      await this.checkTopologyNodes(ctx, scope, gap, topology);
    } finally {
      this.openDivergenceReads.delete(ctx.connectionId);
    }
  }

  private async checkTopologyNodes(
    ctx: ConnectionContext,
    scope: TopologyScope,
    gap: FanoutGap | null,
    topology: FanoutCoverage['topology'],
  ): Promise<void> {
    const now = Date.now();
    const staleMs = this.topologyClaimStaleMs();
    const pickedBefore = this.fanoutEveryPoll.get(ctx.connectionId)?.picked ?? new Set<string>();
    this.fanoutEveryPoll.delete(ctx.connectionId);
    const reachable = new Set(scope.targets.map((t) => t.addr));
    const claimed = this.topologyTargetClaims.claim(
      ctx.connectionId,
      scope.targets,
      now,
      staleMs,
      [...scope.members].filter((addr) => !reachable.has(addr)),
    );
    const claimedAddrs = new Set(claimed.map((t) => t.addr));
    // Primaries taken over from a connection holding them as down. That one
    // keeps counting them until a read here succeeds, so a failed or
    // backed-off read of one is not counted here as well.
    const takeovers = new Set(
      claimed
        .filter((t) => this.topologyTargetClaims.heldByOther(ctx.connectionId, t.addr, now, staleMs))
        .map((t) => t.addr),
    );
    // A down primary stays with every connection of its topology, so its open
    // alerts stay open until it leaves the topology; only the connection
    // holding it counts it unreachable.
    const kept = new Set(
      [...scope.members].filter((addr) => claimedAddrs.has(addr) || !reachable.has(addr)),
    );
    const down = [...kept].filter(
      (addr) =>
        !reachable.has(addr) && !this.topologyTargetClaims.heldByOther(ctx.connectionId, addr, now, staleMs),
    ).length;
    const coverage = (
      checked: number,
      unreachable: number,
      authFailed: number,
      skipped = 0,
      pickedSweepPolls: number | null = null,
    ) => {
      const notDialed = gap?.notDialed ?? 0;
      const reason =
        gap?.reason ??
        (checked + unreachable + authFailed + skipped > 0
          ? null
          : scope.members.size > 0
            ? 'covered_elsewhere'
            : 'no_targets');
      this.recordFanoutCoverage(
        ctx,
        topology,
        { checked, unreachable, authFailed, skipped, notDialed, reason },
        pickedSweepPolls,
      );
    };
    const active = new Set([...kept].map((addr) => topologyStateKey(ctx.connectionId, addr)));
    for (const key of this.topologyBackoff.keys()) {
      if (isTopologyStateKeyOf(key, ctx.connectionId) && !active.has(key)) this.topologyBackoff.delete(key);
    }
    for (const key of this.fanoutReadOk) {
      if (isTopologyStateKeyOf(key, ctx.connectionId) && !active.has(key)) this.fanoutReadOk.delete(key);
    }
    void this.clusterDiscovery
      ?.retainAddressConnections(
        ctx.connectionId,
        new Set([
          ...claimed.filter((t) => !t.nodeId).map((t) => t.addr),
          ...(this.sentinelReplicaAddrs.get(ctx.connectionId) ?? []),
        ]),
      )
      .catch(() => undefined);
    const readable = claimed.filter(
      (t) => (this.topologyBackoff.get(topologyStateKey(ctx.connectionId, t.addr))?.until ?? 0) <= now,
    );
    const inRotation = new Set(readable.map((t) => t.addr));
    const backedOffTargets = claimed.filter((t) => !inRotation.has(t.addr) && !takeovers.has(t.addr));
    const backedOff = backedOffTargets.length;
    // A primary backing off after refusing the credentials still counts as
    // refusing them, not as unreachable.
    const backedOffAuth = backedOffTargets.filter(
      (t) => this.topologyBackoff.get(topologyStateKey(ctx.connectionId, t.addr))?.auth,
    ).length;
    // Recorded before the awaits below, so a storage error there cannot leave
    // the previous cycle's counts in place.
    if (readable.length === 0) coverage(0, backedOff - backedOffAuth + down, backedOffAuth);
    for (const target of claimed) {
      if (!inRotation.has(target.addr)) this.topologyTargetClaims.releaseTarget(ctx.connectionId, target.addr);
    }
    for (const key of this.divergenceKeysOf(ctx.connectionId)) {
      if (key !== ctx.connectionId && !active.has(key)) {
        this.retireDivergenceScope(key, ctx);
        this.clearNodeSignals(ctx.connectionId, key);
      }
    }
    for (const key of this.retryAmplificationKeysOf(ctx.connectionId)) {
      if (key !== ctx.connectionId && !active.has(key)) {
        this.forgetRetryAmplification(key);
        this.clearNodeSignals(ctx.connectionId, key);
      }
    }
    for (const key of this.nodeDetectorKeysOf(ctx.connectionId)) {
      if (!active.has(key)) this.retireNodeDetectors(key);
    }
    for (const key of this.reshardSnapshotKeysOf(ctx.connectionId)) {
      if (key !== ctx.connectionId && !active.has(key)) {
        this.reshardSnapshot.delete(key);
        this.reshardMissedReads.delete(key);
        this.reshardNodeSelves.delete(key);
      }
    }
    this.forgetNodeWriteP99(ctx.connectionId, active);
    // A primary waiting its turn in the rotation keeps its signals and its
    // reshard view; only one that cannot be read at all loses them.
    for (const addr of kept) {
      const key = topologyStateKey(ctx.connectionId, addr);
      if (!inRotation.has(addr) && this.reshardSnapshot.has(key)) this.reshardMissedReads.add(key);
    }
    this.closePendingNodeEvents(ctx.connectionId, active);
    for (const nodeAddr of [...(this.adoptedNodeReshardEventIds.get(ctx.connectionId)?.keys() ?? [])]) {
      if (active.has(topologyStateKey(ctx.connectionId, nodeAddr))) continue;
      const adopted = this.takeAdoptedNodeReshardEvent(ctx.connectionId, nodeAddr);
      if (adopted) this.closeLater(adopted);
    }
    for (const addr of kept) {
      if (inRotation.has(addr)) continue;
      this.clearNodeSignals(ctx.connectionId, topologyStateKey(ctx.connectionId, addr));
      this.fanoutReadOk.delete(topologyStateKey(ctx.connectionId, addr));
    }
    try {
      await this.persistPendingDivergenceWindows(ctx);
      await this.sweepRetiredDivergenceNodes(ctx, kept);
      await this.settleRetiredDivergence(ctx.connectionId);
    } catch (err) {
      // The reads below never run. Say so rather than keep the previous
      // cycle's counts until they go stale, and let the claims go so another
      // connection of the topology can take the primaries over instead of
      // reporting them covered here.
      this.topologyTargetClaims.release(ctx.connectionId);
      if (readable.length > 0) {
        this.recordFanoutCoverage(ctx, topology, {
          checked: 0,
          unreachable: backedOff - backedOffAuth + down,
          authFailed: backedOffAuth,
          skipped: 0,
          notDialed: readable.length,
          reason: 'fanout_failed',
        });
      }
      throw err;
    }
    if (readable.length === 0) {
      this.fanoutSweepPolls.delete(ctx.connectionId);
      if (backedOff === 0 && (this.topologyFanoutUnreachable.get(ctx.connectionId) ?? 0) > 0) {
        this.logger.log(
          `Node fan-out for ${ctx.connectionName}: no reachable primaries left to check.`,
        );
        this.topologyFanoutUnreachable.delete(ctx.connectionId);
      }
      return;
    }

    const alone = this.primariesWithoutSyncedReplica();
    const { due: targets, everyPoll, sweepPolls } = this.fanoutRotation.pick(
      ctx.connectionId,
      readable,
      (t) => t.addr,
      TOPOLOGY_TARGET_LIMIT,
      (t) =>
        takeovers.has(t.addr) ||
        this.needsEveryPoll(ctx.connectionId, t.addr) ||
        alone.has(t.nodeId ?? '') ||
        alone.has(this.primaryReplicaPaths.get(`node:${t.addr}`) ?? ''),
    );
    // Primaries waiting their turn count as their last read left them: checked,
    // failed, or not read yet. A takeover is counted by its holder until a read
    // here succeeds.
    this.fanoutSweepPolls.set(ctx.connectionId, sweepPolls);
    const picked = new Set(everyPoll.map((t) => topologyStateKey(ctx.connectionId, t.addr)));
    this.fanoutEveryPoll.set(ctx.connectionId, {
      picked,
      steady: new Set([...picked].filter((key) => pickedBefore.has(key))),
    });
    const due = new Set(targets);
    const waiting = { checked: 0, failed: 0, authFailed: 0, skipped: 0 };
    for (const target of readable) {
      if (due.has(target) || takeovers.has(target.addr)) continue;
      const key = topologyStateKey(ctx.connectionId, target.addr);
      const backoff = this.topologyBackoff.get(key);
      if (backoff) {
        waiting.failed++;
        if (backoff.auth) waiting.authFailed++;
      } else if (this.fanoutReadOk.has(key)) waiting.checked++;
      else waiting.skipped++;
    }

    const timestamp = Date.now();
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        const client = await withTimeout(
          target.nodeId
            ? this.clusterDiscovery!.getNodeConnection(target.nodeId, ctx.connectionId)
            : this.clusterDiscovery!.getAddressConnection(target.host, target.port, ctx.connectionId),
          AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
          `Connecting to ${target.addr} timed out`,
        );
        const stateKey = topologyStateKey(ctx.connectionId, target.addr);
        const socket: FanoutSocket = { stalled: false };
        try {
          const raw = await this.fanoutRead(
            socket,
            stateKey,
            AnomalyService.FANOUT_COMMAND_TIMEOUT_MS,
            `INFO to ${target.addr} timed out`,
            () => Promise.all(AnomalyService.FANOUT_INFO_SECTIONS.map((section) => client.info(section))),
          );
          const info = this.convertInfoToRecord(InfoParser.parse(raw.join('\r\n')));
          const cobRead = this.readFanoutCob(client, socket, stateKey, target.addr, info);
          const [self, writeP99, cob] = await Promise.all([
            target.nodeId
              ? (this.sampledNodeSelf(ctx.connectionId, stateKey, target.nodeId, timestamp) ??
                this.cachedNodeSelf(ctx.connectionId, stateKey, target.nodeId, timestamp) ??
                this.readNodeSelf(client, socket, target.addr, stateKey))
              : Promise.resolve(null),
            target.nodeId ? this.readNodeWriteP99(client, socket, stateKey, target.addr, timestamp) : null,
            cobRead,
          ]);
          if (writeP99) this.reshardWriteP99.set(stateKey, writeP99);
          return { info, self, cob };
        } finally {
          if (socket.stalled) client.disconnect();
        }
      }),
    );

    const refused = results.map(
      (result) => result.status === 'rejected' && AnomalyService.isFanoutAuthError(result.reason),
    );
    const counted = (i: number) => !takeovers.has(targets[i].addr);
    const failed = results.filter((result, i) => result.status === 'rejected' && counted(i)).length;
    const authFailed = backedOffAuth + waiting.authFailed + refused.filter((r, i) => r && counted(i)).length;
    const unreachable = backedOff + waiting.failed + failed;
    // A takeover whose reservation was lost while the read was in flight stays
    // with the connection that now holds the primary: it is neither counted
    // nor checked here.
    const lost = new Set<string>();
    for (const [i, result] of results.entries()) {
      const addr = targets[i].addr;
      if (result.status !== 'fulfilled' || !takeovers.has(addr)) continue;
      if (!this.topologyTargetClaims.confirm(ctx.connectionId, addr, now)) lost.add(addr);
    }
    const checked =
      waiting.checked +
      results.filter((result, i) => result.status === 'fulfilled' && !lost.has(targets[i].addr)).length;
    // Recorded as soon as the reads settle: detection below can throw.
    coverage(checked, unreachable - authFailed + down, authFailed, waiting.skipped, sweepPolls);
    for (const [i, result] of results.entries()) {
      const key = topologyStateKey(ctx.connectionId, targets[i].addr);
      if (result.status === 'rejected') {
        this.fanoutReadOk.delete(key);
        this.clearNodeSignals(ctx.connectionId, key);
        this.topologyTargetClaims.releaseTarget(ctx.connectionId, targets[i].addr);
        if (targets[i].nodeId) this.reshardMissedReads.add(topologyStateKey(ctx.connectionId, targets[i].addr));
        const failures = (this.topologyBackoff.get(key)?.failures ?? 0) + 1;
        const polls = Math.min(2 ** (failures - 1), AnomalyService.TOPOLOGY_BACKOFF_MAX_POLLS);
        this.topologyBackoff.set(key, { failures, until: now + polls * this.getIntervalMs(), auth: refused[i] });
        continue;
      }
      this.topologyBackoff.delete(key);
      if (lost.has(targets[i].addr)) {
        this.fanoutReadOk.delete(key);
        this.clearNodeSignals(ctx.connectionId, key);
        continue;
      }
      this.fanoutReadOk.add(key);
      const target = targets[i];
      const nodeCtx: ConnectionContext = {
        ...ctx,
        connectionName: `${ctx.connectionName} (${target.addr})`,
        host: target.host,
        port: target.port,
      };
      const { info, self, cob } = result.value;
      if (this.isRegisteredPrimary(info, now, staleMs)) {
        this.adoptNodeOpenEvents(ctx.connectionId, key, target.addr);
        this.retireFanoutNode(ctx, key);
        continue;
      }
      if (target.nodeId) this.recordNodeReshardSnapshot(ctx, key, self, info, timestamp);
      this.adoptNodeOpenEvents(ctx.connectionId, key, target.addr);
      await this.detectForkMemoryRisk(info, nodeCtx, timestamp, target.addr, target.nodeId);
      this.noteFailedSnapshot(key, target.addr, info, timestamp);
      this.noteFragmentation(key, target.addr, info, timestamp);
      await this.detectCobPressure(info, nodeCtx, timestamp, target.addr, cob);
      // A cluster primary whose own CLUSTER NODES line could not be read is
      // skipped: without it the shard is unknown.
      if (!target.nodeId || self) {
        await this.detectPrimaryWithoutReplicas(info, nodeCtx, timestamp, self, target.addr);
      }
      const sample = this.replicationStream.observe(key, info, timestamp);
      if (sample) {
        await this.detectRecoveryAmplification(sample, info, nodeCtx, target.addr);
        await this.detectReplicationDivergence(sample, nodeCtx, target.addr, () =>
          this.readTargetReplicationInfo(ctx.connectionId, target),
        );
      }
      if (info.role === 'master') await this.detectRetryAmplification(info, nodeCtx, timestamp, target.addr);
      else this.clearRetrySignals(ctx.connectionId, target.addr);
    }

    const previous = this.topologyFanoutUnreachable.get(ctx.connectionId) ?? 0;
    if (unreachable !== previous) {
      if (unreachable > 0) {
        this.logger.warn(
          `Node fan-out for ${ctx.connectionName}: ${unreachable}/${claimed.length} primaries unreachable${authFailed > 0 ? ` (${authFailed} refused the credentials)` : ''} — replication divergence, retry amplification, backlog coverage, resync escalation, fork memory, output-buffer and reshard checks are not run on them.`,
        );
      } else {
        this.logger.log(
          `Node fan-out for ${ctx.connectionName}: all primaries reachable again.`,
        );
      }
      this.topologyFanoutUnreachable.set(ctx.connectionId, unreachable);
    }
  }

  private primariesWithoutSyncedReplica(): Set<string> {
    const alone = new Set<string>();
    for (const [key, state] of this.primaryReplicaState) {
      if (state.zeroSince === null && state.alerted === 'none') continue;
      alone.add(key);
      if (state.primaryId) alone.add(state.primaryId);
    }
    return alone;
  }

  private needsEveryPoll(connectionId: string, addr: string): boolean {
    const key = topologyStateKey(connectionId, addr);
    const reshard = this.reshardSnapshot.get(key);
    const skew = reshard ? reshardSkewSignature(reshard) : '';
    const retry = this.retryAmplificationState.get(key);
    const backlog = this.backlogCoverage.get(key);
    const cob = this.cobState.get(key);
    return (
      this.topologyBackoff.has(key) ||
      this.nodeDetectorEventIds(key).length > 0 ||
      !!this.pendingNodeOpenEvents.get(connectionId)?.has(addr) ||
      !!this.adoptedNodeReshardEventIds.get(connectionId)?.has(addr) ||
      this.restoredCobLevel.has(key) ||
      (!!reshard && reshard.migratingSlots + reshard.importingSlots > 0) ||
      !!this.reshardSkewFirstSeen.get(connectionId)?.has(skew) ||
      !!this.reshardSkewEventIds.get(connectionId)?.has(skew) ||
      [...(this.divergenceState.get(key)?.replicas.values() ?? [])].some(
        (replica) => replica.level !== 'none' || !!replica.eventId || !!replica.disagreeEventId,
      ) ||
      this.divergenceOrphans.has(key) ||
      (!!retry && (retry.episodeLevel !== 'none' || retry.ackedLevel !== 'none' || !!retry.pending)) ||
      (!!backlog && (backlog.level !== 'none' || backlog.belowWarning > 0 || backlog.belowCritical > 0)) ||
      (this.resyncEscalation.get(key)?.pending.size ?? 0) > 0 ||
      (this.forkMemoryState.get(key)?.ackedLevel ?? 'none') !== 'none' ||
      (!!cob &&
        (!!cob.aggregateAlert ||
          !!cob.inheritedAggregateAlert ||
          [...cob.replicas.values()].some(
            (replica) => replica.ackedLevel !== 'none' || replica.softBreachSince !== null,
          )))
    );
  }

  private async readTargetReplicationInfo(
    connectionId: string,
    target: TopologyTarget,
  ): Promise<Record<string, string>> {
    const client = await (target.nodeId
      ? this.clusterDiscovery!.getNodeConnection(target.nodeId, connectionId)
      : this.clusterDiscovery!.getAddressConnection(target.host, target.port, connectionId));
    return this.convertInfoToRecord(InfoParser.parse(await client.info('replication')));
  }

  private isRegisteredPrimary(info: Record<string, string>, now: number, staleMs: number): boolean {
    if (info.role !== 'master' || !info.master_replid) return false;
    const connected = new Set(this.connectionRegistry.list().filter((c) => c.isConnected).map((c) => c.id));
    return [...this.registeredPrimaryReplids].some(
      ([connectionId, seen]) =>
        connected.has(connectionId) && seen.replid === info.master_replid && now - seen.seenAt <= staleMs,
    );
  }

  private retireFanoutNode(ctx: ConnectionContext, key: string): void {
    this.retireDivergenceScope(key, ctx);
    this.forgetRetryAmplification(key);
    this.retireNodeDetectors(key);
    this.reshardSnapshot.delete(key);
    this.reshardMissedReads.delete(key);
    this.reshardNodeSelves.delete(key);
    this.reshardWriteP99.delete(key);
    this.clearNodeSignals(ctx.connectionId, key);
  }

  private fanoutRead<T>(
    socket: FanoutSocket,
    key: string,
    timeoutMs: number,
    message: string,
    send: () => Promise<T>,
  ): Promise<T> {
    return withTimeout(this.fanoutCommand(key, send), timeoutMs, message).catch((err: unknown) => {
      if (err instanceof Error && err.message === message) socket.stalled = true;
      throw err;
    });
  }

  private fanoutCommand<T>(key: string, send: () => Promise<T>): Promise<T> {
    if (this.fanoutInFlight.has(key)) {
      return Promise.reject(new Error(`Previous command to ${key} has not answered`));
    }
    this.fanoutInFlight.add(key);
    const sent = send();
    sent.then(
      () => this.fanoutInFlight.delete(key),
      () => this.fanoutInFlight.delete(key),
    );
    return sent;
  }

  private retireDivergenceScope(key: string, ctx: ConnectionContext): void {
    const state = this.divergenceState.get(key);
    const ids = [
      ...[...(state?.replicas.values() ?? [])].flatMap(replicaEventIds),
      ...[...(this.divergenceOrphans.get(key)?.values() ?? [])].flatMap((o) => [...o.eventIds]),
    ];
    for (const replica of state?.replicas.keys() ?? []) {
      this.webhookEventsProService?.endReplicationStall(ctx.connectionId, replica);
    }
    if (state) {
      const closed = drainClosedWindows(state);
      if (closed.length > 0) {
        const pending = this.divergencePendingWindows.get(ctx.connectionId) ?? [];
        this.queuePendingDivergenceWindows(ctx, [...pending, ...closed]);
      }
      const lastEnd = Math.max(
        ...[...state.replicas.values()].flatMap((r) => r.windows.map((w) => w.end)),
        ...closed.map((w) => w.end),
      );
      if (lastEnd > (this.divergenceRetiredWindowEnd.get(ctx.connectionId) ?? -Infinity)) {
        this.divergenceRetiredWindowEnd.set(ctx.connectionId, lastEnd);
      }
    }
    this.divergenceState.delete(key);
    this.divergenceOrphans.delete(key);
    this.divergenceOrphansSwept.delete(key);
    this.replicationStream.forget(key);
    if (ids.length === 0) return;
    const retired = this.divergenceRetired.get(ctx.connectionId) ?? new Set<string>();
    for (const id of ids) retired.add(id);
    this.divergenceRetired.set(ctx.connectionId, retired);
  }

  private async sweepRetiredDivergenceNodes(
    ctx: ConnectionContext,
    active: Set<string>,
  ): Promise<void> {
    if (this.divergenceRetiredSwept.has(ctx.connectionId)) return;
    try {
      const open = await this.readOpenDivergenceEvents(ctx.connectionId);
      const tracked = new Set(
        this.divergenceKeysOf(ctx.connectionId).flatMap((key) => [
          ...[...(this.divergenceState.get(key)?.replicas.values() ?? [])].flatMap(replicaEventIds),
          ...[...(this.divergenceOrphans.get(key)?.values() ?? [])].flatMap((o) => [...o.eventIds]),
        ]),
      );
      const untracked = open.filter(
        (e) => e.nodeAddr && !tracked.has(e.id) && !this.persistenceOutbox.has(e.id),
      );
      const stale = untracked.filter((e) => !active.has(e.nodeAddr!));
      if (stale.length > 0) {
        const retired = this.divergenceRetired.get(ctx.connectionId) ?? new Set<string>();
        for (const event of stale) retired.add(event.id);
        this.divergenceRetired.set(ctx.connectionId, retired);
      }
      for (const event of untracked) {
        if (!active.has(event.nodeAddr!)) continue;
        const key = topologyStateKey(ctx.connectionId, event.nodeAddr!);
        if (this.divergenceOrphansSwept.has(key)) continue;
        if (event.dedupeKey === REPLICA_VIEWS_DEDUPE_KEY) {
          await this.closeRestoredDisagreements(key, [event]);
          continue;
        }
        const orphans = this.divergenceOrphans.get(key) ?? new Map<string, OrphanedDivergence>();
        const replica = event.replicaAddr ?? 'unknown';
        const orphan = orphans.get(replica) ?? {
          eventIds: new Set<string>(),
          sinceWindow: 0,
          claimed: false,
        };
        orphan.eventIds.add(event.id);
        orphan.node ??= event.node;
        orphans.set(replica, orphan);
        this.divergenceOrphans.set(key, orphans);
      }
      this.divergenceRetiredSwept.add(ctx.connectionId);
    } catch (err) {
      this.logger.warn(
        `Failed to read replication divergence events of retired primaries for ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async settleRetiredDivergence(connectionId: string): Promise<void> {
    const retired = this.divergenceRetired.get(connectionId);
    if (!retired) return;
    this.divergenceRetired.delete(connectionId);
    for (const id of retired) {
      await this.resolveAnomalyOutcome(id, () => {
        this.retireDivergenceEvent(connectionId, id);
      });
    }
  }

  private retireDivergenceEvent(connectionId: string, id: string): void {
    if (!this.connectionRegistry.getConfig(connectionId)) {
      this.retryRemovedConnectionSweep(connectionId);
      return;
    }
    const retired = this.divergenceRetired.get(connectionId) ?? new Set<string>();
    retired.add(id);
    this.divergenceRetired.set(connectionId, retired);
  }

  private async readOpenEvents(
    connectionId: string,
    metricType: MetricType,
  ): Promise<StoredAnomalyEvent[]> {
    const events: StoredAnomalyEvent[] = [];
    for (let offset = 0; ; offset += OPEN_EVENT_PAGE_SIZE) {
      const open = await this.storage.getAnomalyEvents({
        connectionId,
        metricType,
        resolved: false,
        limit: OPEN_EVENT_PAGE_SIZE,
        offset,
      });
      events.push(...open);
      if (open.length < OPEN_EVENT_PAGE_SIZE) return events;
    }
  }

  private async collectOrphanedDivergenceEvents(
    state: DivergenceConnectionState,
    ctx: ConnectionContext,
    key: string,
    nodeAddr: string | undefined,
  ): Promise<void> {
    try {
      const seen = new Set([...state.replicas.values()].flatMap(replicaEventIds));
      const orphans = this.divergenceOrphans.get(key) ?? new Map<string, OrphanedDivergence>();
      const open = await this.readOpenDivergenceEvents(ctx.connectionId);
      const disagreements: StoredAnomalyEvent[] = [];
      for (const event of open) {
        if (event.nodeAddr !== nodeAddr) continue;
        if (seen.has(event.id) || this.persistenceOutbox.has(event.id)) continue;
        seen.add(event.id);
        if (event.dedupeKey === REPLICA_VIEWS_DEDUPE_KEY) {
          disagreements.push(event);
          continue;
        }
        const replica = event.replicaAddr ?? 'unknown';
        const orphan = orphans.get(replica) ?? {
          eventIds: new Set<string>(),
          sinceWindow: state.closedWindowCount,
          claimed: false,
        };
        orphan.eventIds.add(event.id);
        orphan.node ??= event.node;
        orphans.set(replica, orphan);
      }
      if (orphans.size > 0) this.divergenceOrphans.set(key, orphans);
      this.divergenceOrphansSwept.add(key);
      await this.closeRestoredDisagreements(key, disagreements);
    } catch (err) {
      this.logger.warn(
        `Failed to read orphaned replication divergence events for ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async settleOrphanedDivergenceEvents(
    state: DivergenceConnectionState,
    ctx: ConnectionContext,
    key: string,
  ): Promise<void> {
    const orphans = this.divergenceOrphans.get(key);
    if (!orphans) return;
    for (const [replica, orphan] of orphans) {
      const assessment = assessOrphanedReplica(state, replica, orphan.sinceWindow);
      if (assessment === 'pending') continue;
      try {
        for (const id of orphan.eventIds) {
          const resolvedAt = Date.now();
          orphan.claimed = (await this.storage.resolveOpenAnomaly(id, resolvedAt)) || orphan.claimed;
          orphan.eventIds.delete(id);
          const cached = this.recentAnomalies.find((a) => a.id === id);
          if (cached) {
            cached.resolved = true;
            this.incidentsDirty = true;
            cached.resolvedAt ??= resolvedAt;
          }
        }
      } catch (err) {
        this.logger.warn(
          `Failed to resolve orphaned replication divergence events for ${ctx.connectionName}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        continue;
      }
      orphans.delete(replica);
      if (orphan.claimed && assessment === 'caught_up' && !orphan.notified) {
        this.dispatchOrphanRecovered(replica, ctx, orphan.node);
      }
    }
    if (orphans.size === 0) this.divergenceOrphans.delete(key);
  }

  private async closeRestoredDisagreements(key: string, events: StoredAnomalyEvent[]): Promise<void> {
    for (const event of events) {
      await this.resolveAnomalyOutcome(event.id, () => {
        this.retireDivergenceEvent(connectionOfStateKey(key), event.id);
      });
    }
  }

  private dispatchOrphanRecovered(replica: string, ctx: ConnectionContext, node?: ClusterNodeRef): void {
    this.dispatchReplicationRecovered(
      ctx,
      {
        replica,
        reason: 'resolved_after_restart',
        gapBytes: null,
        message: `Divergence on replica ${replica} was left open by a restart and has been resolved.`,
        timestamp: Date.now(),
      },
      node,
    );
  }

  private async pruneDivergenceWindows(ctx: ConnectionContext, now: number): Promise<void> {
    const lastPrune = this.lastDivergencePrune.get(ctx.connectionId);
    if (lastPrune === undefined) {
      this.lastDivergencePrune.set(ctx.connectionId, now);
      return;
    }
    if (now - lastPrune <= DIVERGENCE_WINDOW_PRUNE_INTERVAL_MS) return;
    this.lastDivergencePrune.set(ctx.connectionId, now);
    const retentionMs = this.retentionPolicy
      ? this.retentionPolicy.getSampleRetentionMs()
      : DIVERGENCE_WINDOW_RETENTION_MS;
    if (retentionMs === null) return;
    try {
      await this.storage.pruneOldReplicationDivergenceWindows(now - retentionMs, ctx.connectionId);
    } catch (err) {
      this.logger.warn(
        `Failed to prune replication divergence windows for ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private readOpenDivergenceEvents(connectionId: string): Promise<StoredAnomalyEvent[]> {
    const cached = this.openDivergenceReads.get(connectionId);
    if (cached) return cached;
    const read = this.readOpenEvents(connectionId, MetricType.REPLICATION_DIVERGENCE).catch((err) => {
      this.openDivergenceReads.delete(connectionId);
      throw err;
    });
    this.openDivergenceReads.set(connectionId, read);
    return read;
  }

  private queuePendingDivergenceWindows(
    ctx: ConnectionContext,
    windows: ClosedDivergenceWindow[],
  ): void {
    const dropped = windows.length - DIVERGENCE_PERSIST_BACKLOG;
    if (dropped > 0) {
      this.logger.warn(
        `Dropped ${dropped} unsaved replication divergence windows of retired primaries for ${ctx.connectionName}.`,
      );
    }
    this.divergencePendingWindows.set(ctx.connectionId, windows.slice(-DIVERGENCE_PERSIST_BACKLOG));
  }

  private async persistPendingDivergenceWindows(ctx: ConnectionContext): Promise<void> {
    const pending = this.divergencePendingWindows.get(ctx.connectionId);
    if (!pending) return;
    this.divergencePendingWindows.delete(ctx.connectionId);
    try {
      await this.storage.saveReplicationDivergenceWindows(
        pending.map((w) => ({
          replicaAddr: w.addr,
          windowStart: w.start,
          windowEnd: w.end,
          gapBytes: w.gapBytes,
          bytesPerSec: w.bytesPerSec,
          secondsBehind: w.secondsBehind,
          replicaGapBytes: w.replicaGapBytes ?? null,
          replicaView: w.replicaView ?? null,
        })),
        ctx.connectionId,
      );
    } catch (err) {
      const later = this.divergencePendingWindows.get(ctx.connectionId) ?? [];
      this.queuePendingDivergenceWindows(ctx, [...pending, ...later]);
      this.logger.warn(
        `Failed to persist replication divergence windows of retired primaries for ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async persistDivergenceWindows(
    state: DivergenceConnectionState,
    ctx: ConnectionContext,
  ): Promise<void> {
    const closed = drainClosedWindows(state);
    if (closed.length === 0) return;
    try {
      await this.storage.saveReplicationDivergenceWindows(
        closed.map((w) => ({
          replicaAddr: w.addr,
          windowStart: w.start,
          windowEnd: w.end,
          gapBytes: w.gapBytes,
          bytesPerSec: w.bytesPerSec,
          secondsBehind: w.secondsBehind,
          replicaGapBytes: w.replicaGapBytes ?? null,
          replicaView: w.replicaView ?? null,
        })),
        ctx.connectionId,
      );
    } catch (err) {
      requeueClosedWindows(state, closed);
      this.logger.warn(
        `Failed to persist replication divergence windows for ${ctx.connectionName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async sweepRemovedConnections(): Promise<void> {
    for (const [connectionId, metricTypes] of [...this.removedConnectionSweeps]) {
      try {
        const open: StoredAnomalyEvent[] = [];
        for (const metricType of metricTypes) {
          const rows = await this.readOpenEvents(connectionId, metricType);
          open.push(...(NODE_ADOPTED_METRICS.includes(metricType) ? rows.filter((e) => e.nodeAddr) : rows));
        }
        if (!this.removedConnectionSweeps.delete(connectionId)) continue;
        for (const event of open) {
          const outcome = await this.resolveAnomalyOutcome(event.id, () => {
            this.retryRemovedConnectionSweep(connectionId);
          });
          if (outcome === 'resolved') this.fleetSpikes.endOutageLedBy(event.id);
        }
      } catch (err) {
        this.logger.warn(
          `Failed to read open events of removed connection ${connectionId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  private retryRemovedConnectionSweep(connectionId: string): void {
    if (this.connectionRegistry.getConfig(connectionId)) return;
    this.removedConnectionSweeps.set(connectionId, [
      MetricType.REPLICATION_DIVERGENCE,
      ...ADOPTED_METRICS,
      ...NODE_ADOPTED_METRICS,
    ]);
  }

  private async closeRemovedEvents(connectionId: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      const outcome = await this.resolveAnomalyOutcome(id, () => {
        this.retryRemovedConnectionSweep(connectionId);
      });
      if (outcome === 'resolved') this.fleetSpikes.endOutageLedBy(id);
    }
    await this.sweepRemovedConnections();
  }

  private retryDroppedDivergenceClose(key: string, replica: string, id: string): void {
    const state = this.divergenceState.get(key);
    if (!state) {
      this.retireDivergenceEvent(connectionOfStateKey(key), id);
      return;
    }
    const orphans = this.divergenceOrphans.get(key) ?? new Map<string, OrphanedDivergence>();
    const orphan = orphans.get(replica) ?? {
      eventIds: new Set<string>(),
      sinceWindow: state.closedWindowCount,
      claimed: false,
      notified: true,
    };
    orphan.eventIds.add(id);
    orphans.set(replica, orphan);
    this.divergenceOrphans.set(key, orphans);
  }

  private closeConnectionEventsOnRemoval(
    connectionId: string,
    endedScope?: string,
    handedOn: string[] = [],
  ): void {
    const slotKeys = [...new Set([connectionId, endedScope ?? connectionId])];
    const backlogEventId = this.backlogCoverageEventIds.get(connectionId);
    const divergenceKeys = this.divergenceKeysOf(connectionId);
    const ids = [
      ...(this.clientSaturationEventIds.get(connectionId) ?? []),
      ...(this.raftFlappingEventIds.get(connectionId) ?? []),
      ...(backlogEventId ? [backlogEventId] : []),
      ...(this.staleBacklogEventIds.get(connectionId) ?? []),
      ...(this.reshardSkewEventIds.get(connectionId)?.values() ?? []),
      ...(this.hotShardEventIds.get(connectionId)?.values() ?? []),
      ...this.allTopologyEventStores.flatMap((store) => [...(store.eventIds.get(connectionId)?.values() ?? [])]),
      ...slotKeys.flatMap((key) => [...(this.replicaSlotEventIds.get(key)?.values() ?? [])]),
      ...slotKeys.flatMap((key) => [...(this.failureDomainEventIds.get(key)?.values() ?? [])]),
      ...(this.slotMigrationEventIds.get(connectionId)?.values() ?? []),
      ...(this.stuckSlotMigrationEventIds.get(connectionId)?.values() ?? []),
      ...slotKeys.flatMap((key) => this.legacyReplicaSlotEvents.get(key) ?? []).map((e) => e.id),
      ...handedOn,
      this.adoptedReshardEventIds.get(connectionId),
      ...(this.adoptedNodeReshardEventIds.get(connectionId)?.values() ?? []),
      ...(this.resyncEscalationEvents.get(connectionId) ?? []).map((e) => e.id),
      ...this.nodeDetectorKeysOf(connectionId).flatMap((key) => this.nodeDetectorEventIds(key)),
      ...this.pendingNodeEventIds(connectionId),
      ...divergenceKeys.flatMap((key) => [
        ...[...(this.divergenceState.get(key)?.replicas.values() ?? [])].flatMap(replicaEventIds),
        ...[...(this.divergenceOrphans.get(key)?.values() ?? [])].flatMap((o) => [...o.eventIds]),
      ]),
      ...(this.divergenceRetired.get(connectionId) ?? []),
    ].filter((id): id is string => Boolean(id));
    const divergenceSwept =
      this.divergenceOrphansSwept.has(connectionId) &&
      divergenceKeys.every((key) => this.divergenceOrphansSwept.has(key)) &&
      (divergenceKeys.length === 1 || this.divergenceRetiredSwept.has(connectionId));
    this.removedConnectionSweeps.set(connectionId, [
      ...(divergenceSwept ? [] : [MetricType.REPLICATION_DIVERGENCE]),
      ...(this.openEventsAdopted.has(connectionId)
        ? [MetricType.RAFT_HEALTH, MetricType.SLOT_MIGRATION_STUCK]
        : [...ADOPTED_METRICS, ...NODE_ADOPTED_METRICS]),
    ]);
    this.closeRemovedEvents(connectionId, ids).catch((err) => {
      this.logger.error('Failed to resolve events of a removed connection', err);
    });
  }

  private async emitReplicationDivergence(
    state: DivergenceConnectionState,
    finding: DivergenceFinding,
    ctx: ConnectionContext,
    timestamp: number,
    key: string,
    nodeAddr: string | undefined,
    replicaView: ReplicaView | null,
  ): Promise<void> {
    const relatedMetrics = [
      ...new Set(
        this.recentAnomalies
          .filter(
            (a) =>
              a.connectionId === ctx.connectionId &&
              a.nodeAddr === nodeAddr &&
              a.timestamp >= finding.spanStart &&
              a.anomalyType === AnomalyType.SPIKE &&
              DIVERGENCE_COMPOUND_SIGNALS.has(a.metricType),
          )
          .map((a) => a.metricType),
      ),
    ];
    const isCritical = finding.level === 'critical';
    const message = describeDivergence(finding) + (replicaView ? describeReplicaView(replicaView, finding.reason === 'not_acking') : '');
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.REPLICATION_DIVERGENCE,
      anomalyType: AnomalyType.SPIKE,
      severity: isCritical ? AnomalySeverity.CRITICAL : AnomalySeverity.WARNING,
      value: finding.gapBytes,
      baseline: DIVERGENCE_FLOOR_BYTES,
      zScore: 0,
      stdDev: 0,
      threshold: DIVERGENCE_FLOOR_BYTES,
      message,
      resolved: false,
      connectionId: ctx.connectionId,
      relatedMetrics,
      replicaAddr: finding.addr,
      ...(nodeAddr ? { nodeAddr } : {}),
    };
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${message}`);
    const previousEventId = state.replicas.get(finding.addr)?.eventId ?? null;
    this.anomalySaveHooks.set(event, () => {
      if (event.resolved) return;
      markDivergenceAnnounced(state, finding.addr);
      this.webhookEventsProService
        ?.dispatchReplicationDivergence({
          replica: finding.addr,
          level: finding.level,
          reason: finding.reason,
          gapBytes: finding.gapBytes,
          secondsBehind: finding.secondsBehind,
          bytesPerSec: finding.bytesPerSec,
          slopeBytesPerWindow: finding.slopeBytesPerWindow,
          windowCount: finding.windowCount,
          correlatedSignals: relatedMetrics,
          replicaView,
          message,
          timestamp,
          instance: { host: ctx.host, port: ctx.port },
          connectionId: ctx.connectionId,
          ...this.webhookNodeOf(event),
        })
        .catch((err) => {
          this.logger.error('Failed to dispatch replication.divergence webhook', err);
        });
    });
    await this.addLatchedAnomaly(event, ctx, `${ctx.connectionId}:${finding.addr}`, () => {
      acknowledgeRecovery(state, finding.addr);
    });
    acknowledgeDivergence(state, finding, event.id);

    if (previousEventId) {
      await this.resolveAnomalyOutcome(previousEventId, () => {
        this.retryDroppedDivergenceClose(key, finding.addr, previousEventId);
      });
    }
  }

  private async emitViewDisagreement(
    state: DivergenceConnectionState,
    outcome: ViewDisagreement,
    ctx: ConnectionContext,
    timestamp: number,
    nodeAddr: string | undefined,
  ): Promise<void> {
    const message = describeViewDisagreement(outcome);
    const event: AnomalyEvent = {
      id: randomUUID(),
      timestamp,
      metricType: MetricType.REPLICATION_DIVERGENCE,
      anomalyType: AnomalyType.SPIKE,
      severity: AnomalySeverity.WARNING,
      value: Math.abs(outcome.primaryGapBytes - outcome.replicaGapBytes),
      baseline: DIVERGENCE_FLOOR_BYTES,
      zScore: 0,
      stdDev: 0,
      threshold: DIVERGENCE_FLOOR_BYTES,
      message,
      resolved: false,
      connectionId: ctx.connectionId,
      replicaAddr: outcome.addr,
      dedupeKey: REPLICA_VIEWS_DEDUPE_KEY,
      ...(nodeAddr ? { nodeAddr } : {}),
    };
    this.anomalySaveHooks.set(event, () => undefined);
    this.logger.warn(`Anomaly detected for ${ctx.connectionName}: ${message}`);
    await this.addLatchedAnomaly(event, ctx, `${ctx.connectionId}:${outcome.addr}:views`, () => {
      acknowledgeViewAgreement(state, outcome.addr, event.id);
    });
    acknowledgeViewDisagreement(state, outcome.addr, event.id);
  }

  private async resolveViewDisagreement(
    state: DivergenceConnectionState,
    outcome: ViewAgreement,
    key: string,
  ): Promise<void> {
    await this.resolveAnomalyOutcome(outcome.eventId, () => {
      this.retireDivergenceEvent(connectionOfStateKey(key), outcome.eventId);
    });
    acknowledgeViewAgreement(state, outcome.addr, outcome.eventId);
  }

  private async resolveReplicationDivergence(
    state: DivergenceConnectionState,
    recovery: DivergenceRecovery,
    ctx: ConnectionContext,
    timestamp: number,
    key: string,
  ): Promise<void> {
    const { eventId } = recovery;
    const announced = state.replicas.get(recovery.addr)?.announced ?? false;
    const raisedNode = eventId ? (this.eventInMemory(eventId) ?? this.findIncidentEvent(eventId))?.node : undefined;
    if (eventId) {
      await this.resolveAnomalyOutcome(eventId, () => {
        this.retryDroppedDivergenceClose(key, recovery.addr, eventId);
      });
    }
    acknowledgeRecovery(state, recovery.addr);

    if (recovery.kind !== 'cleared' && announced) {
      this.dispatchReplicationRecovered(
        ctx,
        {
          replica: recovery.addr,
          reason: 'caught_up',
          gapBytes: recovery.gapBytes ?? 0,
          message: `Replica ${recovery.addr} is back under the alert thresholds.`,
          timestamp,
        },
        raisedNode,
      );
    }
    this.webhookEventsProService?.endReplicationStall(ctx.connectionId, recovery.addr);
  }

  private dispatchReplicationRecovered(
    ctx: ConnectionContext,
    data: Omit<ReplicationRecoveredData, 'instance' | 'connectionId' | 'node'>,
    raisedNode?: ClusterNodeRef,
  ): void {
    const node =
      raisedNode ??
      this.nodeInClusterView(
        { metricType: MetricType.REPLICATION_DIVERGENCE, replicaAddr: data.replica, timestamp: data.timestamp },
        ctx.connectionId,
      );
    this.logger.log(`Replication recovered for ${ctx.connectionName}: ${data.message}`);
    this.webhookEventsProService
      ?.dispatchReplicationRecovered({
        ...data,
        instance: { host: ctx.host, port: ctx.port },
        connectionId: ctx.connectionId,
        ...this.webhookNodeOf({ node, connectionId: ctx.connectionId }),
      })
      .catch((err) => {
        this.logger.error('Failed to dispatch replication.recovered webhook', err);
      });
  }

  getBufferStats(connectionId?: string): BufferStats[] {
    const stats: BufferStats[] = [];

    // Iterate over all connections and their buffers
    for (const [connId, connectionBuffers] of this.buffers.entries()) {
      // Filter by connectionId if provided
      if (connectionId && connId !== connectionId) continue;

      for (const [, buffer] of connectionBuffers.entries()) {
        const bufferStats = buffer.getStats();
        stats.push({
          ...bufferStats,
          connectionId: connId,
        });
      }
    }

    // Sort by connectionId then metricType
    return stats.sort((a, b) => {
      const connCmp = (a.connectionId || '').localeCompare(b.connectionId || '');
      if (connCmp !== 0) return connCmp;
      return a.metricType.localeCompare(b.metricType);
    });
  }

  getWarmupStatus(): {
    isReady: boolean;
    buffersReady: number;
    buffersTotal: number;
    warmupProgress: number;
  } {
    const stats = this.getBufferStats();
    const buffersTotal = stats.length;
    const buffersReady = stats.filter((s) => s.isReady).length;

    return {
      isReady: buffersReady === buffersTotal,
      buffersReady,
      buffersTotal,
      warmupProgress: buffersTotal > 0 ? Math.round((buffersReady / buffersTotal) * 100) : 100,
    };
  }

  async getSummary(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AnomalySummary> {
    const cacheThreshold = Date.now() - this.cacheTtlMs;

    // Use in-memory data if no start time or start time is within cache TTL
    if (!startTime || startTime >= cacheThreshold) {
      let events = [...this.recentAnomalies];
      let groups = [...this.recentGroups];

      if (connectionId) {
        events = events.filter(
          this.inConnectionOrAboutNode(connectionId, this.aboutNodeQueryOf(connectionId).aboutNode),
        );
        groups = groups.filter((g) => g.anomalies.some((a) => a.connectionId === connectionId));
      }

      if (startTime) {
        events = events.filter((e) => e.timestamp >= startTime);
        groups = groups.filter((g) => g.timestamp >= startTime);
      }

      if (endTime) {
        events = events.filter((e) => e.timestamp <= endTime);
        groups = groups.filter((g) => g.timestamp <= endTime);
      }

      const activeEvents = events.filter((a) => !a.resolved);
      const resolvedEvents = events.filter((a) => a.resolved);

      const bySeverity: Record<AnomalySeverity, number> = {
        [AnomalySeverity.INFO]: 0,
        [AnomalySeverity.WARNING]: 0,
        [AnomalySeverity.CRITICAL]: 0,
      };

      const byMetric: Partial<Record<MetricType, number>> = {};
      const byPattern: Partial<Record<AnomalyPattern, number>> = {};

      for (const event of events) {
        bySeverity[event.severity]++;
        byMetric[event.metricType] = (byMetric[event.metricType] || 0) + 1;
      }

      for (const group of groups) {
        byPattern[group.pattern] = (byPattern[group.pattern] || 0) + 1;
      }

      return {
        totalEvents: events.length,
        totalGroups: groups.length,
        bySeverity,
        byMetric: byMetric as Record<MetricType, number>,
        byPattern: byPattern as Record<AnomalyPattern, number>,
        activeEvents: activeEvents.length,
        resolvedEvents: resolvedEvents.length,
      };
    }

    // Query historical data from storage
    const storedEvents = await this.storage.getAnomalyEvents({
      startTime,
      endTime,
    });

    const storedGroups = await this.storage.getCorrelatedGroups({
      startTime,
      endTime,
    });

    const events = storedEvents.map((s) => this.storedToAnomalyEvent(s));
    const activeEvents = events.filter((a) => !a.resolved);
    const resolvedEvents = events.filter((a) => a.resolved);

    const bySeverity: Record<AnomalySeverity, number> = {
      [AnomalySeverity.INFO]: 0,
      [AnomalySeverity.WARNING]: 0,
      [AnomalySeverity.CRITICAL]: 0,
    };

    const byMetric: Partial<Record<MetricType, number>> = {};
    const byPattern: Partial<Record<AnomalyPattern, number>> = {};

    for (const event of events) {
      bySeverity[event.severity]++;
      byMetric[event.metricType] = (byMetric[event.metricType] || 0) + 1;
    }

    for (const group of storedGroups) {
      const pattern = group.pattern as AnomalyPattern;
      byPattern[pattern] = (byPattern[pattern] || 0) + 1;
    }

    return {
      totalEvents: events.length,
      totalGroups: storedGroups.length,
      bySeverity,
      byMetric: byMetric as Record<MetricType, number>,
      byPattern: byPattern as Record<AnomalyPattern, number>,
      activeEvents: activeEvents.length,
      resolvedEvents: resolvedEvents.length,
    };
  }

  async resolveAnomaly(anomalyId: string): Promise<boolean> {
    this.raftCloses.delete(anomalyId);
    const resolved = (await this.resolveAnomalyOutcome(anomalyId, undefined, false)) === 'resolved';
    if (resolved) {
      this.untrackTopologyEvent(anomalyId);
      this.fleetSpikes.endHoldLedBy(anomalyId);
      this.noteForkResolved(anomalyId);
    } else {
      this.noteDismissal(anomalyId);
    }
    return resolved;
  }

  private noteForkResolved(anomalyId: string): void {
    for (const state of this.forkMemoryState.values()) noteForkEventResolved(state, anomalyId);
    // After a restart an open event waits here until its node is read.
    for (const byNode of this.pendingNodeOpenEvents.values()) {
      for (const pending of byNode.values()) {
        pending.fork = pending.fork.filter((event) => event.id !== anomalyId);
      }
    }
  }

  private noteDismissal(anomalyId: string): void {
    for (const id of this.dismissals) {
      if (!this.persistenceOutbox.has(id)) this.dismissals.delete(id);
    }
    if (this.persistenceOutbox.has(anomalyId)) this.dismissals.add(anomalyId);
  }

  private endHoldOfClosed(anomalyId: string): void {
    if (this.dismissals.delete(anomalyId)) this.fleetSpikes.endHoldLedBy(anomalyId);
    else this.fleetSpikes.endOutageLedBy(anomalyId);
  }

  private untrackTopologyEvent(eventId: string): void {
    for (const store of this.allTopologyEventStores) {
      for (const [connectionId, eventIds] of store.eventIds) {
        for (const [signature, tracked] of [...eventIds]) {
          if (tracked !== eventId) continue;
          eventIds.delete(signature);
          store.active.get(connectionId)?.delete(signature);
          this.connectionClaims(store.closedByHand, connectionId, () => new Set<string>()).add(signature);
        }
      }
    }
  }

  /**
   * Resolve an anomaly, distinguishing three outcomes so auto-resolve callers can
   * decide whether to retry:
   *   - `resolved`: the event was dismissed (cache flip or durable storage write).
   *   - `retry`:    a transient storage error, or a cache-present event storage
   *                 momentarily couldn't confirm. The outbox keeps retrying it.
   *   - `gone`:     the event exists in neither the cache nor storage, so it can
   *                 never be resolved (e.g. a save the outbox gave up on, since
   *                 evicted from recentAnomalies), or the id is not one storage
   *                 can hold. Callers
   *                 must STOP retrying, or the id mapping is retried every poll
   *                 forever and grows unbounded.
   */
  private async resolveAnomalyOutcome(
    anomalyId: string,
    onDrop?: () => void,
    trustedId = true,
  ): Promise<'resolved' | 'retry' | 'gone'> {
    const anomaly =
      this.recentAnomalies.find((a) => a.id === anomalyId) ??
      this.persistenceOutbox.unsavedAnomaly(anomalyId);
    const evicted = anomaly ? undefined : this.findIncidentEvent(anomalyId);
    const resolvedAt = this.persistenceOutbox.resolvedAt(anomalyId) ?? Date.now();

    // Memory-only event (never durably stored): a storage-backed poll can't resurface a
    // row that doesn't exist, so flipping the cached copy fully dismisses it.
    if (anomaly && !anomaly.persisted) {
      anomaly.resolved = true;
      this.incidentsDirty = true;
      anomaly.resolvedAt ??= resolvedAt;
      this.persistenceOutbox.carryResolve(anomalyId, anomaly.resolvedAt, onDrop);
      return 'resolved';
    }

    // Durable event: storage is the source of truth for later (storage-backed)
    // polls, so persist first and only report success once the resolution is
    // durable. Reporting success on an in-memory-only flip would let a client
    // dismiss a banner that subsequent polls still return as unresolved.
    let persisted = false;
    try {
      persisted = await this.storage.resolveAnomaly(anomalyId, resolvedAt);
    } catch (err) {
      this.logger.error(`Failed to persist resolution for anomaly ${anomalyId}:`, err);
      const realEvent =
        trustedId ||
        anomaly !== undefined ||
        this.persistenceOutbox.resolvedAt(anomalyId) !== undefined;
      if (!realEvent || isPostgresDataException(err)) return 'gone';
      this.queueResolve(anomalyId, resolvedAt, onDrop);
      return 'retry';
    }

    if (!persisted) {
      // Storage has no such row. If the event is also absent from the cache it no
      // longer exists anywhere and can never be resolved — report `gone` so the
      // caller drops it. A cache-present event may just be a momentary storage
      // miss, so keep retrying that one.
      if (anomaly) {
        this.queueResolve(anomalyId, resolvedAt, onDrop);
        this.persistenceOutbox.markRowMissing(anomalyId, Date.now());
        return 'retry';
      }
      if (evicted) {
        evicted.resolved = true;
        this.incidentsDirty = true;
        evicted.resolvedAt ??= resolvedAt;
      }
      return 'gone';
    }

    this.persistenceOutbox.settleResolve(anomalyId);

    // Keep the cached copy in sync with the durable store.
    const cached = anomaly ?? evicted;
    if (cached) {
      cached.resolved = true;
      this.incidentsDirty = true;
      cached.resolvedAt ??= resolvedAt;
    }

    return 'resolved';
  }

  private queueResolve(anomalyId: string, resolvedAt: number, onDrop?: () => void): void {
    if (this.persistenceOutbox.carryResolve(anomalyId, resolvedAt, onDrop)) return;
    this.persistenceOutbox.enqueueResolve(anomalyId, resolvedAt, Date.now(), onDrop);
  }

  async resolveGroup(correlationId: string): Promise<boolean> {
    const group = this.recentGroups.find((g) => g.correlationId === correlationId);
    if (!group) return false;

    // Storage is the source of truth (same as resolveAnomaly): only flip the cached
    // copy for events whose resolution is durable, and report success only if EVERY
    // event in the group persisted — otherwise a client could dismiss the group while
    // later storage-backed polls still return some members unresolved.
    const resolvedAt = Date.now();
    let allResolved = true;
    for (const anomaly of group.anomalies) {
      // Memory-only member: safe to flip the cache (no durable row to resurface).
      if (!anomaly.persisted) {
        anomaly.resolved = true;
        this.incidentsDirty = true;
        anomaly.resolvedAt ??= resolvedAt;
        this.untrackTopologyEvent(anomaly.id);
        this.fleetSpikes.endHoldLedBy(anomaly.id);
        this.noteForkResolved(anomaly.id);
        continue;
      }
      let persisted = false;
      try {
        persisted = await this.storage.resolveAnomaly(anomaly.id, resolvedAt);
      } catch (err) {
        this.logger.error(`Failed to persist resolution for anomaly ${anomaly.id}:`, err);
      }
      if (persisted) {
        anomaly.resolved = true;
        this.incidentsDirty = true;
        anomaly.resolvedAt ??= resolvedAt;
        this.untrackTopologyEvent(anomaly.id);
        this.fleetSpikes.endHoldLedBy(anomaly.id);
        this.noteForkResolved(anomaly.id);
      } else {
        allResolved = false;
      }
    }
    return allResolved;
  }

  clearResolved(): number {
    const beforeCount = this.recentAnomalies.length;
    this.keepRecentAnomalies((a) => !a.resolved);
    this.nextFiringCache.clear();
    return beforeCount - this.recentAnomalies.length;
  }

  private incidentGaugesInFlight = false;
  private incidentGaugeFailures = 0;
  private openIncidentSince: number | null = null;

  private toLastHourGroup(group: CorrelatedAnomalyGroup): LastHourGroup {
    return {
      timestamp: group.timestamp,
      pattern: group.pattern,
      severity: group.severity,
      connectionId: group.anomalies[0]?.connectionId ?? NO_CONNECTION_ID,
    };
  }

  // The counter uses the same single connection as the summary gauges, so a
  // group spanning several connections is counted once in both and sums over
  // connections stay exact.
  private countCorrelatedGroup(group: LastHourGroup): void {
    this.prometheusService.incrementCorrelatedGroup(group.pattern, group.severity, group.connectionId);
  }

  private async updatePrometheusSummary(): Promise<void> {
    this.sweepStaleFanoutCoverage();
    const oneHourAgo = Date.now() - 3600000;
    // One summary per connection with an anomaly or group in the window, so a
    // connection that went down keeps its unresolved anomalies visible. A
    // user-added connection this service covers is also published when quiet,
    // so it reads zero rather than no data; auto-registered nodes are not, to
    // keep their cost off large clusters. NO_CONNECTION_ID collects
    // connection-less events. The Prometheus service drops retired and deleted
    // connections and removes the series of anything left out.
    const summaries = new Map<string, AnomalySummaryCounts>();
    const summaryFor = (connectionId: string): AnomalySummaryCounts => {
      let summary = summaries.get(connectionId);
      if (!summary) {
        summary = {
          bySeverity: {},
          byMetric: {},
          byPattern: {},
          groupsBySeverity: {},
          unresolvedBySeverity: {},
        };
        summaries.set(connectionId, summary);
      }
      return summary;
    };

    const polled = this.getPolledConnectionIds();
    for (const connectionId of polled) {
      if (!this.connectionRegistry.isAutoRegistered(connectionId)) summaryFor(connectionId);
    }

    for (const [connectionId, events] of this.summaryAnomalies) {
      const inWindow = events.filter((a) => a.timestamp >= oneHourAgo);
      this.setSummaryEvents(connectionId, inWindow);
      if (inWindow.length === 0) continue;
      const { bySeverity, byMetric, unresolvedBySeverity } = summaryFor(connectionId);
      for (const a of inWindow) {
        bySeverity[a.severity] = (bySeverity[a.severity] ?? 0) + 1;
        byMetric[a.metricType] = (byMetric[a.metricType] ?? 0) + 1;
        if (!a.resolved)
          unresolvedBySeverity[a.severity] = (unresolvedBySeverity[a.severity] ?? 0) + 1;
      }
    }

    this.lastHourGroups = this.lastHourGroups.filter((g) => g.timestamp >= oneHourAgo);
    for (const g of this.lastHourGroups) {
      const { byPattern, groupsBySeverity } = summaryFor(g.connectionId);
      byPattern[g.pattern] = (byPattern[g.pattern] ?? 0) + 1;
      groupsBySeverity[g.severity] = (groupsBySeverity[g.severity] ?? 0) + 1;
    }

    this.prometheusService.updateAnomalySummaries(summaries);

    // The buffer gauges are published once per instance: the default
    // connection's baselines while this service covers it, nothing otherwise.
    const defaultConnectionId = this.connectionRegistry.getDefaultId();
    if (defaultConnectionId && polled.has(defaultConnectionId)) {
      const bufferStats = this.getBufferStats(defaultConnectionId).map((s) => ({
        metricType: s.metricType,
        mean: s.mean,
        stdDev: s.stdDev,
        ready: s.isReady,
      }));
      this.prometheusService.updateAnomalyBufferStats(bufferStats, defaultConnectionId);
    } else {
      this.prometheusService.updateAnomalyBufferStats([], null);
    }

    await this.updateIncidentGauges(oneHourAgo);
  }

  private async updateIncidentGauges(since: number): Promise<void> {
    if (this.incidentGaugesInFlight) return;
    this.incidentGaugesInFlight = true;
    try {
      const from = Math.min(since, this.openIncidentSince ?? Date.now() - MAX_INCIDENT_LOOKBACK_MS);
      const timelines = await this.readIncidentTimelines(undefined, from, undefined, Number.MAX_SAFE_INTEGER);
      const open: Array<{ connectionIds: string[]; patterns: string[]; status: string }> = [];
      let oldestOpen: number | null = null;
      for (const timeline of timelines) {
        const status = timeline.recovery.status;
        if (!OPEN_INCIDENT_STATUSES.has(status)) continue;
        oldestOpen = Math.min(oldestOpen ?? timeline.lastEventAt, timeline.lastEventAt);
        open.push({ connectionIds: timeline.connectionIds, patterns: timeline.matchedPatterns, status });
      }
      // Counted per connection label, once per incident, by the Prometheus service.
      this.prometheusService.updateActiveIncidents(open);
      this.openIncidentSince = oldestOpen === null ? since : Math.min(since, oldestOpen);
      this.incidentGaugeFailures = 0;
    } catch (err) {
      this.incidentGaugeFailures++;
      this.logger.warn(
        `Failed to update incident gauges (${this.incidentGaugeFailures} in a row): ${err instanceof Error ? err.message : err}`,
      );
      if (this.incidentGaugeFailures >= INCIDENT_GAUGE_MAX_FAILURES) this.clearIncidentGauges();
    } finally {
      this.incidentGaugesInFlight = false;
    }
  }

  private clearIncidentGauges(): void {
    try {
      this.prometheusService.updateActiveIncidents([]);
    } catch (err) {
      this.logger.debug(`Failed to clear incident gauges: ${err instanceof Error ? err.message : err}`);
    }
  }
}

const COMPLETED_SENTENCE: Record<PlacementVerdict['verdict'], string> = {
  pass: 'lowered its node CPU as projected.',
  ineffective: 'did not lower its node CPU as projected.',
  inconclusive: 'could not be judged.',
  worse: 'made things worse and was not rolled back.',
};

const ROLLED_BACK_SENTENCE: Record<
  PlacementActionRolledBackData['state'],
  (off: string, why: string) => string
> = {
  rolled_back: (off) => `Rolled back ${off}.`,
  rollback_failed: (off, why) => `The rollback of ${off} failed${why || '.'}`,
  rollback_blocked: (off, why) => `The rollback of ${off} was blocked${why || '.'}`,
  aborted: (off, why) => `Stopped ${off}${why || '.'}`,
};

const COMPLETED_STATES = new Set<PlacementAction['state']>([
  'succeeded',
  'ineffective',
  'inconclusive',
]);

const ROLLBACK_END_STATES = new Set<PlacementAction['state']>([
  'rolled_back',
  'rollback_failed',
  'rollback_blocked',
]);

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);


function placementWarningOf(action: PlacementAction): {
  dedupeKey: string;
  metricType: MetricType;
  message: (off: string) => string;
} | null {
  if (action.state === 'rollback_blocked') {
    if (action.kind !== 'rollback') return null;
    const why = action.message === null ? '' : `: ${action.message}`;
    return {
      dedupeKey: `placement-rollback-blocked:${action.rollbackOf ?? action.id}`,
      metricType: MetricType.PLACEMENT_ROLLBACK,
      message: (off) => ROLLED_BACK_SENTENCE.rollback_blocked(off, why),
    };
  }
  const dedupeKey = `placement-verdict:${action.id}`;
  if (action.state === 'rollback_failed' && action.kind !== 'rollback') {
    const why = action.message === null ? '' : `: ${action.message}`;
    return {
      dedupeKey,
      metricType: MetricType.PLACEMENT_ROLLBACK,
      message: (off) => ROLLED_BACK_SENTENCE.rollback_failed(off, why),
    };
  }
  if (action.state === 'ineffective') {
    return {
      dedupeKey,
      metricType: MetricType.PLACEMENT_ACTION,
      message: (off) => `${capitalized(off)} ${COMPLETED_SENTENCE.ineffective}`,
    };
  }
  const completed = placementCompletedOf(action);
  if (completed?.verdict !== 'worse') return null;
  return {
    dedupeKey,
    metricType: MetricType.PLACEMENT_ROLLBACK,
    message: (off) => `${capitalized(off)} ${COMPLETED_SENTENCE.worse}`,
  };
}

function placementCompletedOf(
  action: PlacementAction,
): Pick<
  PlacementActionCompletedData,
  | 'actionId'
  | 'kind'
  | 'state'
  | 'verdict'
  | 'projectedDrop'
  | 'actualDrop'
  | 'windowMinutes'
  | 'worse'
  | 'redirects'
> | null {
  const verdict = placementVerdictOf(action);
  if (action.kind === 'rollback' || !verdict || !COMPLETED_STATES.has(action.state)) return null;
  return {
    actionId: action.id,
    kind: action.kind,
    state: action.state as PlacementActionCompletedData['state'],
    verdict: verdict.verdict,
    projectedDrop: verdict.projectedDrop ?? null,
    actualDrop: verdict.actualDrop ?? null,
    windowMinutes: verdict.windowMinutes ?? null,
    worse: verdict.worse ?? [],
    ...(verdict.redirects ? { redirects: verdict.redirects } : {}),
  };
}

function staleClientsSentence(
  redirects: PlacementActionCompletedData['redirects'],
  action: PlacementAction,
  sourceAddr: string | undefined,
): string {
  const row = redirects?.find((each) => each.sustained);
  if (!row) return '';
  const node = row.nodeId === action.sourceShardId ? (sourceAddr ?? row.nodeId) : row.nodeId;
  return ` ${node} answered ${Math.round(row.movedPerSecond)} MOVED/s above its rate before the move: the slot maps of some clients are stale.`;
}

function placementRolledBackOf(
  action: PlacementAction,
): Pick<
  PlacementActionRolledBackData,
  'actionId' | 'rollbackActionId' | 'state' | 'trigger' | 'worse'
> | null {
  const state = action.state as PlacementActionRolledBackData['state'];
  if (action.kind === 'rollback') {
    if (action.approvedBy?.source === 'system' || action.rollbackOf === null) return null;
    if (!ROLLBACK_END_STATES.has(action.state)) return null;
    return {
      actionId: action.rollbackOf,
      rollbackActionId: action.id,
      state,
      trigger: 'admin',
      worse: [],
    };
  }
  if (ROLLBACK_END_STATES.has(action.state)) {
    return {
      actionId: action.id,
      rollbackActionId: action.rolledBackBy,
      state,
      trigger: 'verdict',
      worse: placementVerdictOf(action)?.worse ?? [],
    };
  }
  if (action.state === 'aborted' && action.gateDecisions.some((decision) => decision.tripped)) {
    return { actionId: action.id, rollbackActionId: null, state, trigger: 'guard', worse: [] };
  }
  return null;
}

const STOPPED_VERB = { failed: 'failed', aborted: 'was cancelled', expired: 'expired' } as const;

// A step's end, as the stopped message says it. A step still running when its
// action ended (the connection was removed) may yet move its slots; one still in
// sending may or may not have reached the server.
function stoppedOutcomeOf(step: PlacementStep): string {
  if (step.state === 'done') return 'moved';
  if (step.state === 'failed') return 'failed';
  if (step.state === 'running') return 'still running';
  if (step.state === 'sending') return 'may have been sent';
  return step.startedAt !== null ? 'cancelled' : 'not sent';
}

// The steps of a move that ended partway, in order, each with the state it ended
// in, and how many of the plan's slots moved.
function stoppedMovesOf(steps: readonly PlacementStep[]): {
  moves: PlacementActionStoppedData['moves'];
  slots: number;
  slotsMoved: number;
  stepsText: string;
} {
  const ordered = [...steps].sort((a, b) => a.index - b.index);
  const moves = ordered.map((step) => ({
    targetShardId: step.targetShardId,
    targetAddr: step.targetAddr,
    slots: countSlots(step.ranges),
    state: step.state,
    ...(step.job?.message ? { message: step.job.message } : {}),
  }));
  const slots = moves.reduce((total, move) => total + move.slots, 0);
  const slotsMoved = moves
    .filter((move) => move.state === 'done')
    .reduce((total, move) => total + move.slots, 0);
  const stepsText = ordered
    .map((step, index) => `${moves[index].slots} to ${step.targetAddr} ${stoppedOutcomeOf(step)}`)
    .join(', ');
  return { moves, slots, slotsMoved, stepsText };
}

function placementStoppedOf(
  action: PlacementAction,
  stoppedSteps: readonly PlacementStep[] | undefined,
): Omit<PlacementActionStoppedData, 'timestamp' | 'instance' | 'connectionId' | 'node'> | null {
  if (!stoppedSteps || stoppedSteps.length === 0 || action.kind === 'rollback') return null;
  if (action.state !== 'failed' && action.state !== 'aborted' && action.state !== 'expired') {
    return null;
  }
  // Every step finished: the move did not stop partway, it ended during
  // verification (for example when its connection was removed).
  if (stoppedSteps.every((step) => step.state === 'done')) return null;
  const state = action.state;
  const { sourceAddr } = placementMovesOf(action);
  const { moves, slots, slotsMoved, stepsText } = stoppedMovesOf(stoppedSteps);
  const reason =
    action.message && action.message !== PLACEMENT_CANCELLED ? ` ${action.message}` : '';
  return {
    actionId: action.id,
    kind: action.kind,
    mode: action.modeAtCreation,
    approvedBy: action.approvedBy?.source ?? null,
    state,
    reason: action.message,
    sourceShardId: action.sourceShardId,
    moves,
    slots,
    slotsMoved,
    message:
      `Slot move off ${sourceAddr ?? action.sourceShardId} ${STOPPED_VERB[state]} after moving ` +
      `${slotsMoved} of ${slots} slots: ${stepsText}.${reason}`,
    startedAt: action.startedAt,
  };
}

function placementMovesOf(action: PlacementAction): {
  moves: Array<{ targetShardId: string; targetAddr: string; slots: number }>;
  slots: number;
  sourceAddr: string | undefined;
  sentence: string;
} {
  const plan = action.plan as RebalancePlan;
  const moves = plan.moves.map((move) => ({
    targetShardId: move.targetShardId,
    targetAddr: move.targetAddr,
    slots: move.slotCount,
  }));
  const slots = moves.reduce((total, move) => total + move.slots, 0);
  const sourceAddr = plan.projection.find((row) => row.role === 'source')?.nodeAddr;
  const steps = `${moves.length} ${moves.length === 1 ? 'step' : 'steps'}`;
  const sentence = `${slots} slots off ${sourceAddr ?? action.sourceShardId} in ${steps}: ${moves
    .map((move) => `${move.slots} to ${move.targetAddr}`)
    .join(', ')}.`;
  return { moves, slots, sourceAddr, sentence };
}
