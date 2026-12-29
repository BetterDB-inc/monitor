export enum WebhookEventType {
  INSTANCE_DOWN = 'instance.down',
  INSTANCE_UP = 'instance.up',
  MEMORY_CRITICAL = 'memory.critical',
  CONNECTION_CRITICAL = 'connection.critical',
  WRITES_REJECTED = 'writes.rejected',
  WRITES_RECOVERED = 'writes.recovered',
  ANOMALY_DETECTED = 'anomaly.detected',
  ANOMALY_SEQUENCE_DETECTED = 'anomaly.sequence.detected',
  SLOWLOG_THRESHOLD = 'slowlog.threshold',
  LATENCY_SPIKE = 'latency.spike',
  CONNECTION_SPIKE = 'connection.spike',
  CLIENT_BLOCKED = 'client.blocked',
  ACL_VIOLATION = 'acl.violation',
  ACL_MODIFIED = 'acl.modified',
  CONFIG_CHANGED = 'config.changed',
  REPLICATION_LAG = 'replication.lag',
  REPLICATION_DIVERGENCE = 'replication.divergence',
  REPLICATION_RECOVERED = 'replication.recovered',
  CLUSTER_FAILOVER = 'cluster.failover',
  CLUSTER_BUS_CORRUPTION = 'cluster.bus.corruption',
  CLUSTER_DEMOTED_WRITES = 'cluster.demoted.writes',
  FAILOVER_STARTED = 'failover.started',
  FAILOVER_COMPLETED = 'failover.completed',
  DATA_LOSS_DETECTED = 'data.loss.detected',
  LATENCY_REGRESSION_DETECTED = 'latency.regression.detected',
  AUDIT_POLICY_VIOLATION = 'audit.policy.violation',
  COMPLIANCE_ALERT = 'compliance.alert',
  METRIC_FORECAST_LIMIT = 'metric_forecast.limit',
  SCALING_READINESS_LOW = 'scaling_readiness.low',
  KV_CACHE_HIT_RATE_LOW = 'kv_cache.hit_rate_low',
  KV_CACHE_EVICTION_RISK = 'kv_cache.eviction_risk',
  INFERENCE_SLA_BREACH = 'inference.sla.breach',
  CVE_CRITICAL_DETECTED = 'cve.critical_detected',
  CVE_KEV_DETECTED = 'cve.kev_detected',
  MONITOR_SESSION_STARTED = 'monitor.session.started',
  MONITOR_SESSION_COMPLETED = 'monitor.session.completed',
  MONITOR_SESSION_TRUNCATED = 'monitor.session.truncated',
  MONITOR_SESSION_SKIPPED = 'monitor.session.skipped',
  MONITOR_TRIGGER_CREATED = 'monitor.trigger.created',
  RETRY_AMPLIFICATION_DETECTED = 'retry_amplification.detected',
  PLACEMENT_ACTION_STARTED = 'placement.action.started',
  PLACEMENT_ACTION_PROPOSED = 'placement.action.proposed',
  PLACEMENT_ACTION_COMPLETED = 'placement.action.completed',
  PLACEMENT_ACTION_ROLLED_BACK = 'placement.action.rolled_back',
  PLACEMENT_ACTION_STOPPED = 'placement.action.stopped',
  PLACEMENT_MODE_CHANGED = 'placement.mode.changed',
  ACTION_AUTO_DROPPED = 'action.auto.dropped',
  SCALE_RECOMMENDED = 'scale.recommended',
  SCALE_RECOMMENDATION_CLEARED = 'scale.recommendation_cleared',
}

// Injection tokens for proprietary webhook services
export const WEBHOOK_EVENTS_PRO_SERVICE = 'WEBHOOK_EVENTS_PRO_SERVICE';
export const WEBHOOK_EVENTS_ENTERPRISE_SERVICE = 'WEBHOOK_EVENTS_ENTERPRISE_SERVICE';

export const FREE_EVENTS: WebhookEventType[] = [
  WebhookEventType.INSTANCE_DOWN,
  WebhookEventType.INSTANCE_UP,
  WebhookEventType.MEMORY_CRITICAL,
  WebhookEventType.CONNECTION_CRITICAL,
  WebhookEventType.CLIENT_BLOCKED,
  WebhookEventType.WRITES_REJECTED,
  WebhookEventType.WRITES_RECOVERED,
  WebhookEventType.MONITOR_SESSION_STARTED,
  WebhookEventType.MONITOR_SESSION_COMPLETED,
  WebhookEventType.MONITOR_SESSION_TRUNCATED,
  WebhookEventType.MONITOR_SESSION_SKIPPED,
];

