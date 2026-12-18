// Wire-format mirrors of proprietary/anomaly-detection/types.ts — the web app
// cannot import from the optional proprietary module, so the response shapes
// are duplicated here. metricType/pattern stay open strings: the server-side
// enums grow without lockstep frontend releases.
import type { PlacementGateResult, ServedClusterNodeRef } from '@betterdb/shared';

export type AnomalySeverity = 'info' | 'warning' | 'critical';
export type AnomalyType = 'spike' | 'drop';

export interface AnomalyEvent {
  id: string;
  timestamp: number;
  metricType: string;
  anomalyType: AnomalyType;
  severity: AnomalySeverity;
  value: number;
  baseline: number;
  stdDev: number;
  zScore: number;
  threshold: number;
  message: string;
  correlationId?: string;
  relatedMetrics?: string[];
  resolved: boolean;
  connectionId?: string;
  persisted?: boolean;
  node?: ServedClusterNodeRef;
  fleetEpisodeId?: string;
  clusterWide?: boolean;
  affectedConnections?: number;
  scopeConnections?: number;
  fleetJoinedLate?: boolean;
}

export interface CorrelatedAnomalyGroup {
  correlationId: string;
  timestamp: number;
  anomalies: AnomalyEvent[];
  truncated?: boolean;
  pattern: string;
  diagnosis: string;
  recommendations: string[];
  severity: AnomalySeverity;
}

export interface AnomalySummary {
  totalEvents: number;
  totalGroups: number;
  bySeverity: Record<string, number>;
  byMetric: Record<string, number>;
  byPattern: Record<string, number>;
  activeEvents: number;
  resolvedEvents: number;
}

export interface AnomalyBufferStats {
  metricType: string;
  connectionId?: string;
  sampleCount: number;
  mean: number;
  stdDev: number;
  min: number;
  max: number;
  latest: number;
  isReady: boolean;
}

export type FanoutCoverageReason =
  | 'not_applicable'
  | 'no_sentinel_credentials'
  | 'sentinel_credentials_unreadable'
  | 'connection_secrets_unreadable'
  | 'certificate_auth'
  | 'agent_connection'
  | 'ssh_tunnel'
  | 'topology_unknown'
  | 'topology_unreadable'
  | 'no_targets'
  | 'covered_elsewhere'
  | 'fanout_failed';

/** Outcome of the latest per-node fan-out of a cluster or Sentinel connection. */
export interface FanoutCoverage {
  connectionId: string;
  topology: 'cluster' | 'sentinel' | null;
  checked: number;
  unreachable: number;
  authFailed: number;
  skipped: number;
  notDialed: number;
  reason: FanoutCoverageReason | null;
  tunnelled: boolean;
  /** Most primaries the connection reads per poll. */
  targetLimit: number;
  /** How long the connection takes to read every primary once. */
  sweepMs: number;
  /** Polls one sweep takes: more than 1 while the primaries are read in rotation. */
  sweepPolls: number;
  timeoutMs: number;
  timestamp: number;
  /** Server-side age when the entry was read. */
  ageMs: number;
  /** No poll has refreshed the entry lately; the per-node checks may have stopped. */
  stale: boolean;
}

export interface HotShardLoad {
  perSecond: number;
  share: number;
  median: number;
  ratio: number;
}

export interface HotShardSlot {
  slot: number;
  cpuUsecPerSecond: number;
  networkBytesPerSecond: number;
  keyCount: number;
  shareOfShard: number;
}

export interface HotShardKey {
  key: string;
  slot: number;
  freq: number;
}

export type RebalanceNoPlanReason =
  | 'key_level'
  | 'cluster_hot'
  | 'no_target'
  | 'source_excluded'
  | 'policy_unreadable'
  | 'unhealthy_node'
  | 'migration_running'
  | 'settling'
  | 'slots_scattered'
  | 'too_many_targets'
  | 'covered_by_other_plan'
  | 'conflicts_with_other_plan';

export interface RebalanceCoveringShard {
  shardId: string;
  nodeAddr: string;
}

export type RebalanceSupport =
  | 'valkey_atomic'
  | 'redis_atomic'
  | 'none'
  | 'provider_managed'
  | 'unknown';

export interface RebalancePinnedSlot {
  slot: number;
  shareOfShard: number;
}

export interface RebalanceMove {
  targetShardId: string;
  targetAddr: string;
  ranges: Array<[number, number]>;
  slotCount: number;
  keyCount: number;
  cpuUsecPerSecond: number;
  shareOfShard: number;
}

export interface RebalanceShardLoad {
  cpuUsecPerSecond: number;
  share: number;
  ratio: number;
}

