import type {
  Action,
  ActionBlocker,
  ActionCommand,
  ActionKindSupport,
  ActionNodeResult,
  ActionPayload,
  ActionResult,
  NativeActionKind,
} from '@betterdb/shared';

export const ACTION_KINDS_REGISTRY = 'ACTION_KINDS_REGISTRY';

export interface ActionDraft {
  findingKey: string;
  title: string;
  reason: string;
  nodeIds: string[];
  commands: ActionCommand[];
  payload: ActionPayload;
}

// Recorded before a command goes out, so a process that dies before the answer leaves a trace.
export const ACTION_SENDING_NOTE = 'The command was sent; its answer is not recorded yet.';

export interface ActionRunContext {
  now(): number;
  // Stores the latest result of a node; a later note for the same node replaces it.
  note(result: ActionNodeResult): Promise<void>;
  // True once the API is shutting down: a kind that waits on the server stops waiting, as it
  // does when its own watch runs out, so the run can end before the process does.
  stopping?(): boolean;
}

export interface ActionGateChecks {
  clusterState: boolean;
  allNodesReachable: boolean;
}

export interface ActionKindHandler {
  readonly kind: NativeActionKind;
  readonly label: string;
  readonly description: string;
  readonly anonymousApprove: boolean;
  readonly gateChecks: ActionGateChecks;
  // The highest mode this kind may run in: Auto only for a kind whose change is small, checked
  // right before it is sent, and safe to run without a person looking.
  readonly modeCeiling: 'approve' | 'auto';

  support(connectionId: string): Promise<ActionKindSupport>;
  discover(connectionId: string): Promise<ActionDraft[]>;
  validate(action: Action): Promise<ActionBlocker[]>;
  execute(action: Action, context: ActionRunContext): Promise<ActionResult>;
  // After an interrupted run: is the change in place now? null when that can't be read.
  inPlace(action: Action): Promise<boolean | null>;
  revert(action: Action): ActionDraft | null;
  // True when a new draft is a newer version of an open proposal for the same problem.
  replaces?(existing: Action, draft: ActionDraft): boolean;
  // True when a recently rejected or reverted action keeps a new draft from being proposed.
  // Without it, the same finding key or replaces decides.
  rejectionCovers?(rejected: Action, draft: ActionDraft): boolean;
  // Why the options an admin chose can't approve this action; empty when they can.
  approvalBlockers?(action: Action, options: ActionApproveOptions): ActionBlocker[];
  // Whether an action of this kind that ended counts against the Auto breaker, judged with the
  // kind's other ended actions on the connection; null leaves it to the shared rule.
  countsAgainstAuto?(action: Action, ended: readonly Action[]): boolean | null;
  // Folds the options an admin chose at approval into the payload.
  withApproval?(action: Action, options: ActionApproveOptions): Action['payload'];
  // What "stop proposing this" switches off for good on the cluster; null when not offered.
  ignoreKeyOf?(action: Action): string | null;
  ignoreLabelOf?(key: string): string;
}

export interface ActionApproveOptions {
  persist?: boolean;
  // operator_config: the value picked when the drifted nodes hold more than one.
  value?: string;
  // operator_config: patch the custom resource although a GitOps tool may put it back.
  patchAnyway?: boolean;
}
