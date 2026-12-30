import type { ClusterNodeRef, ServedClusterNodeRef } from '@betterdb/shared';
import type { StoredAnomalyEvent } from '@app/common/interfaces/storage-port.interface';
import type { RegressionKind } from '../latency-regression/types';
import type { RetryAmplificationContributor } from './retry-amplification-attribution';

export enum MetricType {
  CONNECTIONS = 'connections',
  OPS_PER_SEC = 'ops_per_sec',
  MEMORY_USED = 'memory_used',
  INPUT_KBPS = 'input_kbps',
  OUTPUT_KBPS = 'output_kbps',
  SLOWLOG_LAST_ID = 'slowlog_last_id',
  ACL_DENIED = 'acl_denied',
  /** Repeated authentication failures from one client address, from ACL LOG (valkey#334) — state-based. */
  AUTH_FAILURE_BURST = 'auth_failure_burst',
  /** New connections refused because maxclients was hit — per-poll delta of INFO stats rejected_connections. */
  REJECTED_CONNECTIONS = 'rejected_connections',
  /** connected_clients / maxclients saturation — state-based, emitted directly (not z-score buffered). */
  CLIENT_SATURATION = 'client_saturation',
  /** Sustained connected_clients/maxclients pressure tied to live connection refusals — admin-lockout risk (valkey#3944) — state-based. */
  CLIENT_LOCKOUT_RISK = 'client_lockout_risk',
  /** Clients disconnected by maxmemory-clients eviction — per-poll delta of INFO stats evicted_clients (valkey#4151). */
  EVICTED_CLIENTS = 'evicted_clients',
  /** Raft cluster (Cluster V2) health: leaderless/quorum-loss and election churn — state-based. */
  RAFT_HEALTH = 'raft_health',
  /** Gossip-mode failover churn: one shard re-electing repeatedly (valkey#3996) — state-based. */
  FAILOVER_CHURN = 'failover_churn',
  /** A primary whose shard normally has replicas has no synced replica (#714) — state-based. */
  PRIMARY_WITHOUT_REPLICAS = 'primary_without_replicas',
  /** Replica output buffer approaching client-output-buffer-limit slave (valkey#3963) — state-based. */
  REPL_BUFFER_PRESSURE = 'repl_buffer_pressure',
  /** Non-dataset memory overhead consuming the maxmemory budget / driving eviction (valkey#1792) — state-based. */
  MEMORY_OVERHEAD = 'memory_overhead',
  /** Event-loop busy-fraction saturation — the real-work busyness raw CPU% hides (valkey#2055) — state-based. */
  LOAD_SATURATION = 'load_saturation',
  /** Fork-based-save (BGSAVE/AOF) copy-on-write RSS blow-up / OOM risk (valkey#3609) — state-based. */
  FORK_MEMORY_RISK = 'fork_memory_risk',
  EVICTED_KEYS = 'evicted_keys',
  BLOCKED_CLIENTS = 'blocked_clients',
  KEYSPACE_MISSES = 'keyspace_misses',
  FRAGMENTATION_RATIO = 'fragmentation_ratio',
  CPU_UTILIZATION = 'cpu_utilization',
  REPLICATION_ROLE = 'replication_role',
  CLUSTER_STATE = 'cluster_state',
  /** Replica looping on full resync that never completes — link down through repeated attempts (valkey#1836) — state-based. */
  RESYNC_LOOP = 'resync_loop',
  /** Replica wrongly reporting slot migrating/importing/owned state (valkey#1664) — state-based. */
  REPLICA_SLOT_STATE = 'replica_slot_state',
  /** Keys stored in hash slots the node does not own after a persistence load — unreachable, memory-leaking (valkey#539) — state-based. */
  ORPHANED_SLOT_KEYS = 'orphaned_slot_keys',
  /** Ghost membership: a stale node-id lingering at an endpoint peers never forgot after a reset (valkey#1757) — state-based. */
  GHOST_MEMBERSHIP = 'ghost_membership',
  /** Uncoordinated standalone promotion (REPLICAOF NO ONE) of a lagging replica → data loss (valkey#2587) — state-based. */
  LAGGING_PROMOTION = 'lagging_promotion',
  DATASET_KEYS = 'dataset_keys',
  /** Per-command P99 latency regression (INFO latencystats) — handled by LatencyRegressionService, not z-score buffers */
  COMMAND_P99 = 'command_p99',
  PERSISTENCE_CHILD = 'persistence_child',
  CLUSTER_TOPOLOGY = 'cluster_topology',
  /** Node hostname missing/inconsistent between CLUSTER NODES and CLUSTER SHARDS (valkey#304) — state-based. */
  HOSTNAME_STALENESS = 'hostname_staleness',
  /** Hot command(s) repeatedly crossing commandlog-reply-larger-than, taxing throughput via the large-reply commandlog path (valkey#2926) — state-based, per-command dedupe. */
  LARGE_REPLY_PRESSURE = 'large_reply_pressure',
  /** @deprecated Use SLOWLOG_LAST_ID instead — retained only for backwards compatibility */
  SLOWLOG_COUNT = 'slowlog_count',
  /** A curated critical config key (maxmemory, maxmemory-policy, ...) differs across nodes in the same replication group (valkey#1193) — state-based. */
  CONFIG_DRIFT = 'config_drift',
  /** ACL ruleset digest differs across nodes in the same replication group, or changed unexpectedly on one node (valkey#4355) — state-based. */
  ACL_DRIFT = 'acl_drift',
  /** Sentinel carries a replica/master under a raw IP where the group announces hostnames, or a node replicating from itself (valkey#2158) — state-based. */
  SENTINEL_ENDPOINT_DRIFT = 'sentinel_endpoint_drift',
  /** Sentinel event-loop stall / TILT from blocking hostname resolution on the main loop (valkey-sentinel-tilt-repro) — state-based. */
  SENTINEL_LOOP_STALL = 'sentinel_loop_stall',
  /** Connect/disconnect churn: total_connections_received rate spiking while connected_clients does not grow — z-score on the per-poll rate, fed inline. */
  CONNECTION_CHURN = 'connection_churn',
  RESHARD_SHARD_SKEW = 'reshard_shard_skew',
  HOT_SHARD = 'hot_shard',
  TOPOLOGY_DIVERGENCE = 'topology_divergence',
  PARTIAL_MEMBERSHIP = 'partial_membership',
  RETRY_AMPLIFICATION = 'retry_amplification',
  ERROR_REPLIES = 'error_replies',
  REPLICATION_DIVERGENCE = 'replication_divergence',
  BACKLOG_COVERAGE_RISK = 'backlog_coverage_risk',
  RESYNC_ESCALATION = 'resync_escalation',
  SLOT_MIGRATION = 'slot_migration',
  SLOT_MIGRATION_STUCK = 'slot_migration_stuck',
  PLACEMENT_ACTION = 'placement_action',
  PLACEMENT_ROLLBACK = 'placement_rollback',
  /** One host or zone whose loss would take the cluster, or every copy of a shard, with it — state-based. */
  FAILURE_DOMAIN_RISK = 'failure_domain_risk',
}