export interface RebalanceProjection {
  shardId: string;
  nodeAddr: string;
  role: 'source' | 'target' | 'other';
  before: RebalanceShardLoad;
  after: RebalanceShardLoad;
}

export interface RebalanceWarning {
  code: 'source_fork' | 'fewer_replicas' | 'target_memory' | 'memory_unknown' | 'memory_unlimited';
  shardId: string;
  memoryShare?: number;
}

export interface RebalanceCommand {
  nodeAddr: string;
  text: string;
}

export interface RebalancePlan {
  kind: 'plan';
  action: 'spread';
  effect: 'resolves' | 'headroom';
  sourceShardId: string;
  moves: RebalanceMove[];
  pinnedSlots: RebalancePinnedSlot[];
  projection: RebalanceProjection[];
  medianBefore: number;
  medianAfter: number;
  warnings: RebalanceWarning[];
  plannedAfter: string[];
  support?: RebalanceSupport;
  commands?: RebalanceCommand[];
  execution?: RebalanceExecution;
  gate?: PlacementGateResult;
}

export type RebalanceExecutionBlocker =
  | 'flag_off'
  | 'not_dialed'
  | 'provider_managed'
  | 'unsupported_server'
  | 'migration_running'
  | 'plan_outdated'
  | 'server_refused'
  | 'observe_mode'
  | 'gate';

export interface RebalanceExecution {
  available: boolean;
  blockedBy?: RebalanceExecutionBlocker;
}

export type RebalanceRecheckFailure =
  | 'slots_moved'
  | 'source_unhealthy'
  | 'target_unhealthy'
  | 'policy_excludes';

export type RebalanceJobState =
  | 'planned'
  | 'starting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export interface RebalanceRunJob {
  targetShardId: string;
  targetAddr: string;
  ranges: Array<[number, number]>;
  state: RebalanceJobState;
  jobName?: string;
  phase?: string;
  message?: string;
}

export type RebalanceRunState =
  | 'running'
  | 'rolling_back'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export interface RebalanceRun {
  actionId?: string;
  sourceShardId: string;
  sourceAddr: string;
  startedBy: { userId: string | null; email: string | null };
  startedAt: number;
  projectedRatio: number;
  jobs: RebalanceRunJob[];
  state: RebalanceRunState;
  endedAt?: number;
  outcome?: { projectedRatio: number; actualRatio: number; measuredAt: number };
  outcomeUnavailable?: boolean;
  verdict?: 'pass' | 'ineffective' | 'inconclusive' | 'worse';
  verdictReason?: 'no_samples' | 'node_unlisted' | 'cluster_moved';
  rollbackRequested?: boolean;
  rollback?: 'running' | 'done' | 'failed' | 'blocked';
}

export interface RebalanceNoPlan {
  kind: 'no_plan';
  action: 'spread';
  reason: RebalanceNoPlanReason;
  pinnedSlots: RebalancePinnedSlot[];
  coveredBy?: RebalanceCoveringShard[];
  conflictsWith?: RebalanceCoveringShard[];
}

export type RebalanceVerdict = RebalancePlan | RebalanceNoPlan;

export interface HashTagShare {
  slot: number;
  tag: string;
  share: number;
  keysSampled: number;
  keysWithTag: number;
}

export interface KeyCountOutlier {
  slot: number;
  keyCount: number;
  ratio: number | null;
}

export interface HashTagAdvice {
  tags: HashTagShare[];
  slotsSampled: number;
  note?: string;
  keyCountOutliers: KeyCountOutlier[];
  keyCountOutlierFactor: number;
  medianKeyCount: number | null;
  sampledAt?: number;
}

export interface HotShardDetail {
  eventId: string;
  captureAvailable: boolean;
  shardId: string;
  nodeAddr: string;
  slotCount: number;
  since: number;
  sampledAt: number;
  cpu: HotShardLoad;
  network: Omit<HotShardLoad, 'ratio'>;
  topSlots: HotShardSlot[];
  topKeys: HotShardKey[];
  keySource: 'lfu' | 'unavailable';
  keyNote?: string;
  keysSampled: number;
  keysSampledAt?: number;
  advice?: { hashTags: HashTagAdvice };
  rebalance?: RebalanceVerdict;
}

export type ReplicationDivergenceLevel = 'none' | 'behind' | 'warning' | 'critical' | 'unobserved';

export interface ReplicationDivergenceWindow {
  start: number;
  end: number;
  gapBytes: number;
  bytesPerSec: number | null;
  secondsBehind: number | null;
  replicaGapBytes: number | null;
  replicaView: ReplicaViewStatus | null;
}