export const PRO_EVENTS: WebhookEventType[] = [
  ...FREE_EVENTS,
  WebhookEventType.ANOMALY_DETECTED,
  WebhookEventType.ANOMALY_SEQUENCE_DETECTED,
  WebhookEventType.SLOWLOG_THRESHOLD,
  WebhookEventType.REPLICATION_LAG,
  WebhookEventType.REPLICATION_DIVERGENCE,
  WebhookEventType.REPLICATION_RECOVERED,
  WebhookEventType.CLUSTER_FAILOVER,
  WebhookEventType.CLUSTER_BUS_CORRUPTION,
  WebhookEventType.CLUSTER_DEMOTED_WRITES,
  WebhookEventType.LATENCY_SPIKE,
  WebhookEventType.CONNECTION_SPIKE,
  WebhookEventType.METRIC_FORECAST_LIMIT,
  WebhookEventType.SCALING_READINESS_LOW,
  WebhookEventType.KV_CACHE_HIT_RATE_LOW,
  WebhookEventType.KV_CACHE_EVICTION_RISK,
  WebhookEventType.FAILOVER_STARTED,
  WebhookEventType.FAILOVER_COMPLETED,
  WebhookEventType.DATA_LOSS_DETECTED,
  WebhookEventType.LATENCY_REGRESSION_DETECTED,
  WebhookEventType.INFERENCE_SLA_BREACH,
  WebhookEventType.MONITOR_TRIGGER_CREATED,
  WebhookEventType.CVE_CRITICAL_DETECTED,
  WebhookEventType.RETRY_AMPLIFICATION_DETECTED,
  WebhookEventType.PLACEMENT_ACTION_STARTED,
  WebhookEventType.PLACEMENT_ACTION_PROPOSED,
  WebhookEventType.PLACEMENT_ACTION_COMPLETED,
  WebhookEventType.PLACEMENT_ACTION_ROLLED_BACK,
  WebhookEventType.PLACEMENT_ACTION_STOPPED,
  WebhookEventType.PLACEMENT_MODE_CHANGED,
  WebhookEventType.ACTION_AUTO_DROPPED,
  WebhookEventType.SCALE_RECOMMENDED,
  WebhookEventType.SCALE_RECOMMENDATION_CLEARED,
];

export const ENTERPRISE_EVENTS: WebhookEventType[] = [
  ...PRO_EVENTS,
  WebhookEventType.AUDIT_POLICY_VIOLATION,
  WebhookEventType.COMPLIANCE_ALERT,
  WebhookEventType.ACL_VIOLATION,
  WebhookEventType.ACL_MODIFIED,
  WebhookEventType.CONFIG_CHANGED,
  WebhookEventType.CVE_KEV_DETECTED,
];

// ============================================================================
// Tier System for Event Subscription Gating
// ============================================================================

import { Tier } from '../license/types';
import type { CveWebhookFindingSummary } from '../types/cve';
import type { MetricKind } from '../types/metric-forecasting.types';
import type { KvCacheEvictionRiskData, KvCacheHitRateLowData } from '../types/kv-cache.types';
import type { ScalingReadinessLowData } from '../types/scaling-readiness.types';
import type {
  ScaleRecommendationClearedWebhookData,
  ScaleRecommendationWebhookData,
} from '../types/scale-recommendation.types';
import type { ServedClusterNodeRef } from '../utils/cluster-node-link';
import type {
  PlacementActionKind,
  PlacementApprover,
  PlacementMode,
  PlacementModeChangeReason,
  PlacementStepState,
  PlacementRedirectNode,
  PlacementVerdictKind,
  PlacementWorseNode,
} from '../types/placement.types';
export { Tier };

/**
 * Maps each webhook event to its minimum required tier
 */