/**
 * Metric types handled OUTSIDE the normal z-score extractor/buffer loop: they are
 * state-based (emitted directly on a state transition), delta/lazily fed, or
 * deprecated — so no baseline buffer/detector is created for them. This single
 * source of truth is referenced by both the buffer-init guard in AnomalyService
 * and its test, so the two can never drift out of lockstep.
 */
export const METRICS_HANDLED_OUTSIDE_EXTRACTOR: ReadonlySet<MetricType> = new Set([
  MetricType.REPLICATION_ROLE,
  MetricType.CLUSTER_STATE,
  MetricType.RESYNC_LOOP,
  MetricType.REPLICA_SLOT_STATE,
  MetricType.ORPHANED_SLOT_KEYS,
  MetricType.GHOST_MEMBERSHIP,
  MetricType.LAGGING_PROMOTION,
  MetricType.DATASET_KEYS,
  MetricType.COMMAND_P99,
  MetricType.PERSISTENCE_CHILD,
  MetricType.CLUSTER_TOPOLOGY,
  MetricType.HOSTNAME_STALENESS,
  MetricType.SLOWLOG_LAST_ID,
  MetricType.REJECTED_CONNECTIONS,
  MetricType.CLIENT_SATURATION,
  MetricType.CLIENT_LOCKOUT_RISK,
  MetricType.AUTH_FAILURE_BURST,
  MetricType.ACL_DRIFT,
  MetricType.SENTINEL_ENDPOINT_DRIFT,
  MetricType.SENTINEL_LOOP_STALL,
  MetricType.EVICTED_CLIENTS,
  MetricType.RAFT_HEALTH,
  MetricType.FAILOVER_CHURN,
  MetricType.PRIMARY_WITHOUT_REPLICAS,
  MetricType.FAILURE_DOMAIN_RISK,
  MetricType.REPL_BUFFER_PRESSURE,
  MetricType.MEMORY_OVERHEAD,
  MetricType.LOAD_SATURATION,
  MetricType.FORK_MEMORY_RISK,
  MetricType.SLOWLOG_COUNT,
  MetricType.CONFIG_DRIFT,
  MetricType.LARGE_REPLY_PRESSURE,
  MetricType.CONNECTION_CHURN,
  MetricType.RESHARD_SHARD_SKEW,
  MetricType.HOT_SHARD,
  MetricType.TOPOLOGY_DIVERGENCE,
  MetricType.PARTIAL_MEMBERSHIP,
  MetricType.RETRY_AMPLIFICATION,
  MetricType.ERROR_REPLIES,
  MetricType.REPLICATION_DIVERGENCE,
  MetricType.BACKLOG_COVERAGE_RISK,
  MetricType.RESYNC_ESCALATION,
  MetricType.SLOT_MIGRATION,
  MetricType.SLOT_MIGRATION_STUCK,
  MetricType.PLACEMENT_ACTION,
  MetricType.PLACEMENT_ROLLBACK,
]);