export type ReplicaViewStatus = 'ok' | 'unreachable' | 'replid_mismatch' | 'not_replica';

export interface ReplicaDivergenceHistory {
  replica: string;
  level: ReplicationDivergenceLevel;
  latest: ReplicationDivergenceWindow | null;
  windows: ReplicationDivergenceWindow[];
}

export type IncidentRecoveryStatus = 'active' | 'recovering' | 'recovered' | 'degraded' | 'unknown';

export type IncidentEntryRecovery = 'recovered' | 'open' | 'unknown' | 'recurred';

export interface IncidentTimelineEntry {
  anomalyId: string;
  connectionId: string;
  nodeAddr?: string;
  node?: ServedClusterNodeRef;
  timestamp: number;
  metricType: string;
  severity: AnomalySeverity;
  message: string;
  recoveredAt: number | null;
  recoveryState: IncidentEntryRecovery;
  values?: RecommendationValue[];
}

export interface IncidentSequenceStep {
  anomalyId: string;
  step: number | null;
}

export interface RecommendationValue {
  setting: string;
  current: number;
  target: number;
  unit: string;
  nodeAddr?: string;
}

export interface IncidentSequenceMatch {
  pattern: string;
  anomalyIds: string[];
  steps: IncidentSequenceStep[];
  diagnosis: string;
  recommendations: string[];
  values?: RecommendationValue[];
  severity: AnomalySeverity;
}

export interface IncidentTimeline {
  incidentId: string;
  scope: string;
  connectionIds: string[];
  startedAt: number;
  lastEventAt: number;
  entries: IncidentTimelineEntry[];
  sequence: string[];
  matchedPatterns: string[];
  sequenceMatches: IncidentSequenceMatch[];
  recovery: {
    status: IncidentRecoveryStatus;
    openSignals: string[];
    unknownSignals: string[];
    recoveredAt: number | null;
  };
}

export type DivergenceKind = 'slot_owner' | 'config_epoch' | 'failure_flags' | 'membership' | 'role';

export interface DivergenceNode {
  nodeId: string;
  address: string;
  role: 'primary' | 'replica' | 'unknown';
  shardId?: string;
  availabilityZone?: string;
}

export interface DisagreementCoverage {
  nodes: number;
  asked: number;
  answered: number;
  complete: boolean;
  unanswered: DivergenceNode[];
  unansweredCount: number;
}

export interface DisagreementPosition {
  value: string | null;
  owner?: DivergenceNode;
  count: number;
  observerCount: number;
  observers: DivergenceNode[];
}

export interface DisagreementLine {
  id: string;
  kind: DivergenceKind;
  severity: AnomalySeverity;
  open: boolean;
  confirmed: boolean;
  resolvedByHand: boolean;
  eventId: string | null;
  eventType: string | null;
  eventAt: number | null;
  eventConnectionId: string | null;
  tracked?: boolean;
  since?: number;
  rounds?: number;
  stale: boolean;
  lastSeenAt: number;
  subjects: DivergenceNode[];
  subjectCount: number;
  slots?: number[][];
  slotCount?: number;
  shardIds: string[];
  positions: DisagreementPosition[];
  epochs?: Array<{ node: DivergenceNode; values: string[] }>;
  text: string;
}

export type DisagreementShardState = 'disputed' | 'undisputed' | 'not_compared';

export interface DisagreementShard {
  shardId: string;
  primary: DivergenceNode | null;
  replicas: number;
  zones: string[];
  slots: number[][];
  slotCount: number;
  nodes: number;
  ownViews: number;
  state: DisagreementShardState;
  disagreementIds: string[];
  staleDisagreementIds: string[];
}

export interface TopologyDisagreementSummary {
  status: 'ok' | 'insufficient_views' | 'not_sampled';
  sampledAt: number | null;
  coverage: DisagreementCoverage;
  disagreements: DisagreementLine[];
  shards: DisagreementShard[];
}

export type FullCheckBlocker =
  | 'no_direct_access'
  | 'ssh_tunnel'
  | 'raft_cluster'
  | 'no_cluster_view';

export interface FullCheckFailure {
  at: number;
  reason: string;
}

export interface TopologyFullCheck {
  state: 'none' | 'running' | 'done';
  unavailable: { reason: FullCheckBlocker; text: string } | null;
  startedAt: number | null;
  finishedAt: number | null;
  asked: number;
  total: number;
  retryAt: number | null;
  now: number;
  lastFailure: FullCheckFailure | null;
  summary?: TopologyDisagreementSummary;
}

export interface TopologyDisagreementReport extends TopologyDisagreementSummary {
  fullCheck?: TopologyFullCheck;
}
