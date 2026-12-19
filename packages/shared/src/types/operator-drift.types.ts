// A connection whose Valkey is run by a Kubernetes operator, and the config drift that
// operator reports on its custom resource. Only the hyperspike valkey-operator is supported.

export type ManagedByKind = 'hyperspike';

export const MANAGED_BY_KINDS: readonly ManagedByKind[] = ['hyperspike'];

export interface ConnectionManagedBy {
  kind: ManagedByKind;
  namespace: string;
  /** The name of the operator's custom resource (a hyperspike.io/v1 Valkey). */
  name: string;
  /**
   * How often the operator checks the nodes for drift, its nodeStatusRefresh; the operator's
   * own config, which BetterDB cannot read. 300 seconds when not set.
   */
  refreshSeconds?: number;
}

export const OPERATOR_REFRESH_DEFAULT_SECONDS = 300;

// Each state other than `ok` is shown as itself, never as "no drift".
export type OperatorDriftStatus =
  | 'ok'
  | 'not_managed'
  | 'not_in_cluster'
  | 'forbidden'
  | 'not_found'
  | 'unreachable'
  | 'no_drift_reporting'
  | 'error';

// Whether a change to a directive in extraConfig is applied to the running nodes or rolls
// the pods. `may_restart` when the operator release is not one BetterDB knows.
export type OperatorApplies = 'live' | 'restart' | 'may_restart';

export interface OperatorDriftRelated {
  actionId: string;
  title: string;
  link: string;
}

export interface OperatorDriftEntry {
  pod: string;
  directive: string;
  expected: string;
  live: string;
  /** extraConfig sets the directive and the node refused to have it set back. */
  declared: boolean;
  /** The BetterDB node the pod runs, by cluster node id; null when it can't be told. */
  nodeId: string | null;
  address: string | null;
  /** Why BetterDB offers no action for it; null when it does. */
  readOnly: string | null;
  /** BetterDB's own open drift proposals for the same parameter. */
  related: OperatorDriftRelated[];
}

export interface OperatorCondition {
  type: string;
  status: string;
  reason: string;
  message: string;
  observedGeneration: number | null;
}

export interface OperatorDriftView {
  status: OperatorDriftStatus;
  /** What the status means, in a sentence. */
  detail: string;
  managedBy: ConnectionManagedBy | null;
  operatorVersion: string | null;
  generation: number | null;
  conditions: OperatorCondition[];
  entries: OperatorDriftEntry[];
  /** Set when a GitOps tool or kubectl apply may put back what a patch changes. */
  reconciledBy: string | null;
  readAt: number;
}

export type OperatorConfigMode = 'add_to_cr' | 'revert_node';

export interface OperatorConfigCandidate {
  value: string;
  extraConfigAfter: string;
  diff: string;
}

export interface OperatorConfigPayload {
  operator: ManagedByKind;
  mode: OperatorConfigMode;
  namespace: string;
  name: string;
  /** The directive, by the name the operator reads it by. */
  directive: string;
  /** The value set; null until an admin picks one of `candidates` at approval. */
  value: string | null;
  /** add_to_cr: one per value the drifted nodes hold, each with its edit. */
  candidates: OperatorConfigCandidate[];
  expected: string;
  /** The drift this answers, as the operator reported it. */
  drift: { pod: string; nodeId: string; address: string; live: string }[];
  /** Every node the change reaches: all of them for add_to_cr, the drifted one for revert_node. */
  nodes: { nodeId: string; address: string }[];
  applies: OperatorApplies;
  operatorVersion: string | null;
  /** add_to_cr: extraConfig as read when this was proposed. */
  extraConfigBefore: string | null;
  /** add_to_cr: what the line held before, null when the directive was not in extraConfig. */
  previous: string | null;
  reconciledBy: string | null;
  /** Patch even though reconciledBy is set; chosen at approval. */
  patchAnyway: boolean;
  /** For a rollback: the value extraConfig must hold now for it to run. */
  rollbackFrom?: string;
}

/** What a patch of the custom resource did, kept on the action's result for the audit. */
export interface OperatorPatchRecord {
  resourceVersionBefore: string;
  resourceVersionAfter: string | null;
  generation: number | null;
  diff: string;
}