/**
 * Extractor metrics that read a lifetime INFO counter. A raw counter only grows,
 * so its latest value always sits above the trailing mean and the z-score fires
 * on steady load; AnomalyService feeds these detectors the per-second rate since
 * the previous poll instead, and their readings print with a /s unit.
 */
/** Metrics the monitor's own key scan moves; see key-scan-activity. */
export const KEY_SCAN_TRAFFIC_METRICS: ReadonlySet<MetricType> = new Set([
  MetricType.OPS_PER_SEC,
  MetricType.INPUT_KBPS,
  MetricType.OUTPUT_KBPS,
]);

export const COUNTER_RATE_METRICS: ReadonlySet<MetricType> = new Set([
  MetricType.ACL_DENIED,
  MetricType.EVICTED_KEYS,
  MetricType.KEYSPACE_MISSES,
]);

/**
 * Per-second floor below which a COUNTER_RATE_METRICS z-score spike is ignored,
 * as ERROR_REPLIES_MIN_PER_SEC does for error_replies: on a server that only
 * occasionally evicts or denies, the baseline sits near zero with a tiny spread
 * and any non-zero rate would otherwise score as a spike. Absolute thresholds
 * still fire below the floor.
 */
export const COUNTER_RATE_MIN_PER_SEC: ReadonlyMap<MetricType, number> = new Map([
  [MetricType.ACL_DENIED, 1],
  [MetricType.EVICTED_KEYS, 10],
  [MetricType.KEYSPACE_MISSES, 50],
]);

export enum AnomalySeverity {
  INFO = 'info',
  WARNING = 'warning',
  CRITICAL = 'critical',
}

