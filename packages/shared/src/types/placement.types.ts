import type { ActorVia } from './workspace';

export type PlacementMode = 'observe' | 'recommend' | 'approve' | 'auto';

export const PLACEMENT_MODES: readonly PlacementMode[] = ['observe', 'recommend', 'approve', 'auto'];

export const PLACEMENT_DEFAULT_MODE: PlacementMode = 'observe';

export interface PlacementMaintenanceWindow {
  days: number[];
  start: string;
  durationMinutes: number;
}

export interface PlacementSettings {
  triggerRatio: number;
  maxCpuShare: number | null;
  maxNetworkShare: number | null;
  nodeCpuLimitUsecPerSecond: number;
  resolveRatio: number;
  sustainMinutes: number;
  slotCooldownDays: number;
  noReturnDays: number;
  maxMigrationsPerHour: number;
  maxBytesPerHour: number;
  maintenanceWindows: PlacementMaintenanceWindow[];
  excludedShardIds: string[];
  excludedSlots: number[];
  abortLatencyMs: number;
  verifyMinutes: number;
  verifyTolerance: number;
  autoRollback: boolean;
}

export const DEFAULT_PLACEMENT_SETTINGS: Readonly<PlacementSettings> = Object.freeze({
  triggerRatio: 2,
  maxCpuShare: null,
  maxNetworkShare: null,
  nodeCpuLimitUsecPerSecond: 800_000,
  resolveRatio: 1.25,
  sustainMinutes: 30,
  slotCooldownDays: 7,
  noReturnDays: 7,
  maxMigrationsPerHour: 4,
  maxBytesPerHour: 2 * 1024 ** 3,
  maintenanceWindows: Object.freeze([]) as unknown as PlacementMaintenanceWindow[],
  excludedShardIds: Object.freeze([]) as unknown as string[],
  excludedSlots: Object.freeze([]) as unknown as number[],
  abortLatencyMs: 50,
  verifyMinutes: 10,
  verifyTolerance: 0.5,
  autoRollback: true,
});

export const PLACEMENT_LATENCY_FLOOR_MS = 50;

export const PLACEMENT_PING_TIMEOUT_MS = 900;

export function placementLatencyLimitMs(settings: Pick<PlacementSettings, 'abortLatencyMs'>): number {
  return Math.max(PLACEMENT_LATENCY_FLOOR_MS, settings.abortLatencyMs);
}

export const PLACEMENT_RESOLVE_RATIO_CAP = 1.5;

export const PLACEMENT_NODE_CPU_KEEP_MS = 60 * 60_000;

export const PLACEMENT_MOVE_SETTLE_MS = 60_000;

export const PLACEMENT_VERIFY_MAX_MINUTES =
  (PLACEMENT_NODE_CPU_KEEP_MS - PLACEMENT_MOVE_SETTLE_MS) / 60_000;

export function placementVerifyMinutes(settings: Pick<PlacementSettings, 'verifyMinutes'>): number {
  return Math.min(settings.verifyMinutes, PLACEMENT_VERIFY_MAX_MINUTES);
}

export function defaultPlacementSettings(): PlacementSettings {
  return {
    ...DEFAULT_PLACEMENT_SETTINGS,
    maintenanceWindows: [],
    excludedShardIds: [],
    excludedSlots: [],
  };
}

export interface PlacementPolicyInvalid {
  problems: string[];
  exclusionsReadable: boolean;
}

export interface PlacementPolicy {
  connectionId: string;
  mode: PlacementMode;
  settings: PlacementSettings;
  version: number;
  updatedAt: number;
  invalid?: PlacementPolicyInvalid;
  pausedAt?: number;
  autoOptIn?: PlacementAutoOptIn;
  autoDrop?: PlacementAutoDrop;
}

export interface PlacementAutoDrop {
  reason: PlacementModeChangeReason;
  detail: string;
  at: number;
}

export interface PlacementAutoDropWrite {
  connectionId: string;
  optInAt: number;
  version?: number;
  drop: PlacementAutoDrop;
  updatedAt: number;
}

export interface PlacementAutoOptIn {
  userId: string;
  email: string | null;
  at: number;
  policyVersion: number;
  host: string;
  port: number;
}

export const PLACEMENT_MODE_CHANGE_REASONS = [
  'admin',
  'unsupported',
  'circuit_breaker',
  'policy_loosened',
  'paused',
  'foreign_job',
] as const;

export type PlacementModeChangeReason = (typeof PLACEMENT_MODE_CHANGE_REASONS)[number];