export const WEBHOOK_EVENT_TIERS: Record<WebhookEventType, Tier> = {
  // Community tier events
  [WebhookEventType.INSTANCE_DOWN]: Tier.community,
  [WebhookEventType.INSTANCE_UP]: Tier.community,
  [WebhookEventType.MEMORY_CRITICAL]: Tier.community,
  [WebhookEventType.CONNECTION_CRITICAL]: Tier.community,
  [WebhookEventType.CLIENT_BLOCKED]: Tier.community,
  [WebhookEventType.WRITES_REJECTED]: Tier.community,
  [WebhookEventType.WRITES_RECOVERED]: Tier.community,
  [WebhookEventType.MONITOR_SESSION_STARTED]: Tier.community,
  [WebhookEventType.MONITOR_SESSION_COMPLETED]: Tier.community,
  [WebhookEventType.MONITOR_SESSION_TRUNCATED]: Tier.community,
  [WebhookEventType.MONITOR_SESSION_SKIPPED]: Tier.community,

  // Pro tier events
  [WebhookEventType.ANOMALY_DETECTED]: Tier.pro,
  [WebhookEventType.ANOMALY_SEQUENCE_DETECTED]: Tier.pro,
  [WebhookEventType.SLOWLOG_THRESHOLD]: Tier.pro,
  [WebhookEventType.REPLICATION_LAG]: Tier.pro,
  [WebhookEventType.REPLICATION_DIVERGENCE]: Tier.pro,
  [WebhookEventType.REPLICATION_RECOVERED]: Tier.pro,
  [WebhookEventType.CLUSTER_FAILOVER]: Tier.pro,
  [WebhookEventType.CLUSTER_BUS_CORRUPTION]: Tier.pro,
  [WebhookEventType.CLUSTER_DEMOTED_WRITES]: Tier.pro,
  [WebhookEventType.LATENCY_SPIKE]: Tier.pro,
  [WebhookEventType.CONNECTION_SPIKE]: Tier.pro,
  [WebhookEventType.METRIC_FORECAST_LIMIT]: Tier.pro,
  [WebhookEventType.SCALING_READINESS_LOW]: Tier.pro,
  [WebhookEventType.KV_CACHE_HIT_RATE_LOW]: Tier.pro,
  [WebhookEventType.KV_CACHE_EVICTION_RISK]: Tier.pro,
  [WebhookEventType.FAILOVER_STARTED]: Tier.pro,
  [WebhookEventType.FAILOVER_COMPLETED]: Tier.pro,
  [WebhookEventType.DATA_LOSS_DETECTED]: Tier.pro,
  [WebhookEventType.LATENCY_REGRESSION_DETECTED]: Tier.pro,
  [WebhookEventType.RETRY_AMPLIFICATION_DETECTED]: Tier.pro,
  [WebhookEventType.PLACEMENT_ACTION_STARTED]: Tier.pro,
  [WebhookEventType.PLACEMENT_ACTION_PROPOSED]: Tier.pro,
  [WebhookEventType.PLACEMENT_ACTION_COMPLETED]: Tier.pro,
  [WebhookEventType.PLACEMENT_ACTION_ROLLED_BACK]: Tier.pro,
  [WebhookEventType.PLACEMENT_ACTION_STOPPED]: Tier.pro,
  [WebhookEventType.PLACEMENT_MODE_CHANGED]: Tier.pro,
  [WebhookEventType.ACTION_AUTO_DROPPED]: Tier.pro,
  [WebhookEventType.SCALE_RECOMMENDED]: Tier.pro,
  [WebhookEventType.SCALE_RECOMMENDATION_CLEARED]: Tier.pro,
  [WebhookEventType.INFERENCE_SLA_BREACH]: Tier.pro,
  [WebhookEventType.MONITOR_TRIGGER_CREATED]: Tier.pro,
  [WebhookEventType.CVE_CRITICAL_DETECTED]: Tier.pro,

  // Enterprise tier events
  [WebhookEventType.AUDIT_POLICY_VIOLATION]: Tier.enterprise,
  [WebhookEventType.COMPLIANCE_ALERT]: Tier.enterprise,
  [WebhookEventType.ACL_VIOLATION]: Tier.enterprise,
  [WebhookEventType.ACL_MODIFIED]: Tier.enterprise,
  [WebhookEventType.CONFIG_CHANGED]: Tier.enterprise,
  [WebhookEventType.CVE_KEV_DETECTED]: Tier.enterprise,
};

/**
 * Tier hierarchy for comparison
 */
const TIER_HIERARCHY: Record<Tier, number> = {
  [Tier.community]: 0,
  [Tier.pro]: 1,
  [Tier.enterprise]: 2,
};

