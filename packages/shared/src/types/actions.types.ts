import type { ActorVia } from './workspace';
import type { PlacementMode } from './placement.types';
import type { OperatorConfigPayload, OperatorPatchRecord } from './operator-drift.types';

export type ActionMode = PlacementMode;

export type NativeActionKind =
  | 'migration_cancel'
  | 'config_set'
  | 'node_forget'
  | 'config_tune'
  | 'slot_state_reset'
  | 'primary_demote'
  | 'bgsave_retry'
  | 'operator_config';
export type ActionKind = NativeActionKind | 'slot_move';

export const NATIVE_ACTION_KINDS: readonly NativeActionKind[] = [
  'migration_cancel',
  'config_set',
  'node_forget',
  'config_tune',
  'slot_state_reset',
  'primary_demote',
  'bgsave_retry',
  'operator_config',
];
export const ACTION_KINDS: readonly ActionKind[] = [
  'slot_move',
  'migration_cancel',
  'config_set',
  'node_forget',
  'config_tune',
  'slot_state_reset',
  'primary_demote',
  'bgsave_retry',
  'operator_config',
];

export const ACTION_MODES: readonly ActionMode[] = ['observe', 'recommend', 'approve', 'auto'];
export const ACTION_DEFAULT_MODE: ActionMode = 'recommend';
export const ACTION_SETTABLE_MODES: readonly ActionMode[] = [
  'observe',
  'recommend',
  'approve',
  'auto',
];

export type ActionState =
  | 'proposed'
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'expired'
  | 'blocked';

export const ACTION_OPEN_STATES: readonly ActionState[] = ['proposed', 'approved', 'running'];
export const ACTION_TERMINAL_STATES: readonly ActionState[] = [
  'succeeded',
  'failed',
  'rejected',
  'expired',
  'blocked',
];

export type ActionBlockerKind =
  | 'mode'
  | 'unsupported'
  | 'stale'
  | 'node_locked'
  | 'placement_open'
  | 'unhealthy_node'
  | 'cluster_state'
  | 'other_jobs'
  | 'unknown';

export interface ActionBlocker {
  kind: ActionBlockerKind;
  nodeId?: string;
  detail: string;
}

export interface ActionGateResult {
  allowed: boolean;
  blockers: ActionBlocker[];
  warnings: ActionBlocker[];
  checkedAt: number;
}

export type ActionSupportReason =
  | 'not_connected'
  | 'not_cluster'
  | 'provider_managed'
  | 'server_version'
  | 'command_unavailable'
  | 'acl'
  | 'flag_off'
  | 'memory_storage'
  | 'no_sign_in'
  | 'agent_connection'
  | 'raft'
  | 'needs_node_access'
  // Auto for native kinds is off on this install, or the licence does not include it.
  | 'auto_flag_off'
  | 'tier'
  // Auto needs sign-in, even for a kind an install without sign-in may approve.
  | 'auto_no_sign_in'
  // Auto was turned on for another address than the one this connection points at now.
  | 'host_changed'
  | 'not_operator_managed';

export interface ActionSupportIssue {
  reason: ActionSupportReason;
  detail: string;
}

export interface ActionKindSupport {
  issues: ActionSupportIssue[];
  maxMode: ActionMode;
}

export interface ActionApprover {
  source: 'ui' | 'system';
  userId: string;
  email: string | null;
  via: ActorVia;
  tokenId: string | null;
}

export interface ActionCommand {
  nodeId: string;
  address: string;
  command: string;
}

export type ActionNodeStatus = 'done' | 'skipped' | 'failed' | 'not_sent' | 'maybe_sent';

export interface ActionNodeResult {
  nodeId: string;
  address: string;
  status: ActionNodeStatus;
  message: string | null;
  before: string | null;
  after: string | null;
  at: number;
  // Config kinds: whether the node's config file was written (CONFIG REWRITE replied) after
  // its value was set. Absent on results recorded before this was kept.
  written?: boolean;
}

export interface ActionResult {
  nodes: ActionNodeResult[];
  verified: boolean;
  warnings: string[];
  /** An operator_config action that patched the custom resource. */
  operatorPatch?: OperatorPatchRecord;
}