export interface PlacementModeWrite
  extends Pick<PlacementPolicy, 'connectionId' | 'mode' | 'updatedAt'> {
  autoOptIn?: PlacementAutoOptIn | null;
}

export interface PlacementModeSaved {
  policy: PlacementPolicy;
  replacedMode: PlacementMode | null;
}

export interface PlacementAutoPauseWrite {
  connectionId: string;
  pausedAt: number;
  updatedAt: number;
}

export interface PlacementPauseWrite {
  connectionId: string;
  pausedAt: number | null;
  updatedAt: number;
  modeIfNew: PlacementMode;
}

export interface PlacementPauseSaved {
  policy: PlacementPolicy;
  replacedPausedAt: number | null;
}

export interface PlacementSettingsWrite {
  connectionId: string;
  settings: PlacementSettings;
  updatedAt: number;
  modeIfNew: PlacementMode;
  autoOptInAt?: number | null;
}

export type PlacementSupportReason =
  | 'not_connected'
  | 'not_cluster'
  | 'provider_managed'
  | 'per_node_connections'
  | 'slot_stats_off'
  | 'not_dialed'
  | 'server_version'
  | 'copy_only'
  | 'command_unavailable'
  | 'module_unsupported'
  | 'acl'
  | 'flag_off'
  | 'memory_storage'
  | 'no_sign_in'
  | 'tier'
  | 'auto_flag_off'
  | 'host_changed';

export interface PlacementSupportIssue {
  reason: PlacementSupportReason;
  detail: string;
  provider?: string;
  unread?: boolean;
}

export interface PlacementModeSupport {
  available: boolean;
  blockedBy: PlacementSupportReason | null;
}

export interface PlacementSupport {
  issues: PlacementSupportIssue[];
  modes: Record<PlacementMode, PlacementModeSupport>;
}

export interface PlacementShardBalance {
  shardId: string;
  address: string;
  slotCount: number;
  cpuUsecPerSecond: number;
  cpuShare: number | null;
  networkShare: number | null;
  ratio: number | null;
  overTrigger: boolean;
  sustainCpuUsecPerSecond: number;
  sustainRatio: number | null;
  baselineRatio: number | null;
  trigger: PlacementTriggerState;
  warmUntil: number | null;
  autoWarmUntil: number | null;
}

export type PlacementTriggerState = 'over' | 'under' | 'short_history';

export interface PlacementTriggerRead {
  state: PlacementTriggerState;
  overShare: number;
  coveredMs: number;
  firedAt: number | null;
  warmUntil: number | null;
  autoWarmUntil: number | null;
}

export interface PlacementBalance {
  sampledAt: number;
  settling: boolean;
  medianCpuUsecPerSecond: number;
  triggerRatio: number;
  resolveRatio: number;
  shards: PlacementShardBalance[];
}

export const PLACEMENT_SETTABLE_MODES: readonly PlacementMode[] = [
  'observe',
  'recommend',
  'approve',
  'auto',
];

export interface PlacementStatus {
  connectionId: string;
  connectionName: string;
  mode: PlacementMode;
  effectiveMode: PlacementMode;
  selectableModes: PlacementMode[];
  support: PlacementSupport;
  balance: PlacementBalance | null;
  settings: PlacementSettings;
  policyVersion: number;
  policyInvalid: PlacementPolicyInvalid | null;
  pausedAt: number | null;
  autoOptIn: PlacementAutoOptIn | null;
  autoDrop: PlacementAutoDrop | null;
  recommendations: PlacementRecommendation[];
}

export type PlacementAutoHoldReason =
  | 'busy'
  | 'warming'
  | 'unavailable'
  | 'no_room'
  | 'churn'
  | 'gate'
  | 'stopped';

export interface PlacementAutoHold {
  reason: PlacementAutoHoldReason;
  detail: string;
  until: number | null;
  at: number;
}

export interface PlacementRecommendation {
  sourceShardId: string;
  targetShardIds: string[];
  gate: PlacementGateResult;
  execution: { available: boolean; blockedBy?: string };
  autoHold?: PlacementAutoHold | null;
}

export type PlacementBlockerKind =
  | 'unhealthy_node'
  | 'migration_running'
  | 'cluster_state'
  | 'topology_divergence'
  | 'slot_migration_stuck'
  | 'orphaned_slot_keys'
  | 'ghost_membership'
  | 'budget'
  | 'export_buffer'
  | 'export_buffer_estimate'
  | 'export_buffer_warming'
  | 'export_buffer_unmeasured'
  | 'paused'
  | 'mode'
  | 'unsupported'
  | 'failover'
  | 'fork'
  | 'replication_divergence'
  | 'latency'
  | 'target_memory'
  | 'incident'
  | 'excluded'
  | 'cooldown'
  | 'no_return'
  | 'quarantined'
  | 'stale_clients'
  | 'outside_window'
  | 'coverage'
  | 'incident_history'
  | 'unknown';