export const SEVERITY_RANK: Record<AnomalySeverity, number> = {
  [AnomalySeverity.INFO]: 0,
  [AnomalySeverity.WARNING]: 1,
  [AnomalySeverity.CRITICAL]: 2,
};

export enum AnomalyType {
  SPIKE = 'spike',
  DROP = 'drop',
}

export enum AnomalyPattern {
  TRAFFIC_BURST = 'traffic_burst',
  BATCH_JOB = 'batch_job',
  MEMORY_PRESSURE = 'memory_pressure',
  SLOW_QUERIES = 'slow_queries',
  AUTH_ATTACK = 'auth_attack',
  CONNECTION_LEAK = 'connection_leak',
  CACHE_THRASHING = 'cache_thrashing',
  NODE_FAILOVER = 'node_failover',
  PERSISTENCE_STALL = 'persistence_stall',
  SPLIT_BRAIN = 'split_brain',
  CONTROL_PLANE_SATURATION = 'control_plane_saturation',
  RESHARD_PRESSURE = 'reshard_pressure',
  RETRY_AMPLIFICATION = 'retry_amplification',
  REPLICATION_DIVERGENCE = 'replication_divergence',
  RECOVERY_AMPLIFICATION = 'recovery_amplification',
  DIVERGENCE_UNDER_PRESSURE = 'divergence_under_pressure',
  RESHARD_UNDER_WRITES = 'reshard_under_writes',
  RETRY_STORM = 'retry_storm',
  BACKLOG_EXHAUSTION = 'backlog_exhaustion',
  RESHARD_DIVERGENCE_PRESSURE = 'reshard_divergence_pressure',
  HOT_SHARD_LATENCY = 'hot_shard_latency',
  MIGRATION_REDIRECTS = 'migration_redirects',
  MEMBERSHIP_FAILOVER = 'membership_failover',
  UNKNOWN = 'unknown',
}

export type RetryAmplificationTrigger = 'latency' | 'errors' | 'churn';

/** A setting the recommendation names, with the value computed from this instance's numbers. */
export interface RecommendationValue {
  setting: string;
  current: number;
  target: number;
  unit: string;
  /** Set when the value belongs to one node of a group. */
  nodeAddr?: string;
}

/**
 * One value per node and setting. A later reading replaces an earlier one
 * only when its target is at least as large, so a smaller replica cannot
 * shrink the limit a larger one still needs. Node identity is `nodeAddr`,
 * then the connection, so two nodes in one group each keep their own value.
 */
export function mergeRecommendationValues(
  events: readonly {
    nodeAddr?: string;
    connectionId?: string;
    values?: readonly RecommendationValue[];
  }[],
): RecommendationValue[] {
  const best = new Map<string, RecommendationValue>();
  for (const event of events) {
    for (const value of event.values ?? []) {
      const nodeAddr = value.nodeAddr ?? event.nodeAddr;
      const identity = nodeAddr ?? event.connectionId ?? '';
      const stamped: RecommendationValue = nodeAddr ? { ...value, nodeAddr } : { ...value };
      const key = `${identity}\0${stamped.setting}`;
      const held = best.get(key);
      if (!held || stamped.target >= held.target) best.set(key, stamped);
    }
  }
  return [...best.values()];
}

const RETRY_AMPLIFICATION_TRIGGERS: ReadonlySet<string> = new Set<RetryAmplificationTrigger>(['latency', 'errors', 'churn']);

export function isRetryTrigger(value: unknown): value is RetryAmplificationTrigger {
  return typeof value === 'string' && RETRY_AMPLIFICATION_TRIGGERS.has(value);
}

export interface FleetEventFilter {
  includeMembers?: boolean;
  episodeId?: string;
}