export interface MigrationCancelPayload {
  sourceNodeId: string;
  sourceAddress: string;
  jobNames: string[];
  slotRanges: [number, number][];
}

export type ConfigSetSource = 'hazard' | 'drift';

export interface ConfigSetPayload {
  source: ConfigSetSource;
  hazardId?: string;
  parameter: string;
  target: string;
  persist: boolean;
  nodes: { nodeId: string; address: string; current: string | null }[];
  // For a drift fix: the nodes that held the target when it was proposed.
  agreeing?: { nodeId: string; address: string }[];
  targets?: Record<string, string>;
  // A revert: per node, whether the action it undoes wrote that node's config file.
  undoneWritten?: Record<string, boolean>;
}

// A node id that other nodes still list as failed after a node was replaced at its address.
export interface NodeForgetPayload {
  ghostId: string;
  // Every ghost id on the cluster when this was proposed. Their entries carry the address of
  // the live node there, so none of them is ever dialled.
  ghostIds: string[];
  endpoint: string;
  liveId: string;
  // The nodes that listed the ghost id when this was proposed.
  nodes: { nodeId: string; address: string }[];
}

export interface ActionIgnore {
  connectionId: string;
  kind: NativeActionKind;
  key: string;
  createdAt: number;
  createdBy: string | null;
}

export interface ActionIgnoreView extends ActionIgnore {
  label: string;
}

// A limit a detector names, raised to a value BetterDB works out from a fixed formula and set
// on every node of the cluster. Values are stored as the server reports them (bytes).
export type ConfigTuneId =
  | 'cob_replica'
  | 'commandlog_reply'
  | 'maxclients'
  | 'repl_backlog'
  | 'activedefrag';

export interface ConfigTunePayload {
  tuneId: ConfigTuneId;
  parameter: string;
  target: string;
  persist: boolean;
  nodes: { nodeId: string; address: string; current: string | null }[];
  // The numbers the proposal was worked out from, shown with it.
  evidence: Record<string, number>;
  targets?: Record<string, string>;
  undoneWritten?: Record<string, boolean>;
}

// Slots a replica still reports as migrating or importing on its own line, after the move.
export interface SlotStateResetPayload {
  replicaId: string;
  replicaAddress: string;
  primaryId: string;
  // Where the commands go: a replica refuses CLUSTER SETSLOT, its primary passes it on.
  primaryAddress: string;
  slots: number[];
}

// A primary that owns no slots, in the same shard as the primary that owns its slots
// (valkey#2261), made a replica of that primary.
export interface PrimaryDemotePayload {
  nodeId: string;
  address: string;
  ownerId: string;
  ownerAddress: string;
  shardId: string;
  nodeEpoch: number;
  ownerEpoch: number;
}

// A primary whose last snapshot failed and that refuses writes for it, or a replica of it whose
// snapshot failed too, sent one BGSAVE.
export interface BgsaveRetryPayload {
  address: string;
  // INFO server run_id when proposed: a restarted node, or another node at the address, is
  // not the one judged.
  runId: string;
  // When the failed snapshot was first read, in ms.
  since: number;
  // rdb_last_save_time, the last snapshot that succeeded, in seconds.
  lastSaveAt: number;
  // Tries since that snapshot, this one included.
  attempt: number;
  // Set on a replica, retried before its primary: it would stop on the primary's next write.
  primaryAddress?: string;
  // The primary that replica followed when proposed, as its own INFO names it: the name can
  // differ from primaryAddress.
  follows?: string;
}

// How a bgsave_retry run that left the snapshot running starts its message: the run is not
// verified, and its outcome is not measured, as the run did not see how the snapshot ended.
export const BGSAVE_STILL_SAVING = 'BGSAVE started; still saving after';

export type ActionPayload =
  | MigrationCancelPayload
  | ConfigSetPayload
  | NodeForgetPayload
  | ConfigTunePayload
  | SlotStateResetPayload
  | PrimaryDemotePayload
  | BgsaveRetryPayload
  | OperatorConfigPayload;