/**
 * Get the minimum tier required for a specific event
 */
export function getRequiredTierForEvent(event: WebhookEventType): Tier {
  return WEBHOOK_EVENT_TIERS[event];
}

/**
 * Check if a specific event is allowed for the given tier
 */
export function isEventAllowedForTier(event: WebhookEventType, userTier: Tier): boolean {
  const requiredTier = WEBHOOK_EVENT_TIERS[event];
  return TIER_HIERARCHY[userTier] >= TIER_HIERARCHY[requiredTier];
}

/**
 * Get all events allowed for a specific tier (including lower tiers)
 */
export function getEventsForTier(tier: Tier): WebhookEventType[] {
  switch (tier) {
    case Tier.community:
      return [...FREE_EVENTS];
    case Tier.pro:
      return [...PRO_EVENTS];
    case Tier.enterprise:
      return [...ENTERPRISE_EVENTS];
  }
}

/**
 * Get events that are locked (not available) for a specific tier
 */
export function getLockedEventsForTier(tier: Tier): WebhookEventType[] {
  const allowedEvents = getEventsForTier(tier);
  return Object.values(WebhookEventType).filter((event) => !allowedEvents.includes(event));
}

/**
 * Group all events by their tier category for UI display
 */
export function getEventsByTierCategory(): Record<Tier, WebhookEventType[]> {
  return {
    [Tier.community]: [...FREE_EVENTS],
    [Tier.pro]: PRO_EVENTS.filter((e) => !FREE_EVENTS.includes(e)),
    [Tier.enterprise]: ENTERPRISE_EVENTS.filter((e) => !PRO_EVENTS.includes(e)),
  };
}

/**
 * Validate that all requested events are allowed for the user's tier
 * Returns array of disallowed events (empty if all allowed)
 */
export function validateEventsForTier(
  events: WebhookEventType[],
  userTier: Tier,
): WebhookEventType[] {
  return events.filter((event) => !isEventAllowedForTier(event, userTier));
}

export enum DeliveryStatus {
  PENDING = 'pending',
  SUCCESS = 'success',
  FAILED = 'failed',
  RETRYING = 'retrying',
  DEAD_LETTER = 'dead_letter',
}

export interface RetryPolicy {
  maxRetries: number;
  backoffMultiplier: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  backoffMultiplier: 2,
  initialDelayMs: 1000,
  maxDelayMs: 60000,
};

export interface WebhookDeliveryConfig {
  timeoutMs?: number; // Default: 30000
  maxResponseBodyBytes?: number; // Default: 10000
}

export interface WebhookAlertConfig {
  hysteresisFactor?: number; // Default: 0.9
}

export interface WebhookThresholds {
  memoryCriticalPercent?: number; // Default: 90
  connectionCriticalPercent?: number; // Default: 90
  complianceMemoryPercent?: number; // Default: 80
  slowlogCount?: number; // New entries in 5 minutes. Default: 100
  replicationLagSeconds?: number; // Default: 10
  latencySpikeMs?: number; // Default: 0 (baseline)
  connectionSpikeCount?: number; // Default: 0 (baseline)
}

export interface Webhook {
  id: string;
  name: string;
  url: string;
  secret?: string;
  enabled: boolean;
  events: WebhookEventType[];
  headers?: Record<string, string>;
  retryPolicy: RetryPolicy;
  deliveryConfig?: WebhookDeliveryConfig;
  alertConfig?: WebhookAlertConfig;
  thresholds?: WebhookThresholds;
  /** Payload rendering format. Defaults to 'generic' for backward compat. */
  payloadFormat?: WebhookPayloadFormat;
  /**
   * PagerDuty Events API v2 routing (integration) key. Required when
   * payloadFormat is 'pagerduty', ignored otherwise. Redacted in API responses.
   */
  routingKey?: string;
  connectionId?: string;
  createdAt: number;
  updatedAt: number;
}

/** Payload rendering format for webhook deliveries. */
export enum WebhookPayloadFormat {
  GENERIC = 'generic',
  SLACK = 'slack',
  DISCORD = 'discord',
  /** PagerDuty Events API v2: trigger / resolve with a stable dedup_key. */
  PAGERDUTY = 'pagerduty',
  /** Microsoft Teams Workflows webhook: Adaptive Card message. */
  TEAMS = 'teams',
  /** Google Chat space webhook: cardsV2 message. */
  GOOGLE_CHAT = 'google_chat',
}