export type PlacementBlockerScope = 'cluster' | 'source' | 'target';

export interface PlacementBlocker {
  kind: PlacementBlockerKind;
  scope: PlacementBlockerScope;
  nodeId?: string;
  detail: string;
}

export interface PlacementGateResult {
  allowed: boolean;
  blockers: PlacementBlocker[];
  warnings: PlacementBlocker[];
}

export type PlacementGatePurpose = 'approve' | 'auto' | 'rollback';
export interface PlacementPolicySaved extends PlacementStatus {
  exclusionsExpanded: boolean;
  exclusionsExpandProblem: string | null;
}

export type PlacementActionKind = 'spread' | 'rollback';

export type PlacementActionState =
  | 'proposed'
  | 'approved'
  | 'running'
  | 'verifying'
  | 'succeeded'
  | 'ineffective'
  | 'inconclusive'
  | 'rejected'
  | 'expired'
  | 'aborted'
  | 'aborted_pending'
  | 'failed'
  | 'rolling_back'
  | 'rolled_back'
  | 'rollback_blocked'
  | 'rollback_failed';

export const PLACEMENT_OPEN_STATES: readonly PlacementActionState[] = [
  'proposed',
  'approved',
  'running',
  'verifying',
  'rolling_back',
  'aborted_pending',
];

export const PLACEMENT_TERMINAL_STATES: readonly PlacementActionState[] = [
  'succeeded',
  'ineffective',
  'inconclusive',
  'rejected',
  'expired',
  'aborted',
  'failed',
  'rolled_back',
  'rollback_blocked',
  'rollback_failed',
];

export type PlacementStepState =
  | 'planned'
  | 'sending'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled';

export type PlacementProposalEndedReason =
  | 'no_plan'
  | 'slots_moved'
  | 'source_unhealthy'
  | 'target_unhealthy'
  | 'policy_excludes';

export const PLACEMENT_PROPOSAL_TTL_MS = 30 * 60_000;

export const PLACEMENT_PROPOSAL_ENDED: Readonly<Record<PlacementProposalEndedReason, string>> = {
  no_plan: 'The hot shard has no plan any more, so this proposal ended.',
  slots_moved: 'The hot shard no longer owns these slots, so this proposal ended.',
  source_unhealthy: 'The hot shard is not a healthy primary now, so this proposal ended.',
  target_unhealthy: 'A target shard is not a healthy primary now, so this proposal ended.',
  policy_excludes:
    'The placement policy now excludes a shard or a slot of this proposal, so it ended.',
};

export interface PlacementApprover {
  source: 'ui' | 'mcp' | 'system';
  userId: string;
  email: string | null;
  via: ActorVia;
  tokenId: string | null;
}

export type PlacementVerdictKind = 'pass' | 'ineffective' | 'worse' | 'inconclusive';

export interface PlacementWorseNode {
  nodeId: string;
  rule: 'node_cpu_limit' | 'trigger_ratio' | 'ping';
  value: number;
  limit: number;
  failed?: boolean;
}

export interface PlacementCarried {
  stepIndex: number;
  slotCpuBefore: number;
  slotCpuNow: number | null;
}

export interface PlacementRedirectNode {
  nodeId: string;
  /** MOVED replies per second above the node's own rate before the move (median over the window). */
  movedPerSecond: number;
  /** null when the node was not read before the move: movedPerSecond is then its whole rate, and the row is never sustained. */
  beforePerSecond: number | null;
  commandsPerSecond: number;
  /** movedPerSecond / (movedPerSecond + beforePerSecond + commandsPerSecond). */
  shareOfRequests: number;
  /** null without two reads in a row of the node inside the last third of the window. */
  lastThirdPerSecond: number | null;
  /** Still at least the floor at the end of the window and not falling: the clients did not follow the move. */
  sustained: boolean;
}

export interface PlacementVerdict {
  verdict: PlacementVerdictKind;
  projectedDrop: number;
  actualDrop: number | null;
  nodeRatioBefore: number;
  projectedNodeRatio: number;
  measuredNodeRatio: number | null;
  worse: PlacementWorseNode[];
  carried: PlacementCarried[];
  reason?: 'no_samples' | 'cluster_moved' | 'node_unlisted';
  windowMinutes?: number;
  redirects?: PlacementRedirectNode[];
  explanation?: 'stale_slot_maps';
}