export interface Action {
  id: string;
  connectionId: string;
  kind: NativeActionKind;
  state: ActionState;
  modeAtCreation: ActionMode;
  findingKey: string;
  title: string;
  reason: string;
  nodeIds: string[];
  commands: ActionCommand[];
  payload: ActionPayload;
  gateDecisions: ActionGateResult[];
  proposedBy: string;
  approvedBy: ActionApprover | null;
  rejectedReason: string | null;
  result: ActionResult | null;
  revertOf: string | null;
  revertedBy: string | null;
  createdAt: number;
  approvedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  expiresAt: number;
  message: string | null;
  // Who started it: an admin's approval, or Auto. Absent on actions stored before Auto.
  startedBy?: ActionStartedBy;
}

export type ActionStartedBy = 'approval' | 'auto';

// An admin chose Auto for a kind on a connection, typing the connection's name.
export interface ActionAutoOptIn {
  userId: string;
  email: string | null;
  at: number;
  // The address the connection pointed at when Auto was turned on. Auto holds only while the
  // monitor still connects there.
  host: string;
  port: number;
}

// Why the monitor dropped a kind from Auto to Approve. It stays until an admin picks a mode.
export interface ActionAutoDrop {
  reason: 'circuit_breaker' | 'unsupported';
  detail: string;
  at: number;
}

export interface ActionModeRecord {
  kind: string;
  mode: ActionMode;
  updatedAt: number;
  autoOptIn: ActionAutoOptIn | null;
  autoDrop: ActionAutoDrop | null;
}

export interface ActionView extends Action {
  gate: ActionGateResult | null;
  revertible: boolean;
  // What "stop proposing this" would switch off, or null when the kind offers no such choice.
  ignoreKey: string | null;
  // How the ignore is shown, naming every name it covers.
  ignoreLabel: string | null;
}

export type ActionPatch = Partial<Omit<Action, 'id' | 'connectionId' | 'kind' | 'findingKey'>> & {
  state: ActionState;
};

export interface ActionListParams {
  states?: ActionState[];
  kinds?: NativeActionKind[];
  findingKey?: string;
  createdFrom?: number;
  cursor?: string;
  limit?: number;
}

export interface ActionPage {
  items: Action[];
  nextCursor: string | null;
}

export interface ActionKindStatus {
  kind: ActionKind;
  label: string;
  description: string;
  backedBy: 'actions' | 'placement';
  mode: ActionMode;
  effectiveMode: ActionMode;
  selectableModes: ActionMode[];
  support: ActionKindSupport;
  settingsLink: string | null;
  // The highest mode this kind can ever run in.
  modeCeiling: ActionMode;
  autoOptIn: ActionAutoOptIn | null;
  autoDrop: ActionAutoDrop | null;
  // The name to type to turn on Auto: the name of the connection the kind's mode belongs to.
  connectionName: string;
  // The host:port Auto would be tied to if it were turned on now; sent back to turn it on.
  connectionAddress: string;
  // While the kind is in Auto: why Auto starts no action on the cluster now (one is still
  // running, or the hour's allowance is used up), or null when it may.
  autoPaceHold: string | null;
}

export type InboxItemSource = 'action' | 'placement' | 'cache_proposal' | 'scale_recommendation';

export interface InboxItem {
  id: string;
  source: InboxItemSource;
  sourceId: string;
  connectionId: string;
  kind: string;
  kindLabel: string;
  title: string;
  reason: string | null;
  state: string;
  open: boolean;
  createdAt: number;
  expiresAt: number | null;
  decidable: boolean;
  link: string;
  action: ActionView | null;
}

export interface InboxPage {
  items: InboxItem[];
  nextCursor: string | null;
  openCount: number;
}

export const ACTION_ID_PREFIX = 'act:';

export const ACTION_PROPOSAL_TTL_MS = 7 * 24 * 60 * 60_000;
export const ACTION_APPROVED_TTL_MS = 10 * 60_000;
export const ACTION_RUNNING_STALE_MS = 5 * 60_000;
export const ACTION_REVERT_WINDOW_MS = 24 * 60 * 60_000;

export function actionModeRank(mode: ActionMode): number {
  return ACTION_MODES.indexOf(mode);
}

export function lowerActionMode(a: ActionMode, b: ActionMode): ActionMode {
  return actionModeRank(a) <= actionModeRank(b) ? a : b;
}