export interface AnomalyEvent {
  id: string;
  timestamp: number;
  metricType: MetricType;
  anomalyType: AnomalyType;
  severity: AnomalySeverity;
  value: number;
  baseline: number;
  stdDev: number;
  zScore: number;
  threshold: number;
  message: string;
  correlationId?: string;
  relatedMetrics?: MetricType[];
  replicaAddr?: string;
  nodeAddr?: string;
  node?: ClusterNodeRef;
  nodeSubject?: { nodeId: string; address?: string };
  /**
   * Another node the event is about besides `node`: the target of a slot migration.
   * Used to match rules with `sameShard`; not stored with the event.
   */
  peerNode?: { nodeId: string; shardId?: string };
  dedupeKey?: string;
  commands?: string[];
  eventSequence?: number;
  kind?: RegressionKind;
  resolved: boolean;
  resolvedAt?: number;
  connectionId?: string;
  scopeId?: string;
  fleetEpisodeId?: string;
  clusterWide?: boolean;
  affectedConnections?: number;
  scopeConnections?: number;
  fleetJoinedLate?: boolean;
  /**
   * Set only by synthetic-event constructors (e.g.
   * createControlPlaneSaturationEvent) to mark an event that represents a
   * correlated pattern rather than a raw metric observation. In-memory only
   * (recentAnomalies / correlator) — not persisted, and never inferred from
   * the numeric fields.
   */
  syntheticPattern?: AnomalyPattern;
  retryTrigger?: RetryAmplificationTrigger;
  /** In-memory only, like retryTrigger: the top clients of a retry amplification event. */
  retryContributors?: RetryAmplificationContributor[] | null;
  /**
   * In-memory only, like retryTrigger: target values computed from the
   * detector's inputs. Absent when an input is unknown, and on events read
   * back from storage.
   */
  values?: RecommendationValue[];
  /**
   * Transient (not persisted): whether this cached event was durably written to
   * storage. An event whose save has not landed is resolved by flipping the cache
   * and carrying the close on its pending save.
   */
  persisted?: boolean;
}

export interface CorrelatedAnomalyGroup {
  correlationId: string;
  timestamp: number;
  anomalies: AnomalyEvent[];
  pattern: AnomalyPattern;
  diagnosis: string;
  recommendations: string[];
  values?: RecommendationValue[];
  severity: AnomalySeverity;
  truncated?: boolean;
}

export interface MetricSample {
  timestamp: number;
  value: number;
}

export interface BufferStats {
  metricType: MetricType;
  connectionId?: string;
  sampleCount: number;
  mean: number;
  stdDev: number;
  min: number;
  max: number;
  latest: number;
  isReady: boolean;
}

export const DEFAULT_LEVEL_SHIFT_SAMPLES = 30;

export interface SpikeDetectorConfig {
  warningZScore?: number;
  criticalZScore?: number;
  warningThreshold?: number;
  criticalThreshold?: number;
  consecutiveRequired?: number;
  cooldownMs?: number;
  detectDrops?: boolean;
  minAbsoluteChange?: number;
  minRelativeChange?: number;
  minStdDev?: number;
  levelShiftSamples?: number;
}

export interface AnomalySummary {
  totalEvents: number;
  totalGroups: number;
  bySeverity: Record<AnomalySeverity, number>;
  byMetric: Record<MetricType, number>;
  byPattern: Record<AnomalyPattern, number>;
  activeEvents: number;
  resolvedEvents: number;
}