export interface PlacementGateDecision {
  at: number;
  stepIndex: number | null;
  result: PlacementGateResult;
  givenBack?: true;
  tripped?: true;
}

export interface PlacementAction {
  id: string;
  connectionId: string;
  clusterNodes: string[];
  kind: PlacementActionKind;
  state: PlacementActionState;
  modeAtCreation: PlacementMode;
  plan: unknown;
  settingsSnapshot: PlacementSettings;
  policyVersion: number;
  gateDecisions: PlacementGateDecision[];
  approvedBy: PlacementApprover | null;
  proposedBy: string | null;
  loadBefore: unknown | null;
  loadProjected: unknown | null;
  loadMeasured: unknown | null;
  verdict: unknown | null;
  sourceShardId: string;
  rollbackOf: string | null;
  rolledBackBy: string | null;
  createdAt: number;
  approvedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  verifiedAt: number | null;
  anomalyEventIds: string[];
  message: string | null;
}

export interface PlacementActionView extends PlacementAction {
  gate?: PlacementGateResult;
}

export interface PlacementStepJob {
  jobName?: string;
  state: string;
  phase?: string;
  message?: string;
  finishedSeenAt?: number;
  unreadSince?: number;
  /** Highest slot export buffer seen on the source while the step ran, in bytes. */
  exportPeakBytes?: number;
  /** client_output_buffer_limit_disconnections on the source when the step was first seen running. */
  exportDisconnectsBefore?: number;
  /** The latest time the snapshot had not started: the send, or the start of a read that saw an earlier phase. */
  snapshotStartAfter?: number;
  /** `snapshotStartAfter` as it was when a follow first saw `snapshotting`. */
  snapshotStartedAt?: number;
  /** When a follow first saw the export past `snapshotting`. */
  snapshotEndedAt?: number;
  /** From `snapshotStartedAt` to `snapshotEndedAt`. */
  snapshotMs?: number;
  /** The start or the end of the snapshot was not seen, so it is not timed. */
  snapshotUntimed?: true;
  /** The disconnect counter as first read after the step failed; later reads are not used. */
  exportDisconnectsAfter?: number;
  /** When the failed step was first checked for an export buffer overrun. */
  exportFailureSeenAt?: number;
  /**
   * Set on a failed step whose export link was closed for passing its buffer limit. `unconfirmed`
   * when the counter rose but the buffer was not seen near a limit, which holds nothing.
   */
  exportOverrun?: {
    evidence: 'counter' | 'peak' | 'unconfirmed';
    hardBytes: number | null;
    softBytes?: number | null;
    softSeconds?: number | null;
    peakBytes: number | null;
  };
  /** Set once a failed step was checked for an export buffer overrun, whether or not it found one. */
  exportChecked?: true;
}

export interface PlacementStep {
  actionId: string;
  index: number;
  state: PlacementStepState;
  sourceNodeId: string;
  targetNodeId: string;
  targetShardId: string;
  targetAddr: string;
  ranges: [number, number][];
  jobsBefore: string[] | null;
  job: PlacementStepJob | null;
  cancelRequestedAt: number | null;
  cancelAcceptedAt: number | null;
  cancelMaybeSentAt: number | null;
  failedBeforeCancel: string[] | null;
  bytesEstimated: number;
  keysMoved: number;
  slotsMoved: number;
  slotCpuBefore: number;
  sendingAt: number | null;
  claimOrder: number | null;
  startedAt: number | null;
  endedAt: number | null;
}

export interface PlacementActionListParams {
  states?: PlacementActionState[];
  startedOnly?: boolean;
  verifiedFrom?: number;
  endedFrom?: number;
  openOrEndedFrom?: number;
  from?: number;
  to?: number;
  cursor?: string;
  limit?: number;
}

export interface PlacementActionPage {
  items: PlacementAction[];
  nextCursor: string | null;
}

export interface PlacementActionViewPage {
  items: PlacementActionView[];
  nextCursor: string | null;
}

export type PlacementActionPatch = Partial<
  Omit<PlacementAction, 'id' | 'connectionId' | 'proposedBy'>
> & {
  state: PlacementActionState;
};

export type PlacementStepPatch = Partial<
  Omit<PlacementStep, 'actionId' | 'index' | 'sourceNodeId' | 'targetNodeId'>
>;

export type PlacementStepClaim = Pick<PlacementStep, 'jobsBefore' | 'sendingAt'> & {
  requireAuto?: boolean;
};

export type PlacementStepClaimHeld = Pick<PlacementStep, 'claimOrder' | 'sendingAt'>;

export interface PlacementStepRead extends PlacementStep {
  sourceShardId: string;
}