/** PagerDuty Events API v2 endpoint (US service region). */
export const PAGERDUTY_EVENTS_URL = 'https://events.pagerduty.com/v2/enqueue';

/** PagerDuty integration (routing) keys are 32 alphanumeric characters. */
export const PAGERDUTY_ROUTING_KEY_PATTERN = /^[A-Za-z0-9]{32}$/;

export function isValidPagerDutyRoutingKey(value: string): boolean {
  return PAGERDUTY_ROUTING_KEY_PATTERN.test(value);
}

const PAGERDUTY_EVENTS_HOSTS = ['events.pagerduty.com', 'events.eu.pagerduty.com'];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

/** True when the URL's hostname is PagerDuty's US or EU Events API host, whatever the scheme. */
export function hasPagerDutyEventsHost(url: string): boolean {
  try {
    return PAGERDUTY_EVENTS_HOSTS.includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** True for an https URL on PagerDuty's US or EU Events API host. */
export function isPagerDutyEventsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && PAGERDUTY_EVENTS_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Guess the intended payload format from a webhook URL, for UI auto-suggest.
 * Returns undefined when the URL doesn't match a known chat endpoint.
 */
export function suggestPayloadFormatForUrl(url: string): WebhookPayloadFormat | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;
  if (host === 'hooks.slack.com') return WebhookPayloadFormat.SLACK;
  if (
    (hostMatches(host, 'discord.com') || hostMatches(host, 'discordapp.com')) &&
    path.startsWith('/api/webhooks/')
  ) {
    return WebhookPayloadFormat.DISCORD;
  }
  // events.pagerduty.com and the EU service region events.eu.pagerduty.com
  if (parsed.protocol === 'https:' && PAGERDUTY_EVENTS_HOSTS.includes(host)) {
    return WebhookPayloadFormat.PAGERDUTY;
  }
  // Teams Workflows ("When a Teams webhook request is received") and legacy incoming webhooks
  if (
    (host.endsWith('.logic.azure.com') || host.endsWith('.api.powerplatform.com')) &&
    path.includes('/workflows/')
  ) {
    return WebhookPayloadFormat.TEAMS;
  }
  if (host.endsWith('.webhook.office.com')) return WebhookPayloadFormat.TEAMS;
  if (host === 'chat.googleapis.com' && path.startsWith('/v1/spaces/')) {
    return WebhookPayloadFormat.GOOGLE_CHAT;
  }
  return undefined;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  eventType: WebhookEventType;
  payload: WebhookPayload;
  status: DeliveryStatus;
  statusCode?: number;
  responseBody?: string;
  attempts: number;
  nextRetryAt?: number;
  connectionId?: string;
  createdAt: number;
  completedAt?: number;
  durationMs?: number;
}

// Instance info used across all webhook events
export interface WebhookInstanceInfo {
  host: string;
  port: number;
  connectionId?: string;
}

export interface WebhookPayload {
  id?: string;
  event: WebhookEventType;
  timestamp: number;
  instance?: WebhookInstanceInfo;
  data: Record<string, any>;
}

// ============================================================================
// Webhook Events Service Interfaces (for OCV dynamic imports)
// These interfaces allow open source code to safely type proprietary services
// ============================================================================

/**
 * Per-command detail included in latency.regression.detected payloads.
 * All latencies are microseconds (from INFO latencystats t-digests).
 */
export interface LatencyRegressionCommand {
  command: string;
  baselineP99Us: number;
  currentP99Us: number;
  degradationFactor: number;
  callsPerMin: number;
}

export interface ReplicationDivergenceData {
  replica: string;
  level: 'warning' | 'critical';
  reason: 'growth' | 'ceiling' | 'not_catching_up' | 'not_applying' | 'not_acking';
  gapBytes: number;
  secondsBehind: number | null;
  bytesPerSec: number | null;
  slopeBytesPerWindow: number;
  windowCount: number;
  correlatedSignals: string[];
  replicaView: ReplicationReplicaView | null;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

export interface ReplicationReplicaView {
  gapBytes: number;
  linkStatus: string | null;
  applyBacklogBytes: number | null;
}

export interface ReplicationRecoveredData {
  replica: string;
  reason: 'caught_up' | 'resolved_after_restart';
  gapBytes: number | null;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

/**
 * Payload for latency.regression.detected (see valkey/valkey#3527).
 */
export interface LatencyRegressionDetectedData {
  kind: 'upgrade_regression' | 'sustained_degradation';
  previousVersion?: string;
  currentVersion: string;
  commands: LatencyRegressionCommand[];
  topologyRefreshCorrelated: boolean;
  /**
   * 'interval': P99s from LATENCY HISTOGRAM deltas, pooled per command until a sample holds at
   * least 1000 calls. 'cumulative': INFO latencystats values since server start (no usable
   * histogram data). Defaults to 'cumulative'.
   */
  basis?: 'interval' | 'cumulative';
  /** Current value of prefetch-batch-max-size on Valkey 9+, null if unreadable. */
  prefetchBatchMaxSize?: number | null;
  runbook: string[];
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
}

export interface RetryAmplificationContributorData {
  key: string;
  keyKind: 'name' | 'user' | 'ip';
  commandRateGrowth: number | null;
  newConnections: number;
  connections: number;
}

export interface RetryAmplificationDetectedData {
  level: 'warning' | 'critical';
  trigger: 'latency' | 'errors' | 'churn';
  windows: number;
  loadRatio: number;
  pattern: 'rising' | 'step';
  correlation: number | null;
  topContributors: RetryAmplificationContributorData[] | null;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

export interface PlacementActionStartedData {
  actionId: string;
  kind: PlacementActionKind;
  mode: PlacementMode;
  approvedBy: PlacementApprover['source'] | null;
  sourceShardId: string;
  moves: Array<{ targetShardId: string; targetAddr: string; slots: number }>;
  slots: number;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

export interface PlacementActionProposedData {
  actionId: string;
  sourceShardId: string;
  moves: Array<{ targetShardId: string; targetAddr: string; slots: number }>;
  slots: number;
  message: string;
  expiresAt: number;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
}

export interface PlacementActionCompletedData {
  actionId: string;
  kind: PlacementActionKind;
  state: 'succeeded' | 'ineffective' | 'inconclusive';
  verdict: PlacementVerdictKind;
  projectedDrop: number | null;
  actualDrop: number | null;
  windowMinutes: number | null;
  worse: PlacementWorseNode[];
  redirects?: PlacementRedirectNode[];
  sourceShardId: string;
  moves: Array<{ targetShardId: string; targetAddr: string; slots: number }>;
  slots: number;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

export interface PlacementActionRolledBackData {
  actionId: string;
  rollbackActionId: string | null;
  state: 'rolled_back' | 'rollback_failed' | 'rollback_blocked' | 'aborted';
  trigger: 'verdict' | 'admin' | 'guard';
  worse: PlacementWorseNode[];
  sourceShardId: string;
  /**
   * For a guard stop of a move that raised its placement_action event, every step
   * in order with the `state` it ended in (and the job's `message`, if any), as in
   * placement.action.stopped. Otherwise the ranges moved, without a state.
   */
  moves: Array<{
    targetShardId: string;
    targetAddr: string;
    slots: number;
    state?: PlacementStepState;
    message?: string;
  }>;
  slots: number;
  /** Set with the step states: the slots of the steps that finished. */
  slotsMoved?: number;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

/**
 * A slot move that raised its placement_action event (so sent at least one step)
 * and then ended without finishing every step: a step failed, the server refused
 * a later step or the connection was removed (`failed`), an admin cancelled it
 * (`aborted`), or it ran out of time (`expired`). A guard abort sends
 * `placement.action.rolled_back` with `trigger: 'guard'` and the same steps
 * instead. `slotsMoved`
 * sums the steps that finished.
 */
export interface PlacementActionStoppedData {
  actionId: string;
  kind: PlacementActionKind;
  mode: PlacementMode;
  approvedBy: PlacementApprover['source'] | null;
  state: 'failed' | 'aborted' | 'expired';
  reason: string | null;
  sourceShardId: string;
  moves: Array<{
    targetShardId: string;
    targetAddr: string;
    slots: number;
    state: PlacementStepState;
    message?: string;
  }>;
  slots: number;
  slotsMoved: number;
  message: string;
  startedAt: number | null;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
  node?: ServedClusterNodeRef;
}

export interface PlacementModeChangedData {
  connectionId: string;
  from: PlacementMode;
  to: PlacementMode;
  reason: PlacementModeChangeReason;
  actor: { via: string; userId: string; email: string | null };
  detail: string | null;
  timestamp: number;
  instance: WebhookInstanceInfo;
}

// The monitor dropped a kind of action from Auto to Approve on a connection.
export interface ActionAutoDroppedData {
  connectionId: string;
  kind: string;
  reason: 'circuit_breaker' | 'unsupported';
  detail: string;
  // The kind and the reason in words, for chat formatters.
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
}

/**
 * PRO tier webhook events service interface
 * Implemented by proprietary/webhook-pro/webhook-events-pro.service.ts
 */
export interface IWebhookEventsProService {
  isEnabled(): boolean;
  dispatchSlowlogThreshold(data: {
    /** New slow log entries in the last `windowSeconds`, without BetterDB's own. */
    slowlogCount: number;
    windowSeconds: number;
    threshold: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchReplicationLag(data: {
    lagSeconds: number;
    threshold: number;
    masterLinkStatus: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId: string;
  }): Promise<void>;

  clearReplicationLag(connectionId: string): void;

  observeReplication(
    connectionId: string,
    replication: Record<string, string | undefined> | undefined,
    instance: WebhookInstanceInfo,
  ): void;

  forgetReplication(connectionId: string): void;

  endReplicationStall(connectionId: string, replica: string): void;

  dispatchClusterFailover(data: {
    clusterState: string;
    previousState?: string;
    /**
     * What tripped the detection. A clean failover leaves cluster_state
     * unchanged, so the consumer needs this to know what happened.
     */
    reasons?: string[];
    /**
     * Which nodes moved and how. Empty for a state-only or slot-failure
     * trigger; a consumer paging on a clean failover needs it to know what
     * actually changed.
     */
    changedNodes?: Array<{ nodeId: string; reason: string; from: string; to: string }>;
    slotsAssigned: number;
    slotsFailed: number;
    knownNodes: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
    alsoScopedTo?: ReadonlyArray<{ connectionId: string; instance: WebhookInstanceInfo }>;
  }): Promise<void>;

  /**
   * A node the cluster has already demoted is still answering as a master and
   * still taking writes. Separate from cluster.failover because the severity
   * and the runbook differ: the failover already happened, and this is the
   * window in which writes are being accepted and then lost.
   */
  dispatchClusterDemotedWrites(data: {
    nodeId: string;
    nodeAddress: string;
    /** How long the node has been disagreeing with the cluster about its role. */
    disagreementMs: number;
    /** Milliseconds since the failover that demoted it. */
    demotedForMs: number;
    opsPerSec: number;
    /**
     * Write-command calls counted on the node since it began disagreeing about
     * its role. Absent when nothing could be counted — the node exposes no
     * commandstats, or its counter was reset — in which case opsPerSec is the
     * only traffic evidence and the writes are inferred, not counted.
     */
    writeCallsDelta?: number;
    /**
     * `critical` when writes were counted, `warning` when the alert rests on
     * `opsPerSec` alone — that total includes reads, so the traffic may have
     * cost nothing and does not warrant a page.
     */
    severity: 'critical' | 'warning';
    message: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchClusterBusCorruption(data: {
    crcMismatchTotal: number;
    crcMismatchDelta: number;
    knownNodes: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchFailoverStarted(data: {
    previousRole: string;
    newRole: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
    node?: ServedClusterNodeRef;
  }): Promise<void>;

  dispatchFailoverCompleted(data: {
    previousRole: string;
    newRole: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
    node?: ServedClusterNodeRef;
  }): Promise<void>;

  dispatchDataLossDetected(data: {
    kind: 'primary_restarted_empty' | 'replica_wiped';
    previousKeys: number;
    currentKeys: number;
    previousReplid: string;
    newReplid: string;
    connectedSlaves: number;
    role: string;
    message: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
    node?: ServedClusterNodeRef;
  }): Promise<void>;

  dispatchLatencyRegressionDetected(data: LatencyRegressionDetectedData): Promise<void>;

  dispatchRetryAmplificationDetected(data: RetryAmplificationDetectedData): Promise<void>;

  dispatchPlacementActionStarted(data: PlacementActionStartedData): Promise<void>;

  dispatchPlacementActionProposed(data: PlacementActionProposedData): Promise<void>;

  dispatchPlacementActionCompleted(data: PlacementActionCompletedData): Promise<void>;

  dispatchPlacementActionRolledBack(data: PlacementActionRolledBackData): Promise<void>;

  dispatchPlacementActionStopped(data: PlacementActionStoppedData): Promise<void>;

  dispatchPlacementModeChanged(data: PlacementModeChangedData): Promise<void>;

  dispatchActionAutoDropped(data: ActionAutoDroppedData): Promise<void>;

  dispatchScaleRecommended(data: ScaleRecommendationWebhookData): Promise<void>;

  dispatchScaleRecommendationCleared(data: ScaleRecommendationClearedWebhookData): Promise<void>;

  dispatchReplicationDivergence(data: ReplicationDivergenceData): Promise<void>;

  dispatchReplicationRecovered(data: ReplicationRecoveredData): Promise<void>;

  dispatchAnomalyDetected(data: {
    anomalyId: string;
    metricType: string;
    severity: string;
    value: number;
    baseline: number;
    threshold: number;
    message: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchLatencySpike(data: {
    currentLatency: number;
    baseline: number;
    threshold: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchConnectionSpike(data: {
    currentConnections: number;
    baseline: number;
    threshold: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchMetricForecastLimit(data: {
    event: WebhookEventType;
    metricKind: MetricKind;
    currentValue: number;
    ceiling: number | null;
    timeToLimitMs: number;
    threshold: number;
    growthRate: number;
    timestamp: number;
    instance?: { host: string; port: number };
    connectionId: string;
  }): Promise<void>;

  dispatchScalingReadinessLow(data: ScalingReadinessLowData): Promise<void>;

  dispatchKvCacheHitRateLow(data: KvCacheHitRateLowData): Promise<void>;

  dispatchKvCacheEvictionRisk(data: KvCacheEvictionRiskData): Promise<void>;

  dispatchInferenceSlaBreach(data: {
    indexName: string;
    currentP99Us: number;
    thresholdUs: number;
    windowMs: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchCveCriticalDetected(data: CveCriticalDetectedData): Promise<boolean>;
}

/**
 * Shared CVE webhook finding summary (top 3 to keep payload bounded).
 * Single source of truth lives in types/cve as CveWebhookFindingSummary.
 */
export type CveWebhookFinding = CveWebhookFindingSummary;

/**
 * Payload for cve.critical_detected (Pro).
 * Dispatched only when new critical findings appear vs the previous scan.
 */
export interface CveCriticalDetectedData {
  criticalCount: number;
  kevCount: number;
  fingerprint: string;
  datasetVersion: string;
  topFindings: CveWebhookFinding[];
  drift: boolean;
  partial: boolean;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
}

/**
 * Payload for cve.kev_detected (Enterprise).
 * Dispatched only when new KEV-exploited findings appear vs the previous scan,
 * even when severity is below critical.
 */
export interface CveKevDetectedData {
  kevCount: number;
  criticalCount: number;
  fingerprint: string;
  datasetVersion: string;
  topFindings: CveWebhookFinding[];
  drift: boolean;
  partial: boolean;
  message: string;
  timestamp: number;
  instance: WebhookInstanceInfo;
  connectionId?: string;
}

/**
 * ENTERPRISE tier webhook events service interface
 * Implemented by proprietary/webhook-pro/webhook-events-enterprise.service.ts
 */
export interface IWebhookEventsEnterpriseService {
  isEnabled(): boolean;
  dispatchComplianceAlert(data: {
    complianceType: string;
    severity: string;
    memoryUsedPercent?: number;
    maxmemoryPolicy?: string;
    message: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<boolean>;

  dispatchAuditPolicyViolation(data: {
    username: string;
    clientInfo: string;
    violationType: 'command' | 'key';
    violatedCommand?: string;
    violatedKey?: string;
    count: number;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchAclViolation(data: {
    username: string;
    command: string;
    key?: string;
    reason: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchAclModified(data: {
    modifiedBy?: string;
    changeType: 'user_added' | 'user_removed' | 'user_updated' | 'permissions_changed';
    affectedUser?: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchConfigChanged(data: {
    configKey: string;
    oldValue?: string;
    newValue: string;
    modifiedBy?: string;
    timestamp: number;
    instance: WebhookInstanceInfo;
    connectionId?: string;
  }): Promise<void>;

  dispatchCveKevDetected(data: CveKevDetectedData): Promise<boolean>;
}