/**
 * Why the per-node fan-out of a connection dials no other primary:
 * - `not_applicable`: a standalone, replica or external connection, which has
 *   no other primaries to reach.
 * - `no_sentinel_credentials`: a Sentinel connection without data-node
 *   credentials, so none of its primaries are dialed.
 * - `sentinel_credentials_unreadable`: the data-node password is stored but
 *   could not be decrypted (missing or rotated `ENCRYPTION_KEY`).
 * - `connection_secrets_unreadable`: data-node credentials are set, but
 *   another stored secret (password, TLS key, SSH material) could not be
 *   decrypted.
 * - `certificate_auth`: a certificate-authenticated Sentinel connection; the
 *   connection form stores no data-node settings in that mode.
 * - `agent_connection`: a cluster or Sentinel connection reached through the
 *   agent, so the monitor cannot dial the data nodes itself.
 * - `ssh_tunnel`: a Sentinel connection behind an SSH tunnel; its data nodes
 *   are not dialed. (A tunnelled cluster connection still dials; see
 *   `tunnelled`.)
 * - `topology_unknown`: `SENTINEL MASTERS` has not been read yet.
 * - `topology_unreadable`: `CLUSTER NODES` or `SENTINEL MASTERS` failed on the
 *   latest read.
 * - `no_targets`: every other primary is monitored as its own connection.
 * - `covered_elsewhere`: every other primary is claimed by another connection,
 *   which reads it or holds it as down; see that connection's coverage.
 * - `fanout_failed`: the cycle failed before the primaries were read (a
 *   storage error, for example), or the deployment has no cluster discovery
 *   to dial them; `notDialed` counts the ones it skipped.
 */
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

/** Per-connection outcome of the latest per-node fan-out cycle. */
export interface FanoutCoverage {
  connectionId: string;
  /** `cluster` or `sentinel` once the topology mode is known. */
  topology: 'cluster' | 'sentinel' | null;
  /** Primaries read this cycle. */
  checked: number;
  /** Primaries flagged down by the topology, in backoff, or whose read failed. */
  unreachable: number;
  /** Primaries that refused the credentials (WRONGPASS, NOAUTH, NOPERM). */
  authFailed: number;
  /** Primaries the rotation has not read yet; none once the first sweep ends. */
  skipped: number;
  /** Primaries the topology lists that the connection does not dial (see `reason`). */
  notDialed: number;
  /**
   * Set when the fan-out cannot dial, or has nothing to check. Null while the
   * connection has primaries to count, even if it dialed none because each is
   * in backoff or flagged down, so read the counts for gaps too.
   */
  reason: FanoutCoverageReason | null;
  /** The connection goes through an SSH tunnel, which the per-node reads do not use. */
  tunnelled: boolean;
  /** Most primaries one connection reads per poll. */
  targetLimit: number;
  /** How long the connection takes to read every primary once. */
  sweepMs: number;
  /** Polls one sweep takes: more than 1 while the primaries are read in rotation. */
  sweepPolls: number;
  /** Per-primary connect and INFO timeout. */
  timeoutMs: number;
  timestamp: number;
  /** Server-side age of the entry when it was read. */
  ageMs: number;
  /** No poll has refreshed the entry for 3 poll intervals (at least 30 seconds); its gauges are withdrawn. */
  stale: boolean;
}

export const ANOMALY_EVENT_SINK = Symbol('ANOMALY_EVENT_SINK');

export interface AnomalyEventSink {
  ingestExternalAnomaly(event: AnomalyEvent): void;
  stampExternalAnomaly?(event: AnomalyEvent): void;
  reportLatencyDegraded?(connectionId: string, degraded: boolean | null): void;
}

export const ANOMALY_WEBHOOK_SINK = 'ANOMALY_WEBHOOK_SINK';

export interface AnomalyWebhookSink {
  /**
   * `alsoScopedTo` lists the other connections of the cluster for an alert that
   * one connection raises for all of them. Their scoped webhooks receive it too.
   */
  dispatchAnomalyWebhook(anomaly: StoredAnomalyEvent, alsoScopedTo?: readonly string[]): Promise<void>;
  /** Sends the alert only to the webhooks scoped to these connections. */
  dispatchScopedAnomalyWebhook(anomaly: StoredAnomalyEvent, connectionIds: readonly string[]): Promise<void>;
  dispatchSequenceWebhook(group: CorrelatedAnomalyGroup): Promise<void>;
}

export type ServedAnomalyEvent = Omit<AnomalyEvent, 'node'> & { node?: ServedClusterNodeRef };

export type ServedCorrelatedAnomalyGroup = Omit<CorrelatedAnomalyGroup, 'anomalies'> & {
  anomalies: ServedAnomalyEvent[];
};
