import type {
  PlacementAction,
  PlacementActionPage,
  PlacementActionState,
  PlacementApprover,
  PlacementBlocker,
  PlacementGateDecision,
  PlacementGateResult,
  PlacementMode,
  PlacementPolicyInvalid,
  PlacementSettings,
  PlacementStep,
  PlacementStepJob,
  PlacementStepPatch,
  PlacementStepState,
  PlacementVerdict,
  PlacementVerdictKind,
} from '@betterdb/shared';
import {
  PLACEMENT_MOVE_SETTLE_MS,
  PLACEMENT_OPEN_STATES,
  PLACEMENT_PING_TIMEOUT_MS,
  PLACEMENT_PROPOSAL_TTL_MS,
  PLACEMENT_ROLLBACK_RETRYABLE,
  placementLatencyLimitMs,
  placementVerifyMinutes,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { SHARD_LOAD_SETTLE_SAMPLES, type ShardLoadSample } from '@app/cluster/shard-load';
import type { ActivityActor, ActivityInput } from '@app/activity/activity.service';
import type { RebalanceMove, RebalancePlan } from '../anomaly-detection/rebalance-planner';
import type { RebalanceExecutionBlocker } from '../anomaly-detection/rebalance-planner';
import {
  jobNamesOf,
  matchesJob,
  REBALANCE_FOLLOW_MS,
  REBALANCE_HISTORY_DEFAULT_LIMIT,
  REBALANCE_HISTORY_MAX_LIMIT,
  REBALANCE_JOB_LISTING_GRACE_MS,
  REBALANCE_RUN_KEPT_MS,
  sameMovesInAnyOrder,
  type ConfirmedMove,
  type RebalanceCancelResult,
  type RebalanceRun,
  type RebalanceRunResult,
  type RebalanceRunView,
  type RunNode,
  type RunReport,
} from '../anomaly-detection/slot-rebalance-run';
import { countSlots } from '../anomaly-detection/topology-divergence';
import { withTimeout } from '@app/common/utils/with-timeout';
import { holdsPlacementLocks } from '@app/storage/adapters/placement-action-rows';
import {
  actionRunView,
  budgetUse,
  cooldownSlots,
  followStep,
  nextMove,
  PLACEMENT_APPROVED_START_MS,
  PLACEMENT_BUDGET_WINDOW_MS,
  PLACEMENT_PROPOSAL_NOT_SENT,
  PLACEMENT_PROPOSAL_PLAN_CHANGED,
  PLACEMENT_PROPOSAL_TIMED_OUT,
  placementProposalEndedMessage,
  recoverStep,
  ROLLBACK_END,
  stepAsRun,
  type EndState,
  stepsOf,
  ownGateDecisions,
  PLACEMENT_STEP_PAUSE_MS,
  placementAutoBudget,
  placementBudgetLimits,
} from './placement-steps';
import { SYSTEM_APPROVER, SYSTEM_PLACEMENT_ACTOR } from './placement-actor';
import { plannedMovesOf } from './placement-proposer';
import {
  PLACEMENT_AUTO_BUDGET_USED,
  PLACEMENT_BUDGET_USED,
  placementBudgetSpent,
  placementMoveTooBig,
  type PlacementGateMove,
} from './placement-gate';
import {
  guardedNodes,
  guardRetryMs,
  guardThresholdMs,
  guardTripMessage,
  guardUnlistedMessage,
  measuredBaselineMs,
  monitorOfLoadBefore,
  PLACEMENT_GUARD_BASELINE_ROUNDS,
  PLACEMENT_GUARD_BLIND_LOG_MS,
  PingWindow,
  pingBaselineOf,
  type GuardedNode,
  type PlacementPingBaseline,
} from './placement-guard';
import {
  classifyExportFailure,
  exportFieldsOf,
  mergeExportFields,
  overrunSentence,
  type ExportBufferLimit,
} from './placement-export-buffer';
import { NodeCpuHistory, nodeCpuBeforeOf } from './placement-node-cpu';
import {
  NodeRedirectHistory,
  judgeRedirects,
  redirectsBeforeOf,
  type RedirectRead,
} from './placement-redirects';
import { verifyMove, type VerifyMoveSample } from './placement-verifier';
import {
  PLACEMENT_ROLLBACK_BLOCKED_MS,
  movedSlotsLayout,
  rollbackRefusal,
  movedOf,
  rollbackPlanOf,
  rollbackStepsOf,
  stepSourceAddrOf,
  type PlacementRollbackRefusal,
} from './placement-rollback';

/** How long an action waits for a failed export check before it ends with the plain message. */
const EXPORT_CLASSIFY_RETRY_MS = 2 * 60_000;

export type PlacementRunnerStore = Pick<
  StoragePort,
  | 'createPlacementAction'
  | 'createPlacementActionIfNoneOpen'
  | 'createPlacementRollback'
  | 'getPlacementAction'
  | 'listPlacementActions'
  | 'listOpenPlacementActions'
  | 'transitionPlacementAction'
  | 'updatePlacementStep'
  | 'claimPlacementStep'
  | 'freeOrphanedPlacementLocks'
  | 'placementStepsSince'
>;

export interface SlotMoveNode extends RunNode {
  address: string;
  hostname?: string;
}

export interface SlotMoveRead {
  report: RunReport;
  nodes: SlotMoveNode[];
}

export interface SlotMovePrepared {
  status: 'ready';
  plan: RebalancePlan;
  nodes: SlotMoveNode[];
  jobsBefore: string[];
  bytesPerKey: number | null;
}

export type NodePing = number | null | 'unlisted' | 'no_slot' | 'not_kept' | 'in_flight';

export type SlotMoveCall =
  | { status: 'sent' }
  | { status: 'not_sent'; message: string }
  | { status: 'reply_error'; message: string }
  | { status: 'maybe_sent'; message: string };

export interface SlotMovePort {
  seedOf(connectionId: string): string;
  knows(connectionId: string): boolean;
  prepareSlotMove(
    connectionId: string,
    shardId: string,
    confirmed: readonly ConfirmedMove[],
    options?: { part?: boolean },
  ): Promise<SlotMovePrepared | RebalanceRunResult>;
  readSlotMoves(connectionId: string, nodes?: readonly RunNode[]): Promise<SlotMoveRead>;
  sendMigrateSlots(
    connectionId: string,
    source: SlotMoveNode,
    move: { targetNodeId: string; ranges: Array<[number, number]> },
  ): Promise<SlotMoveCall>;
  cancelSlotMigrations(connectionId: string, source: SlotMoveNode): Promise<SlotMoveCall>;
  refusePlan(connectionId: string, sourceShardId: string, moves: readonly ConfirmedMove[]): void;
  cancelBlocker(connectionId: string): RebalanceExecutionBlocker | null;
  slotMoveStarted(connectionId: string): void;
  slotMoveEnded(connectionId: string): void;
  sampleOf(connectionId: string): ShardLoadSample | null;
  readExportState?(
    connectionId: string,
    nodeId: string,
  ): Promise<{ bufferBytes: number | null; disconnections: number | null } | null>;
  readExportLimit?(connectionId: string, nodeId: string): Promise<ExportBufferLimit | null>;
  slotCpuOf(
    connectionId: string,
    nodeId: string,
    ranges: ReadonlyArray<[number, number]>,
  ): number | null;
  placementActionStarted(
    connectionId: string,
    action: PlacementAction,
    step: PlacementStep,
  ): Promise<string | null>;
  placementActionEnded(action: PlacementAction): Promise<void>;
  /**
   * The end of an action, sent once by the runner whose write ended it. `stoppedSteps`
   * is set only when end() ended an action that raised its placement_action event (so
   * placement.action.started may have gone out), with every step as the store held
   * it after the end. The port decides which webhook, if any, that end sends.
   * `onlyStopped` is set when the runner that raised the event stored its id only
   * after another monitor had ended the action: that end was announced already,
   * without steps, so only placement.action.stopped may still go out.
   */
  placementActionOutcome(
    action: PlacementAction,
    rollback?: PlacementAction,
    stoppedSteps?: readonly PlacementStep[],
    onlyStopped?: boolean,
  ): Promise<void>;
  pingNode(connectionId: string, nodeId: string, timeoutMs: number): Promise<NodePing>;
  keepPingClients(nodes: ReadonlyArray<{ connectionId: string; nodeId: string }>): void;
  placementGuardTripped(
    connectionId: string,
    action: PlacementAction,
    message: string,
  ): Promise<void>;
}

export interface SlotMoveFollower {
  followOnPoll(
    connectionId: string,
    read: { report?: RunReport; reportReadFrom?: number; nodes?: readonly RunNode[] },
  ): Promise<void>;
  followIsDue(connectionId: string, now: number): boolean;
  followsWithOwnRead(connectionId: string): boolean;
  stepRunning(connectionId: string): boolean;
  actionOpen(connectionId: string, countStarting?: boolean): boolean;
  runsOf(connectionId: string): RebalanceRun[];
  connectionRemoved(connectionId: string): Promise<void>;
}

export interface PlacementRunPolicy {
  mode: PlacementMode;
  settings: PlacementSettings;
  version: number;
  pingBaseline?: PlacementPingBaseline[];
}

export interface PlacementPolicyRead {
  settings: PlacementSettings;
  version: number;
  invalid: PlacementPolicyInvalid | null;
  mode: PlacementMode;
  paused?: boolean;
}

export type PlacementStepGate = (
  action: PlacementAction,
  step: PlacementStep,
  policy?: PlacementPolicyRead,
) => Promise<PlacementGateResult>;

export type PlacementBudgetLimits = Pick<
  PlacementSettings,
  'maxMigrationsPerHour' | 'maxBytesPerHour'
>;

export type PlacementPolicyOf = (seedId: string) => Promise<PlacementPolicyRead>;

export interface PlacementRunnerDeps {
  store: PlacementRunnerStore;
  port: SlotMovePort;
  now?: () => number;
  newId?: () => string;
  warn?: (message: string) => void;
  audit?: (input: ActivityInput) => void;
  loopDelayMs?: (reader: LoopDelayReader) => number | Promise<number>;
  monitorId?: string;
  clock?: () => number;
  onGuarded?: (guarded: boolean) => void;
  onVerifying?: (verifying: boolean) => void;
  debug?: (message: string) => void;
}

export type LoopDelayReader = 'guard' | 'verify';

export type PlacementCancelResult =
  | RebalanceCancelResult
  | { status: 'foreign_job'; jobName: string }
  | { status: 'rolling_back'; rollbackActionId: string | null };

export type PlacementActionMissing =
  | { status: 'not_found' }
  | { status: 'not_proposed'; state: PlacementActionState; message?: string };

export type PlacementApproveResult = RebalanceRunResult | PlacementActionMissing;

export type PlacementRejectResult =
  | { status: 'rejected'; action: PlacementAction }
  | PlacementActionMissing;

export type PlacementProposalRefusal =
  | { status: 'not_proposed'; state: PlacementAction['state'] }
  | { status: 'not_found' }
  | { status: 'changed'; reason: 'plan_changed' };

export type PlacementActionCancelResult = PlacementCancelResult | { status: 'not_found' };

export type PlacementRollbackResult =
  | RebalanceRunResult
  | { status: 'not_found' }
  | { status: 'cannot_roll_back'; reason: PlacementRollbackRefusal };

export type PlacementRollbackPreview =
  | { status: 'ready'; plan: unknown }
  | { status: 'not_found' }
  | { status: 'blocked'; blockedBy: 'gate'; blockers: PlacementBlocker[] }
  | { status: 'cannot_roll_back'; reason: PlacementRollbackRefusal };

interface Entry {
  action: PlacementAction;
  steps: PlacementStep[];
}

interface CancelFound {
  entry?: Entry;
  step?: PlacementStep;
  call?: SlotMoveCall['status'];
}

const ALLOWED: PlacementGateResult = { allowed: true, blockers: [], warnings: [] };
const LIVE_STEP: readonly PlacementStepState[] = ['sending', 'running'];
const OPEN_RUN_STATES = new Set([
  'approved',
  'running',
  'aborted_pending',
  'verifying',
  'rolling_back',
]);
const FALLBACK_FOLLOW_MS = 2 * REBALANCE_FOLLOW_MS;
const TERMINAL_ACTION = new Set([
  'succeeded',
  'ineffective',
  'inconclusive',
  'failed',
  'aborted',
  'expired',
  'rolled_back',
  'rollback_blocked',
  'rollback_failed',
]);
const ROLLBACK_BLOCKED = 'The rollback could not move every range back within 30 minutes.';
const NOTHING_TO_ROLL_BACK = 'No finished step to move back.';
const ROLLBACK_SLOTS_MOVED = 'Some slots moved to another node since, so none were moved back.';
const ROLLBACK_ALREADY_BACK = 'Every slot was back on its source already.';
const ROLLBACK_NOT_STARTED = 'The rollback could not be started within 30 minutes.';
const ROLLBACK_DROPPED = 'A range could not be moved back.';
const VERDICT_STATE: Record<PlacementVerdictKind, PlacementActionState> = {
  pass: 'succeeded',
  ineffective: 'ineffective',
  inconclusive: 'inconclusive',
  worse: 'succeeded',
};
const MINUTE_MS = 60_000;
const STORE_ATTEMPTS = 3;
/**
 * How long before its start a slot move can have been stored. A proposal waits up to
 * PLACEMENT_PROPOSAL_TTL_MS to be approved and then starts within PLACEMENT_APPROVED_START_MS, so a
 * day is ample; the Outcomes page reads placement actions with the same margin.
 */
const HISTORY_CREATED_BEFORE_START_MS = 24 * 60 * 60_000;
const BUDGET_TAKEN: PlacementBlocker = {
  kind: 'budget',
  scope: 'cluster',
  detail: 'Another placement action used the hourly migration budget first.',
};
const BUDGET_UNREADABLE: PlacementBlocker = {
  kind: 'unknown',
  scope: 'cluster',
  detail: 'Could not read the hourly budget.',
};
const KEY_SIZES_UNREADABLE: PlacementBlocker = {
  kind: 'unknown',
  scope: 'cluster',
  detail: 'Could not read the key sizes of the hot shard, so the bytes of each move are unknown.',
};
const NOT_STARTED = 'The run did not start within a minute of its approval.';
const AUTO_OFF_NOT_STARTED = 'Auto is no longer on, so this Auto move did not start.';
const NOT_SENT = {
  failed: 'Not sent: the action failed.',
  aborted: 'Cancelled before this step was sent.',
  expired: 'Not sent: the action expired.',
  rejected: 'Not sent: the proposal was rejected.',
  verifying: 'Not sent: the gate stayed closed for 30 minutes.',
  rolled_back: 'Not sent: the rollback ended.',
  rollback_blocked: 'Not sent: the rollback was blocked for 30 minutes.',
  rollback_failed: 'Not sent: the rollback failed.',
} as const;
const SHUTTING_DOWN = 'The monitor is shutting down.';
const CONNECTION_REMOVED = 'The connection was removed while this action was open.';
const closedGate = (detail: string): PlacementGateResult => ({
  allowed: false,
  blockers: [{ kind: 'unknown', scope: 'cluster', detail }],
  warnings: [],
});
const GATE_NOT_READY = closedGate('The safety checks are not ready yet.');
const GATE_UNREADABLE = closedGate('Could not run the safety checks.');
const CLUSTER_UNREADABLE = closedGate('Could not read the cluster.');

const ownerIn =
  (nodes: readonly RunNode[]) =>
  (slot: number): string | undefined =>
    nodes.find(
      (node) =>
        node.role === 'master' &&
        node.slots.some(([start, end]) => slot >= start && slot <= (end ?? start)),
    )?.id;

function rollbackActionOf(
  id: string,
  action: PlacementAction,
  steps: readonly PlacementStep[],
  approvedBy: NonNullable<PlacementAction['approvedBy']>,
  now: number,
): PlacementAction {
  return {
    id,
    connectionId: action.connectionId,
    clusterNodes: action.clusterNodes,
    kind: 'rollback',
    state: 'approved',
    modeAtCreation: action.modeAtCreation,
    plan: rollbackPlanOf(action, steps),
    settingsSnapshot: action.settingsSnapshot,
    policyVersion: action.policyVersion,
    gateDecisions: [],
    approvedBy,
    proposedBy: null,
    loadBefore: action.loadBefore,
    loadProjected: null,
    loadMeasured: null,
    verdict: null,
    sourceShardId: action.sourceShardId,
    rollbackOf: action.id,
    rolledBackBy: null,
    createdAt: now,
    approvedAt: now,
    startedAt: null,
    endedAt: null,
    verifiedAt: null,
    anomalyEventIds: [],
    message: null,
  };
}
const NODE_HELD = 'Another placement action holds a node of this plan.';
const HELD_PROPOSAL = {
  node: 'a node of this plan',
  then: 'so the proposal stays open. Approve it again once that action ends.',
};
const HELD_ROLLBACK = {
  node: 'a node of this move',
  then: 'so nothing was rolled back. Roll it back again once that action ends.',
};
const PROPOSAL_NODE_HELD =
  'Another placement action holds a node of this plan, so this proposal ended.';
const HOLDING: Partial<Record<PlacementActionState, string>> = {
  rolling_back: 'rolling back',
  aborted_pending: 'stopping',
};
// The message of an action an admin cancelled. Exported so the stopped webhook
// can tell an admin cancel from a reason worth repeating.
export const PLACEMENT_CANCELLED = 'Cancelled.';
const START_STATUS: Record<SlotMoveCall['status'], number> = {
  sent: 200,
  maybe_sent: 202,
  reply_error: 502,
  not_sent: 503,
};
const ABORT_STATUS: Record<PlacementCancelResult['status'], number> = {
  cancelling: 200,
  foreign_job: 409,
  not_running: 409,
  rolling_back: 409,
  blocked: 403,
  refused: 502,
};

function stillLive(entry: Entry, sampled: PlacementStep): boolean {
  const live = entry.steps.find((each) => LIVE_STEP.includes(each.state));
  return (
    entry.action.state === 'running' &&
    live?.index === sampled.index &&
    live.cancelAcceptedAt === null &&
    live.sendingAt === sampled.sendingAt &&
    live.claimOrder === sampled.claimOrder
  );
}

type PingReply = { rtt: Exclude<NodePing, 'in_flight'>; at: number };

type LagRead = { lagMs: number; readAt: number };

const lagExplains = (rtt: number, lag: LagRead, at: number, limitMs: number): boolean =>
  rtt > limitMs && rtt - Math.max(0, lag.lagMs - (lag.readAt - at)) <= limitMs;

const rollsBack = (action: PlacementAction) =>
  action.kind === 'rollback' || action.state === 'rolling_back';

const verifiedNodes = (steps: readonly PlacementStep[]): string[] => [
  ...new Set(
    steps
      .filter((step) => step.state === 'done')
      .flatMap((step) => [step.sourceNodeId, step.targetNodeId]),
  ),
];

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const blockerKeys = (list: readonly PlacementBlocker[]) =>
  JSON.stringify(list.map((each) => [each.kind, each.scope, each.nodeId ?? null]));

const FOREIGN_RECHECK_ENDED_MS = 5 * 60_000;
const FOREIGN_RECHECK_PAGE = 100;

const foreignJobGate = (jobName: string): PlacementGateResult => ({
  allowed: false,
  blockers: [
    {
      kind: 'migration_running',
      scope: 'cluster',
      detail: `Slot migration job ${jobName} is not ours, so Auto is paused.`,
    },
  ],
  warnings: [],
});

const sameBlockers = (a: PlacementGateResult, b: PlacementGateResult) =>
  a.allowed === b.allowed && blockerKeys(a.blockers) === blockerKeys(b.blockers);

/**
 * Same blockers and same warnings, by kind, scope and node. Details are left out:
 * they carry live numbers (a memory share, a PING time) that change every tick.
 */
const sameResult = (a: PlacementGateResult, b: PlacementGateResult) =>
  sameBlockers(a, b) && blockerKeys(a.warnings) === blockerKeys(b.warnings);

/** Held by nothing but its own target's memory, which a later step to another target can go around. */
const heldByOwnMemory = (gate: PlacementGateResult, step: PlacementStep) =>
  !gate.allowed &&
  gate.blockers.length > 0 &&
  gate.blockers.every((each) => each.kind === 'target_memory' && each.nodeId === step.targetNodeId);

function startFailure(result: RebalanceRunResult): string {
  switch (result.status) {
    case 'refused':
      return result.message;
    case 'changed':
      return 'The source node is no longer listed.';
    default:
      return 'Another placement runner holds the first step of this action.';
  }
}

const lastTrip = (action: PlacementAction): PlacementGateDecision | undefined =>
  action.gateDecisions.filter((decision) => decision.tripped).at(-1);

const abortMessage = (action: PlacementAction): string =>
  lastTrip(action)?.result.blockers[0]?.detail ?? PLACEMENT_CANCELLED;

const pendingEndMessage = ({ action, steps }: Entry): string | null =>
  steps.some((step) => step.cancelAcceptedAt !== null) ? abortMessage(action) : null;

const endMessage = (entry: Entry): string | null =>
  entry.action.state === 'aborted_pending' ? pendingEndMessage(entry) : abortMessage(entry.action);

interface ActionGuard {
  since: { step: string; at: number; measured: Map<string, number[]> } | null;
  trip: { at: number; attempts: number } | null;
  handler: Promise<void> | null;
}

const watchedStepOf = ({ action, steps }: Entry): PlacementStep | undefined =>
  action.state === 'running'
    ? steps.find((each) => each.state === 'running' && each.cancelAcceptedAt === null)
    : undefined;

const cancelMayHaveLanded = (step: PlacementStep): boolean =>
  step.cancelAcceptedAt !== null || step.cancelMaybeSentAt !== null;

const notCancelled = (tripMessage: string, jobName: string): string =>
  `${tripMessage} Slot migration ${jobName} was not started by this action, so no cancel was sent.`;

function planOf(plan: RebalancePlan): RebalancePlan {
  const { execution, gate, ...rest } = plan;
  return rest;
}

/** The export fields of a step just sent: its snapshot cannot have started before the send. */
const sentFieldsOf = (step: PlacementStep): Partial<PlacementStepJob> => ({
  ...exportFieldsOf(step.job),
  ...(step.sendingAt === null ? {} : { snapshotStartAfter: step.sendingAt }),
});

export class PlacementRunner implements SlotMoveFollower {
  private readonly store: PlacementRunnerStore;
  private readonly port: SlotMovePort;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly warn: (message: string) => void;
  private readonly audit: (input: ActivityInput) => void;
  private readonly loopDelayMs: (reader: LoopDelayReader) => number | Promise<number>;
  readonly monitorId: string;
  private readonly clock: () => number;
  private readonly onGuarded: (guarded: boolean) => void;
  private readonly onVerifying: (verifying: boolean) => void;
  private readonly debug: (message: string) => void;
  private verifyingNow = false;
  private guardedNow = false;
  private keptVerifying = '';
  private gate: PlacementStepGate | null = null;
  private readonly revisions = new Map<string, number>();
  private policyOf: PlacementPolicyOf | null = null;
  private guardPolicyOf: PlacementPolicyOf | null = null;
  private readonly guardSettings = new Map<string, PlacementSettings>();
  private readonly removed = new Set<string>();
  private readonly watchedIds = new Map<string, string>();
  private readonly closing = new Map<string, string | undefined>();
  private readonly cache = new Map<string, Map<string, Entry>>();
  private readonly followedAt = new Map<string, number>();
  private readonly recentSteps = new Map<string, PlacementStep[]>();
  private readonly foreignHolds = new Map<string, PlacementGateResult>();
  private readonly starting = new Set<string>();
  // A seed the tick has been let into, until that work ends. A manual start
  // holds `starting` for the same span. Taking either refuses the other, so
  // the tick and a start by hand cannot both claim a step on one cluster.
  private readonly admitted = new Set<string>();
  private readonly cancelsInFlight = new Map<
    string,
    { count: number; requestedBefore: number | null }
  >();
  private ticking: Promise<void> | null = null;
  private guarding: Promise<void> | null = null;
  private proposing: Promise<void> | null = null;
  private readonly pings = new PingWindow();
  private readonly guards = new Map<string, ActionGuard>();
  private readonly guardEvents = new Set<Promise<void>>();
  private blindWarnedAt: number | null = null;
  private stopped = false;
  /** Steps whose export buffer is being read, keyed by action and step index. */
  private readonly observing = new Set<string>();
  private readonly stepWrites = new Map<string, Promise<void>>();
  private readonly unsavedEvents = new Map<string, string>();
  // Actions whose placement_action event (the one that sends placement.action.started)
  // this runner raised while its id is not on the stored action yet. Another monitor
  // that ends such an action sees no stored id and sends no stopped, so whoever
  // takes an id out of here owes it: end() when it ends the action itself, or the
  // write that stores the id onto an action another monitor already ended.
  private readonly startUnstored = new Set<string>();
  private proposer: (() => Promise<void>) | null = null;
  private autoPause: ((seedId: string, jobName: string) => Promise<boolean>) | null = null;
  private readonly nodeCpu = new Map<string, NodeCpuHistory>();
  private readonly redirects = new Map<string, NodeRedirectHistory>();
  private readonly verifyPings = new Map<string, VerifyMoveSample[]>();

  constructor(deps: PlacementRunnerDeps) {
    this.store = deps.store;
    this.port = deps.port;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.warn = deps.warn ?? (() => {});
    this.audit = deps.audit ?? (() => {});
    this.loopDelayMs = deps.loopDelayMs ?? (() => 0);
    this.monitorId = deps.monitorId ?? crypto.randomUUID();
    this.clock = deps.clock ?? (() => performance.now());
    this.onGuarded = deps.onGuarded ?? (() => {});
    this.onVerifying = deps.onVerifying ?? (() => {});
    this.debug = deps.debug ?? (() => {});
  }

  private watchedSteps(): { entry: Entry; step: PlacementStep }[] {
    return [...this.cache].flatMap(([seedId, entries]) =>
      this.removed.has(seedId)
        ? []
        : [...entries.values()].flatMap((entry) => {
            const step = watchedStepOf(entry);
            return step ? [{ entry, step }] : [];
          }),
    );
  }

  private track(entry: Entry): void {
    if (watchedStepOf(entry)) this.watchedIds.set(entry.action.id, entry.action.connectionId);
    else this.watchedIds.delete(entry.action.id);
  }

  private guardOf(actionId: string): ActionGuard {
    const kept = this.guards.get(actionId);
    if (kept) return kept;
    const made: ActionGuard = { since: null, trip: null, handler: null };
    this.guards.set(actionId, made);
    return made;
  }

  private tidyGuard(actionId: string): void {
    const guard = this.guards.get(actionId);
    if (guard && !guard.since && !guard.trip && !guard.handler) this.guards.delete(actionId);
  }

  private noteGuarded(): void {
    this.noteVerifying();
    const guarded = [...this.watchedIds.values()].some((seedId) => !this.removed.has(seedId));
    if (guarded === this.guardedNow) return;
    this.guardedNow = guarded;
    this.onGuarded(guarded);
  }

  observeNodeCpu(
    seedId: string,
    at: number,
    cpuSecByNode: Record<string, number>,
    atByNode: Record<string, number> = {},
  ): void {
    const history = this.nodeCpu.get(seedId) ?? new NodeCpuHistory();
    history.add(at, cpuSecByNode, atByNode);
    this.nodeCpu.set(seedId, history);
  }

  observeNodeRedirects(seedId: string, read: RedirectRead): void {
    const history = this.redirects.get(seedId) ?? new NodeRedirectHistory();
    history.add(read);
    this.redirects.set(seedId, history);
  }

  private loadBeforeOf(
    seedId: string,
    policy: PlacementRunPolicy,
    now: number,
  ): Record<string, unknown> {
    const nodeCpu =
      this.nodeCpu
        .get(seedId)
        ?.rate(now - placementVerifyMinutes(policy.settings) * MINUTE_MS, now) ?? {};
    const redirects =
      this.redirects
        .get(seedId)
        ?.rate(now - placementVerifyMinutes(policy.settings) * MINUTE_MS, now) ?? {};
    return {
      pings: policy.pingBaseline ?? [],
      monitorId: this.monitorId,
      ...(Object.keys(nodeCpu).length > 0 ? { nodeCpu } : {}),
      ...(Object.keys(redirects).length > 0 ? { redirects } : {}),
    };
  }

  private record(
    actor: ActivityActor,
    action: 'placement.action.start' | 'placement.action.abort',
    statusCode: number,
    connectionId: string,
    placement: PlacementAction,
    details: Record<string, unknown>,
  ): void {
    this.audit({
      actor,
      action,
      statusCode,
      ip: '',
      connectionId,
      targetType: 'placement_action',
      targetId: placement.id,
      details: {
        ...details,
        loadProjected: placement.loadProjected,
        loadMeasured: placement.loadMeasured,
      },
    });
  }

  private async raiseEvent(
    entry: Entry,
    connectionId: string,
    step: PlacementStep,
  ): Promise<Entry> {
    if (entry.action.anomalyEventIds.length > 0) return entry;
    const id = entry.action.id;
    const held = this.unsavedEvents.get(id);
    const eventId =
      held ??
      (await this.port
        .placementActionStarted(connectionId, entry.action, step)
        .catch((err: unknown) => {
          this.warn(`Could not raise the event of placement action ${id}: ${errorText(err)}`);
          return null;
        }));
    if (eventId === null) return entry;
    this.unsavedEvents.set(id, eventId);
    if (held === undefined) this.startUnstored.add(id);
    return this.storeStart(entry, eventId);
  }

  // Stores the id of the event this runner raised on the action. When another
  // monitor ended the action first, with no id stored, its end sent no stopped:
  // this write owes it.
  private async storeStart(entry: Entry, eventId: string): Promise<Entry> {
    const id = entry.action.id;
    let current = entry;
    try {
      for (let attempt = 0; attempt < STORE_ATTEMPTS; attempt += 1) {
        const { state, anomalyEventIds } = current.action;
        const written = await this.store.transitionPlacementAction(
          id,
          [state],
          { state, anomalyEventIds: [...anomalyEventIds, eventId] },
          { anomalyEventIds: anomalyEventIds.length },
        );
        if (written) {
          this.unsavedEvents.delete(id);
          const owed =
            this.startUnstored.delete(id) &&
            TERMINAL_ACTION.has(state) &&
            anomalyEventIds.length === 0;
          if (TERMINAL_ACTION.has(written.state)) await this.closeEvents(written);
          if (owed) await this.announceLateStop(written);
          return this.withAction(current, written);
        }
        const read = await this.store.getPlacementAction(id);
        if (!read) {
          this.unsavedEvents.delete(id);
          this.startUnstored.delete(id);
          return current;
        }
        current = this.remember(read);
      }
      this.warn(`Could not store the event of placement action ${id}`);
    } catch (err) {
      this.warn(`Could not store the event of placement action ${id}: ${errorText(err)}`);
      this.closing.set(id, eventId);
      await this.closeIfEnded(id);
      return current;
    }
    if (TERMINAL_ACTION.has(current.action.state)) {
      const owed = this.startUnstored.delete(id) && current.action.anomalyEventIds.length === 0;
      await this.closeEvents(current.action);
      if (owed) await this.announceLateStop(current.action);
    }
    return current;
  }

  // Retries storing the start ids this runner still holds, so an action another
  // monitor ends meanwhile still gets its stopped from here.
  private async storeHeldStarts(): Promise<void> {
    for (const id of [...this.startUnstored]) {
      if (this.closing.has(id)) continue;
      const eventId = this.unsavedEvents.get(id);
      if (eventId === undefined) {
        this.startUnstored.delete(id);
        continue;
      }
      let read: { action: PlacementAction; steps: PlacementStep[] } | null;
      try {
        read = await this.store.getPlacementAction(id);
      } catch (err) {
        this.warn(`Could not read placement action ${id}: ${errorText(err)}`);
        continue;
      }
      if (!read) {
        this.unsavedEvents.delete(id);
        this.startUnstored.delete(id);
      } else await this.storeStart(this.remember(read), eventId);
    }
  }

  // Sends placement.action.stopped, and only that, for an action another monitor
  // ended before this runner could store the id of the start it raised. The action
  // is terminal, so its stored steps are the ones its end left.
  private async announceLateStop(action: PlacementAction): Promise<void> {
    if (action.kind === 'rollback') return;
    let steps: PlacementStep[];
    try {
      const read = await this.store.getPlacementAction(action.id);
      if (!read) return;
      steps = read.steps;
    } catch (err) {
      this.warn(`Could not read the steps of placement action ${action.id}: ${errorText(err)}`);
      return;
    }
    await this.announce(action, undefined, steps, true);
  }

  // The steps as the store holds them once the action is terminal: a step another
  // monitor finished before the end won is read as it was written, not as this
  // runner last saw it. A step written after the end stays as the end left it.
  private async committedSteps(
    actionId: string,
    seen: readonly PlacementStep[],
  ): Promise<readonly PlacementStep[]> {
    try {
      return (await this.store.getPlacementAction(actionId))?.steps ?? seen;
    } catch (err) {
      this.warn(`Could not reread the steps of placement action ${actionId}: ${errorText(err)}`);
      return seen;
    }
  }

  private async closeEvents(action: PlacementAction): Promise<void> {
    const unsaved = this.unsavedEvents.get(action.id) ?? this.closing.get(action.id);
    this.unsavedEvents.delete(action.id);
    const anomalyEventIds =
      unsaved === undefined || action.anomalyEventIds.includes(unsaved)
        ? action.anomalyEventIds
        : [...action.anomalyEventIds, unsaved];
    try {
      await this.port.placementActionEnded({ ...action, anomalyEventIds });
      this.closing.delete(action.id);
    } catch (err) {
      this.closing.set(action.id, unsaved);
      this.warn(`Could not close the event of placement action ${action.id}: ${errorText(err)}`);
    }
  }

  private async announce(
    action: PlacementAction,
    rollback?: PlacementAction,
    stoppedSteps?: readonly PlacementStep[],
    onlyStopped = false,
  ): Promise<void> {
    try {
      await (onlyStopped
        ? this.port.placementActionOutcome(action, rollback, stoppedSteps, true)
        : stoppedSteps
          ? this.port.placementActionOutcome(action, rollback, stoppedSteps)
          : this.port.placementActionOutcome(action, rollback));
    } catch (err) {
      this.warn(`Could not announce the end of placement action ${action.id}: ${errorText(err)}`);
    }
  }

  private async closeIfEnded(actionId: string): Promise<void> {
    let read: { action: PlacementAction } | null;
    try {
      read = await this.store.getPlacementAction(actionId);
    } catch (err) {
      this.warn(`Could not read placement action ${actionId}: ${errorText(err)}`);
      if (!this.closing.has(actionId)) this.closing.set(actionId, undefined);
      return;
    }
    if (read && TERMINAL_ACTION.has(read.action.state)) {
      // The id this runner raised never reached the stored action, so the monitor
      // that ended it saw none and sent no stopped.
      const owed = this.startUnstored.delete(actionId) && read.action.anomalyEventIds.length === 0;
      await this.closeEvents(read.action);
      if (owed) await this.announceLateStop(read.action);
    } else {
      this.closing.delete(actionId);
      if (!read) this.startUnstored.delete(actionId);
    }
  }

  setGate(
    gate: PlacementStepGate | null,
    policyOf: PlacementPolicyOf | null = null,
    guardPolicyOf: PlacementPolicyOf | null = policyOf,
  ): void {
    this.gate = gate;
    this.policyOf = policyOf;
    this.guardPolicyOf = guardPolicyOf;
  }

  setAutoPause(pause: ((seedId: string, jobName: string) => Promise<boolean>) | null): void {
    this.autoPause = pause;
  }

  async pauseAuto(seedId: string, jobName: string): Promise<boolean> {
    if (!this.autoPause) return false;
    try {
      return await this.autoPause(seedId, jobName);
    } catch (err) {
      throw new Error(`Could not pause Auto on ${seedId} for job ${jobName}: ${errorText(err)}`);
    }
  }

  private async foreignJobHold(
    entry: Entry,
    read: RunReport,
  ): Promise<PlacementGateResult | null> {
    const report = { ...read, jobViews: read.jobViews.filter((view) => view.phase !== 'failed') };
    const { action } = entry;
    if (action.modeAtCreation !== 'auto' || action.kind === 'rollback') return null;
    if (action.state !== 'approved' && action.state !== 'running') return null;
    const seedId = action.connectionId;
    const cached = this.entriesOf(seedId).flatMap((each) => each.steps);
    if (!this.foreignJob(cached, report)) return null;
    if (await this.pausedNow(seedId)) return null;
    const stored = await this.storedStepsOf(seedId);
    const jobName = this.foreignJob([...cached, ...stored], report);
    if (!jobName) return null;
    return (await this.pauseAuto(seedId, jobName)) ? foreignJobGate(jobName) : null;
  }

  private async pausedNow(seedId: string): Promise<boolean> {
    if (!this.policyOf) return false;
    try {
      return (await this.policyOf(seedId)).paused === true;
    } catch {
      return false;
    }
  }

  private async storedStepsOf(seedId: string): Promise<PlacementStep[]> {
    const since = this.now() - FOREIGN_RECHECK_ENDED_MS;
    const open = await this.store.listOpenPlacementActions();
    const ids = new Set(open.filter((each) => each.connectionId === seedId).map((each) => each.id));
    let cursor: string | undefined;
    do {
      const page = await this.store.listPlacementActions(seedId, {
        endedFrom: since,
        limit: FOREIGN_RECHECK_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      for (const each of page.items) ids.add(each.id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const reads = await Promise.all([...ids].map((id) => this.store.getPlacementAction(id)));
    return reads.flatMap((read) => read?.steps ?? []);
  }

  autoLoadBefore(
    seedId: string,
    settings: PlacementSettings,
    version: number,
    pingBaseline: PlacementPingBaseline[],
  ): Record<string, unknown> {
    return this.loadBeforeOf(seedId, { mode: 'auto', settings, version, pingBaseline }, this.now());
  }

  async launchApproved(action: PlacementAction, steps: PlacementStep[]): Promise<void> {
    const read = await this.store.getPlacementAction(action.id);
    if (read?.action.state !== 'approved') return;
    this.remember({ action: read.action, steps: read.steps.length > 0 ? read.steps : steps });
    void this.tick().catch((err: unknown) =>
      this.warn(`The placement runner failed after a launch: ${errorText(err)}`),
    );
  }

  setProposer(proposer: (() => Promise<void>) | null): void {
    this.proposer = proposer;
  }

  private entriesOf(seedId: string): Entry[] {
    return [...(this.cache.get(seedId)?.values() ?? [])];
  }

  private noteChange(seedId: string, known: PlacementAction | undefined, next: PlacementAction) {
    if (known?.state !== next.state || known.verifiedAt !== next.verifiedAt) {
      this.revisions.set(seedId, this.revisionOf(seedId) + 1);
    }
  }

  private remember(entry: Entry): Entry {
    const seedId = entry.action.connectionId;
    const entries = this.cache.get(seedId) ?? new Map<string, Entry>();
    this.noteChange(seedId, entries.get(entry.action.id)?.action, entry.action);
    entries.set(entry.action.id, entry);
    this.cache.set(seedId, entries);
    this.track(entry);
    this.noteGuarded();
    return entry;
  }

  private forgetOld(now: number): void {
    for (const [seedId, entries] of this.cache) {
      for (const [id, entry] of entries) {
        const ended = entry.action.endedAt;
        if (ended !== null && now - ended >= REBALANCE_RUN_KEPT_MS) {
          entries.delete(id);
          this.watchedIds.delete(id);
        }
      }
      if (entries.size === 0) this.cache.delete(seedId);
    }
    this.noteGuarded();
  }

  private withStep(entry: Entry, step: PlacementStep): Entry {
    return this.remember({
      action: entry.action,
      steps: entry.steps.map((each) => (each.index === step.index ? step : each)),
    });
  }

  private withAction(entry: Entry, action: PlacementAction): Entry {
    return this.remember({ action, steps: entry.steps });
  }

  private async load(seedId: string, listed?: readonly PlacementAction[]): Promise<Entry[]> {
    const open = (listed ?? (await this.store.listOpenPlacementActions())).filter(
      (action) => action.connectionId === seedId && action.state !== 'proposed',
    );
    const known = this.cache.get(seedId) ?? new Map<string, Entry>();
    for (const [id, entry] of known) {
      if (entry.action.endedAt === null && !open.some((action) => action.id === id)) {
        const read = await this.store.getPlacementAction(id);
        if (read) {
          this.noteChange(seedId, entry.action, read.action);
          known.set(id, read);
          this.track(read);
        } else {
          known.delete(id);
          this.watchedIds.delete(id);
        }
      }
    }
    for (const action of open) {
      const read = await this.store.getPlacementAction(action.id);
      if (read) {
        this.noteChange(seedId, known.get(action.id)?.action, read.action);
        known.set(action.id, read);
        this.track(read);
      }
    }
    if (known.size > 0) this.cache.set(seedId, known);
    else this.cache.delete(seedId);
    this.noteGuarded();
    return open.flatMap((action) => {
      const entry = known.get(action.id);
      return entry ? [entry] : [];
    });
  }

  private liveSteps(seedId: string): PlacementStep[] {
    return this.entriesOf(seedId).flatMap((entry) =>
      entry.action.endedAt === null
        ? entry.steps.filter((step) => LIVE_STEP.includes(step.state))
        : [],
    );
  }

  // A step is claimed as `sending` before its command goes out. A start still
  // being prepared, and a tick that has only been let in, are not migrations:
  // the side that holds the cluster gates during its own admission.
  stepRunning(connectionId: string): boolean {
    return this.liveSteps(this.port.seedOf(connectionId)).length > 0;
  }

  // One cluster admits one start at a time. The check and the mark are
  // synchronous, so a tick cannot be let in between them.
  private takeStart(seedId: string): boolean {
    if (this.starting.has(seedId) || this.admitted.has(seedId)) return false;
    this.starting.add(seedId);
    return true;
  }

  actionOpen(connectionId: string, countStarting = true): boolean {
    const seedId = this.port.seedOf(connectionId);
    return (
      (countStarting && this.starting.has(seedId)) ||
      this.entriesOf(seedId).some((entry) => OPEN_RUN_STATES.has(entry.action.state))
    );
  }

  followsWithOwnRead(connectionId: string): boolean {
    const live = this.liveSteps(this.port.seedOf(connectionId));
    return live.length > 0 && live.every((step) => !cancelMayHaveLanded(step));
  }

  followIsDue(connectionId: string, now: number): boolean {
    const followed = this.followedAt.get(this.port.seedOf(connectionId));
    return followed === undefined || now - followed >= REBALANCE_FOLLOW_MS;
  }

  runsOf(connectionId: string): RebalanceRun[] {
    return this.entriesOf(this.port.seedOf(connectionId)).flatMap((entry) =>
      entry.steps.filter((step) => step.sendingAt !== null).map(stepAsRun),
    );
  }

  revisionOf(seedId: string): number {
    return this.revisions.get(seedId) ?? 0;
  }

  movedShardsSince(connectionId: string, since: number): string[] {
    const seedId = this.port.seedOf(connectionId);
    const steps = [
      ...this.entriesOf(seedId).flatMap((entry) => entry.steps),
      ...(this.recentSteps.get(seedId) ?? []),
    ];
    return [
      ...new Set(
        steps
          .filter((step) => step.sendingAt !== null && (step.endedAt ?? Infinity) >= since)
          .flatMap((step) => [step.sourceNodeId, step.targetNodeId]),
      ),
    ];
  }

  movesOf(seedId: string, actionId: string): PlacementGateMove[] {
    const entry = this.cache.get(seedId)?.get(actionId);
    if (entry?.action.state !== 'running') return [];
    const first = new Map<string, number>();
    const sent = (nodeId: string, at: number) =>
      first.set(nodeId, Math.min(first.get(nodeId) ?? at, at));
    for (const step of entry.steps) {
      if (step.sendingAt === null) continue;
      sent(step.sourceNodeId, step.sendingAt);
      sent(step.targetNodeId, step.sendingAt);
    }
    return [...first].map(([nodeId, sentAt]) => ({ nodeId, sentAt }));
  }

  async budgetOf(
    seedId: string,
    now = this.now(),
  ): Promise<{ jobsUsed: number; bytesUsed: number }> {
    const steps = await this.store.placementStepsSince(seedId, now - PLACEMENT_BUDGET_WINDOW_MS);
    if (steps.length > 0) this.recentSteps.set(seedId, steps);
    else this.recentSteps.delete(seedId);
    return budgetUse(steps, now);
  }

  async cooldownOf(
    seedId: string,
    settings: Pick<PlacementSettings, 'slotCooldownDays' | 'noReturnDays'>,
    now = this.now(),
  ): Promise<ReturnType<typeof cooldownSlots>> {
    const days = Math.max(settings.slotCooldownDays, settings.noReturnDays);
    const since = now - days * 24 * 60 * 60_000;
    return cooldownSlots(await this.store.placementStepsSince(seedId, since), settings, now);
  }

  async run(
    connectionId: string,
    shardId: string,
    confirmed: readonly ConfirmedMove[],
    actor: ActivityActor,
    policy: PlacementRunPolicy,
  ): Promise<RebalanceRunResult> {
    const seedId = this.port.seedOf(connectionId);
    if (!this.takeStart(seedId)) return { status: 'blocked', blockedBy: 'migration_running' };
    try {
      const prepared = await this.port.prepareSlotMove(connectionId, shardId, confirmed);
      if (prepared.status !== 'ready') return prepared;
      const now = this.now();
      const id = this.newId();
      const plan = planOf(prepared.plan);
      const { bytesPerKey } = prepared;
      if (bytesPerKey === null) {
        return { status: 'blocked', blockedBy: 'gate', blockers: [KEY_SIZES_UNREADABLE] };
      }
      const steps = stepsOf(id, plan, (move: RebalanceMove) =>
        Math.round(move.keyCount * bytesPerKey),
      );
      const tooBig = steps
        .map((step) => placementMoveTooBig(step.bytesEstimated, policy.settings))
        .find((blocker) => blocker !== null);
      if (tooBig) return { status: 'blocked', blockedBy: 'gate', blockers: [tooBig] };
      const first = steps[0];
      if (first) {
        const spent = await this.budgetBlocker(seedId, first.bytesEstimated, policy.settings, now);
        if (spent) return { status: 'blocked', blockedBy: 'gate', blockers: [spent] };
      }
      const source = plan.projection.find((row) => row.role === 'source');
      const action: PlacementAction = {
        id,
        connectionId: seedId,
        clusterNodes: [
          ...new Set([plan.sourceShardId, ...plan.moves.map((move) => move.targetShardId)]),
        ],
        kind: 'spread',
        state: 'approved',
        modeAtCreation: policy.mode === 'auto' ? 'approve' : policy.mode,
        plan,
        settingsSnapshot: policy.settings,
        policyVersion: policy.version,
        gateDecisions: [],
        approvedBy: {
          source: 'ui',
          userId: actor.userId,
          email: actor.email,
          via: actor.via,
          tokenId: actor.tokenId,
        },
        proposedBy: null,
        loadBefore: this.loadBeforeOf(seedId, policy, now),
        loadProjected: source ? { projectedRatio: source.after.ratio } : null,
        loadMeasured: null,
        verdict: null,
        sourceShardId: plan.sourceShardId,
        rollbackOf: null,
        rolledBackBy: null,
        createdAt: now,
        approvedAt: now,
        startedAt: null,
        endedAt: null,
        verifiedAt: null,
        anomalyEventIds: [],
        message: null,
      };
      const opened = first ? await this.firstStepDecision({ action, steps }, first, now) : null;
      if (opened && !opened.result.allowed) {
        return { status: 'blocked', blockedBy: 'gate', blockers: opened.result.blockers };
      }
      const stored = await this.store.createPlacementActionIfNoneOpen(
        { ...action, approvedAt: this.now(), gateDecisions: opened ? [opened] : [] },
        steps,
      );
      if (!stored) return await this.openActionOf(seedId, plan.sourceShardId);
      const created = this.remember({ action: stored, steps });
      return await this.launch(created, actor, connectionId, prepared, policy.settings);
    } finally {
      this.starting.delete(seedId);
    }
  }

  private async openActionOf(seedId: string, sourceShardId: string): Promise<RebalanceRunResult> {
    const open = (await this.store.listOpenPlacementActions()).find(
      (each) => each.connectionId === seedId && each.sourceShardId === sourceShardId,
    );
    return open
      ? { status: 'open_action', actionId: open.id, state: open.state }
      : { status: 'blocked', blockedBy: 'migration_running' };
  }

  private async launch(
    created: Entry,
    actor: ActivityActor,
    connectionId: string,
    prepared: Pick<SlotMovePrepared, 'nodes' | 'jobsBefore'>,
    limits: PlacementBudgetLimits,
  ): Promise<RebalanceRunResult> {
    const seedId = created.action.connectionId;
    const { id } = created.action;
    try {
      const started = await this.start(created);
      if (!started) {
        const current = this.entryOf(seedId, id);
        if (current.action.state === 'running') {
          return { status: 'started', run: actionRunView(current.action, current.steps) };
        }
        const { message } = current.action;
        return message && message !== NODE_HELD
          ? { status: 'refused', message }
          : { status: 'blocked', blockedBy: 'migration_running' };
      }
      const result = await this.send(started, started.steps[0], actor, {
        connectionId,
        nodes: prepared.nodes,
        jobsBefore: prepared.jobsBefore,
        limits,
        retry: false,
      });
      return await this.settleStart(seedId, id, result);
    } catch (err) {
      await this.abandon(seedId, id, `Could not start: ${errorText(err)}`);
      throw err;
    }
  }

  /**
   * The safety checks for the first step, with its own estimated bytes, before
   * anything is stored or approved. The plan gate in front of it counts no bytes
   * per target, so without this a one-step plan was never checked against its own
   * size. The decision is stored as the action's first, so its warnings are on record.
   */
  private async firstStepDecision(
    entry: Entry,
    step: PlacementStep,
    now: number,
  ): Promise<PlacementGateDecision> {
    const { gate } = await this.checkStep(entry, step);
    return { at: now, stepIndex: step.index, result: gate };
  }

  private async budgetBlocker(
    seedId: string,
    bytesEstimated: number,
    settings: PlacementSettings,
    now: number,
  ): Promise<PlacementBlocker | null> {
    let budget: { jobsUsed: number; bytesUsed: number };
    try {
      budget = await this.budgetOf(seedId, now);
    } catch (err) {
      this.warn(`Could not read the hourly budget of ${seedId}: ${errorText(err)}`);
      return BUDGET_UNREADABLE;
    }
    return placementBudgetSpent(budget, bytesEstimated, settings) ? PLACEMENT_BUDGET_USED : null;
  }

  async approve(
    actionId: string,
    confirmed: readonly ConfirmedMove[],
    actor: ActivityActor,
    source: PlacementApprover['source'],
    policy: PlacementRunPolicy,
    checked?: Entry,
  ): Promise<PlacementApproveResult> {
    const read = checked ?? (await this.store.getPlacementAction(actionId));
    if (!read) return { status: 'not_found' };
    const refused = checked ? null : await this.checkProposal(read, confirmed);
    if (refused) return refused;
    const proposal = read.action;
    const seedId = proposal.connectionId;
    if (!this.takeStart(seedId)) return { status: 'blocked', blockedBy: 'migration_running' };
    try {
      const prepared = await this.port.prepareSlotMove(seedId, proposal.sourceShardId, confirmed, {
        part: true,
      });
      if (prepared.status === 'changed') {
        await this.expireProposal(
          proposal.id,
          placementProposalEndedMessage(prepared.reason) ?? PLACEMENT_PROPOSAL_PLAN_CHANGED,
        );
      }
      if (prepared.status !== 'ready') return prepared;
      const { bytesPerKey } = prepared;
      if (bytesPerKey === null) {
        return { status: 'blocked', blockedBy: 'gate', blockers: [KEY_SIZES_UNREADABLE] };
      }
      const bytes = read.steps.map((step) => Math.round(step.keysMoved * bytesPerKey));
      const tooBig = bytes
        .map((each) => placementMoveTooBig(each, policy.settings))
        .find((blocker) => blocker !== null);
      if (tooBig) return { status: 'blocked', blockedBy: 'gate', blockers: [tooBig] };
      const now = this.now();
      if (bytes.length > 0) {
        const spent = await this.budgetBlocker(seedId, bytes[0], policy.settings, now);
        if (spent) return { status: 'blocked', blockedBy: 'gate', blockers: [spent] };
      }
      const held = await this.heldNode(proposal, HELD_PROPOSAL);
      if (held) return { status: 'blocked', blockedBy: 'gate', blockers: [held] };
      const first = [...read.steps].sort((a, b) => a.index - b.index)[0];
      const opened = first
        ? await this.firstStepDecision(
            read,
            { ...first, bytesEstimated: bytes[first.index] ?? first.bytesEstimated },
            now,
          )
        : null;
      if (opened && !opened.result.allowed) {
        return { status: 'blocked', blockedBy: 'gate', blockers: opened.result.blockers };
      }
      const approved = await this.store.transitionPlacementAction(actionId, ['proposed'], {
        state: 'approved',
        gateDecisions: opened ? [...proposal.gateDecisions, opened] : proposal.gateDecisions,
        approvedBy: {
          source,
          userId: actor.userId,
          email: actor.email,
          via: actor.via,
          tokenId: actor.tokenId,
        },
        approvedAt: now,
        settingsSnapshot: policy.settings,
        policyVersion: policy.version,
        loadBefore: this.loadBeforeOf(seedId, policy, now),
      });
      if (!approved) {
        const current = await this.store.getPlacementAction(actionId);
        if (current?.action.state === 'proposed') {
          return { status: 'blocked', blockedBy: 'migration_running' };
        }
        return current
          ? { status: 'not_proposed', state: current.action.state }
          : { status: 'not_found' };
      }
      const steps: PlacementStep[] = [];
      for (const step of read.steps) {
        const bytesEstimated = bytes[step.index] ?? step.bytesEstimated;
        const written =
          bytesEstimated === step.bytesEstimated
            ? step
            : await this.writeStep(actionId, step.index, ['planned'], {
                bytesEstimated,
              });
        steps.push(written ?? step);
      }
      const entry = this.remember({ action: approved, steps });
      const result = await this.launch(entry, actor, seedId, prepared, policy.settings);
      if (result.status !== 'blocked') return result;
      const { action } = this.entryOf(seedId, actionId);
      return action.state === 'expired' && action.message === NODE_HELD
        ? { status: 'not_proposed', state: action.state, message: PROPOSAL_NODE_HELD }
        : result;
    } finally {
      this.starting.delete(seedId);
    }
  }

  private async heldNode(
    proposal: PlacementAction,
    what: { node: string; then: string },
  ): Promise<PlacementBlocker | null> {
    const nodes = new Set(proposal.clusterNodes);
    for (const holder of await this.store.listOpenPlacementActions()) {
      if (holder.id === proposal.id || !holdsPlacementLocks(holder.state)) continue;
      const nodeId = holder.clusterNodes.find((each) => nodes.has(each));
      if (nodeId === undefined) continue;
      const source = nodeId === proposal.sourceShardId;
      const address = source
        ? (proposal.plan as Partial<RebalancePlan> | null)?.projection?.find(
            (row) => row.role === 'source',
          )?.nodeAddr
        : plannedMovesOf(proposal).find((move) => move.targetShardId === nodeId)?.targetAddr;
      const state = HOLDING[holder.state] ?? holder.state;
      return {
        kind: 'migration_running',
        scope: source ? 'source' : 'target',
        nodeId,
        detail: `Placement action ${holder.id} is ${state} on ${address ?? nodeId}, ${what.node}, ${what.then}`,
      };
    }
    return null;
  }

  async reject(actionId: string): Promise<PlacementRejectResult> {
    const read = await this.store.getPlacementAction(actionId);
    if (!read) return { status: 'not_found' };
    const rejected = await this.store.transitionPlacementAction(actionId, ['proposed'], {
      state: 'rejected',
    });
    if (!rejected) {
      const current = await this.store.getPlacementAction(actionId);
      return current
        ? { status: 'not_proposed', state: current.action.state }
        : { status: 'not_found' };
    }
    const left = await this.cancelPlanned(
      this.remember({ ...read, action: rejected }),
      NOT_SENT.rejected,
    );
    return { status: 'rejected', action: left.entry.action };
  }

  async expireProposal(actionId: string, message: string): Promise<PlacementAction | null> {
    const expired = await this.store.transitionPlacementAction(actionId, ['proposed'], {
      state: 'expired',
      message,
    });
    if (!expired) return null;
    const read = await this.store.getPlacementAction(actionId);
    if (read) {
      await this.cancelPlanned(
        this.remember({ ...read, action: expired }),
        PLACEMENT_PROPOSAL_NOT_SENT,
      );
    }
    return expired;
  }

  async checkProposal(
    read: Entry,
    confirmed: readonly ConfirmedMove[],
  ): Promise<PlacementProposalRefusal | null> {
    const proposal = read.action;
    if (proposal.state !== 'proposed') return { status: 'not_proposed', state: proposal.state };
    if (this.now() - proposal.createdAt >= PLACEMENT_PROPOSAL_TTL_MS) {
      const expired = await this.expireProposal(proposal.id, PLACEMENT_PROPOSAL_TIMED_OUT);
      if (expired) return { status: 'not_proposed', state: expired.state };
      const current = await this.store.getPlacementAction(proposal.id);
      return current
        ? { status: 'not_proposed', state: current.action.state }
        : { status: 'not_found' };
    }
    if (!sameMovesInAnyOrder(proposal.plan as RebalancePlan, confirmed)) {
      return { status: 'changed', reason: 'plan_changed' };
    }
    return null;
  }

  async cancelAction(actionId: string, actor: ActivityActor): Promise<PlacementActionCancelResult> {
    const read = await this.store.getPlacementAction(actionId);
    if (!read) return { status: 'not_found' };
    if (!OPEN_RUN_STATES.has(read.action.state)) {
      const open = await this.openRollbackOf([read]);
      return open ? { status: 'rolling_back', rollbackActionId: open } : { status: 'not_running' };
    }
    return this.cancelSource(read.action.connectionId, read.action.sourceShardId, actor, actionId);
  }

  async previewRollback(actionId: string): Promise<PlacementRollbackPreview> {
    const read = await this.store.getPlacementAction(actionId);
    if (!read) return { status: 'not_found' };
    let slots: SlotMoveRead;
    try {
      slots = await this.port.readSlotMoves(read.action.connectionId);
    } catch (err) {
      this.warn(
        `Could not read the cluster to preview the rollback of ${actionId}: ${errorText(err)}`,
      );
      return { status: 'blocked', blockedBy: 'gate', blockers: CLUSTER_UNREADABLE.blockers };
    }
    const ownerOf = ownerIn(slots.nodes);
    const reason = await this.rollbackRefusalOf(read, ownerOf);
    if (reason) return { status: 'cannot_roll_back', reason };
    const steps = rollbackStepsOf(actionId, read.action, read.steps, ownerOf);
    return { status: 'ready', plan: rollbackPlanOf(read.action, steps) };
  }

  private linkedRollbackOf(action: PlacementAction): Promise<Entry | null> {
    if (action.kind === 'rollback' || action.rolledBackBy === null) return Promise.resolve(null);
    return this.store.getPlacementAction(action.rolledBackBy);
  }

  private async rollbackRefusalOf(
    read: Entry,
    ownerOf: (slot: number) => string | undefined,
  ): Promise<PlacementRollbackRefusal | null> {
    const previous = (await this.linkedRollbackOf(read.action))?.action.state ?? null;
    return rollbackRefusal(read.action, read.steps, ownerOf, this.now(), previous);
  }

  async rollbackAction(
    actionId: string,
    actor: ActivityActor,
    source: PlacementApprover['source'],
  ): Promise<PlacementRollbackResult> {
    const known = await this.store.getPlacementAction(actionId);
    if (!known) return { status: 'not_found' };
    const seedId = known.action.connectionId;
    if (!this.takeStart(seedId)) return { status: 'blocked', blockedBy: 'migration_running' };
    try {
      const read = (await this.store.getPlacementAction(actionId)) ?? known;
      let slots: SlotMoveRead;
      try {
        slots = await this.port.readSlotMoves(seedId);
      } catch (err) {
        this.warn(`Could not read the cluster to roll back ${actionId}: ${errorText(err)}`);
        return { status: 'blocked', blockedBy: 'gate', blockers: CLUSTER_UNREADABLE.blockers };
      }
      const now = this.now();
      const ownerOf = ownerIn(slots.nodes);
      const reason = await this.rollbackRefusalOf(read, ownerOf);
      if (reason) return { status: 'cannot_roll_back', reason };
      const held = await this.heldNode(read.action, HELD_ROLLBACK);
      if (held) return { status: 'blocked', blockedBy: 'gate', blockers: [held] };
      const id = this.newId();
      const steps = rollbackStepsOf(id, read.action, read.steps, ownerOf);
      const rollback = rollbackActionOf(
        id,
        read.action,
        steps,
        {
          source,
          userId: actor.userId,
          email: actor.email,
          via: actor.via,
          tokenId: actor.tokenId,
        },
        now,
      );
      const { gate, limits } = await this.checkStep({ action: rollback, steps }, steps[0]);
      if (!gate.allowed || !limits) {
        return { status: 'blocked', blockedBy: 'gate', blockers: gate.blockers };
      }
      const linked = await this.store.createPlacementRollback(rollback, steps, {
        from: PLACEMENT_ROLLBACK_RETRYABLE.includes(read.action.state)
          ? PLACEMENT_ROLLBACK_RETRYABLE
          : [read.action.state],
        rolledBackBy: read.action.rolledBackBy,
      });
      if (!linked) return { status: 'cannot_roll_back', reason: 'state' };
      const created = this.remember({ action: linked.rollback, steps });
      this.remember({ action: linked.original, steps: read.steps });
      return await this.launch(
        created,
        actor,
        seedId,
        { nodes: slots.nodes, jobsBefore: jobNamesOf(slots.report) },
        limits,
      );
    } finally {
      this.starting.delete(seedId);
    }
  }

  private async settleStart(
    seedId: string,
    id: string,
    result: RebalanceRunResult,
  ): Promise<RebalanceRunResult> {
    if (result.status === 'started') return result;
    const current = await this.reread(this.entryOf(seedId, id));
    if (current.steps.some((step) => step.sendingAt !== null)) {
      return result.status === 'blocked'
        ? { status: 'started', run: actionRunView(current.action, current.steps) }
        : result;
    }
    if (!OPEN_RUN_STATES.has(current.action.state)) return result;
    if (result.status === 'blocked' && result.blockedBy === 'gate') {
      await this.end(current, 'expired', result.blockers?.[0]?.detail ?? BUDGET_TAKEN.detail);
    } else {
      await this.end(current, 'failed', startFailure(result));
    }
    return result;
  }

  private async abandon(seedId: string, id: string, message: string): Promise<void> {
    try {
      const current = await this.reread(this.entryOf(seedId, id));
      if (!OPEN_RUN_STATES.has(current.action.state)) return;
      if (current.steps.some((step) => step.sendingAt !== null)) return;
      await this.end(current, 'failed', message);
    } catch (err) {
      this.warn(`Could not end placement action ${id} after a failed start: ${errorText(err)}`);
    }
  }

  private async start(entry: Entry): Promise<Entry | null> {
    if (this.removed.has(entry.action.connectionId)) {
      await this.endUnstarted(
        entry,
        entry.action.kind === 'rollback' ? 'aborted' : 'expired',
        CONNECTION_REMOVED,
      );
      return null;
    }
    const startedAt = this.now();
    const running = await this.store.transitionPlacementAction(entry.action.id, ['approved'], {
      state: 'running',
      startedAt,
    });
    if (running) {
      return this.withAction(entry, running);
    }
    const current = await this.store.getPlacementAction(entry.action.id);
    if (current?.action.state === 'approved') {
      await this.endUnstarted(entry, 'expired', NODE_HELD);
    } else if (current) {
      this.remember(current);
    }
    return null;
  }

  private async send(
    entry: Entry,
    step: PlacementStep,
    actor: ActivityActor,
    read: {
      connectionId: string;
      nodes: readonly SlotMoveNode[];
      jobsBefore: string[];
      limits: PlacementBudgetLimits;
      retry: boolean;
    },
  ): Promise<RebalanceRunResult> {
    const { action } = entry;
    const seedId = action.connectionId;
    const view = () =>
      actionRunView(this.entryOf(seedId, action.id).action, this.entryOf(seedId, action.id).steps);
    if (this.stopped) return { status: 'refused', message: SHUTTING_DOWN };
    const source = read.nodes.find((node) => node.id === step.sourceNodeId);
    if (!source) {
      await this.dropStep(entry, step, 'The source node is no longer listed.');
      return { status: 'changed', reason: 'source_unhealthy' };
    }
    const claimed = await this.store.claimPlacementStep(action.id, step.index, {
      jobsBefore: read.jobsBefore,
      sendingAt: this.now(),
      requireAuto: placementAutoBudget(action),
    });
    if (!claimed) return { status: 'blocked', blockedBy: 'migration_running' };
    let current = this.withStep(entry, claimed);
    const giveBack = async () => {
      const back = await this.writeStep(
        action.id,
        step.index,
        ['sending'],
        { state: 'planned', sendingAt: null, jobsBefore: null },
        { claimOrder: claimed.claimOrder, sendingAt: claimed.sendingAt },
      );
      if (back) current = this.withStep(current, back);
    };
    try {
      let overBudget: PlacementBlocker | null;
      try {
        overBudget =
          action.kind === 'rollback' ? null : await this.overBudget(action, claimed, read.limits);
      } catch (err) {
        this.warn(
          `Could not recount the hourly budget for step ${step.index} of placement action ${action.id}: ${errorText(err)}`,
        );
        overBudget = BUDGET_UNREADABLE;
      }
      if (overBudget) {
        await giveBack();
        const blocked = { allowed: false, blockers: [overBudget], warnings: [] };
        await this.recordGate(current, step.index, blocked, this.now(), { givenBack: true });
        return { status: 'blocked', blockedBy: 'gate', blockers: [overBudget] };
      }
      const fresh = await this.store.getPlacementAction(action.id);
      // A monitor can skip past a step held by a full target, so two monitors can
      // claim different steps of one action. The claim order breaks the tie: a claim
      // gives itself back when another step is running, or was claimed before it. It
      // also gives itself back inside the pause after another step finished, as the pause
      // `nextMove` checked came from a snapshot taken before the claim.
      const claimedAt = this.now();
      const sibling = fresh?.steps.find(
        (each) =>
          each.index !== step.index &&
          ((each.state === 'done' &&
            each.endedAt !== null &&
            claimedAt - each.endedAt < PLACEMENT_STEP_PAUSE_MS) ||
            each.state === 'running' ||
            (each.state === 'sending' &&
              (each.claimOrder === null ||
                claimed.claimOrder === null ||
                each.claimOrder < claimed.claimOrder))),
      );
      if (sibling) {
        await giveBack();
        return { status: 'blocked', blockedBy: 'migration_running' };
      }
      const asked = fresh?.steps.find((each) => each.index === step.index);
      if (fresh && asked && asked.cancelRequestedAt !== null) {
        const dropped = await this.writeStep(action.id, step.index, ['sending'], {
          state: 'cancelled',
          sendingAt: null,
          job: { state: 'cancelled', message: NOT_SENT.aborted },
          endedAt: this.now(),
        });
        if (dropped) current = this.withStep(this.remember(fresh), dropped);
        await this.end(current, 'aborted', PLACEMENT_CANCELLED);
        return { status: 'refused', message: NOT_SENT.aborted };
      }
      if (this.stopped) {
        await giveBack();
        return { status: 'refused', message: SHUTTING_DOWN };
      }
    } catch (err) {
      await giveBack().catch(() => undefined);
      throw err;
    }
    const baselined = await this.storeExportBaseline(current, claimed, read.connectionId);
    if (baselined !== claimed) current = this.withStep(current, baselined);
    // stop() can finish while the baseline read is pending.
    if (this.stopped) {
      await giveBack();
      return { status: 'refused', message: SHUTTING_DOWN };
    }
    const call = await this.port.sendMigrateSlots(read.connectionId, source, {
      targetNodeId: step.targetNodeId,
      ranges: step.ranges,
    });
    try {
      return await this.afterSend(current, baselined, actor, read, source, call, view);
    } catch (err) {
      this.warn(
        `Could not store the send of step ${step.index} of placement action ${action.id}: ${errorText(err)}`,
      );
      if (call.status === 'sent' || call.status === 'maybe_sent') {
        return { status: 'started', run: view() };
      }
      return {
        status: 'refused',
        message: call.message,
        ...(call.status === 'reply_error' ? { serverReply: true } : {}),
      };
    }
  }

  /**
   * Reads the source's disconnect counter before MIGRATESLOTS goes out, so a link closed before the
   * first follow still shows as a rise. A failed or slow read never holds the send back.
   */
  private async storeExportBaseline(
    entry: Entry,
    step: PlacementStep,
    connectionId: string,
  ): Promise<PlacementStep> {
    if (!this.port.readExportState) return step;
    try {
      const read = await this.port
        .readExportState(connectionId, step.sourceNodeId)
        .catch(() => null);
      if (!read || typeof read.disconnections !== 'number') return step;
      const written = await this.writeStep(
        entry.action.id,
        step.index,
        ['sending'],
        {
          job: {
            ...(step.job ?? { state: 'starting' }),
            exportDisconnectsBefore: read.disconnections,
          },
        },
        { claimOrder: step.claimOrder, sendingAt: step.sendingAt },
      );
      return written ?? step;
    } catch (err) {
      this.warn(
        `Could not store the export buffer baseline of step ${step.index} of placement action ${entry.action.id}: ${errorText(err)}`,
      );
      return step;
    }
  }

  private async afterSend(
    entry: Entry,
    step: PlacementStep,
    actor: ActivityActor,
    read: { connectionId: string; retry: boolean },
    source: SlotMoveNode,
    call: SlotMoveCall,
    view: () => RebalanceRunView,
  ): Promise<RebalanceRunResult> {
    const { action } = entry;
    const seedId = action.connectionId;
    let current = entry;
    const now = this.now();
    this.record(
      actor,
      'placement.action.start',
      START_STATUS[call.status],
      read.connectionId,
      action,
      {
        step: step.index,
        sourceShardId: action.sourceShardId,
        targetShardId: step.targetShardId,
        slots: countSlots(step.ranges),
        outcome: call.status,
        ...(call.status === 'sent' ? {} : { message: call.message }),
      },
    );
    if (call.status === 'not_sent' && read.retry) {
      const back = await this.writeStep(action.id, step.index, ['sending'], {
        state: 'planned',
        sendingAt: null,
        jobsBefore: null,
        job: { state: 'planned', message: call.message, unreadSince: step.job?.unreadSince ?? now },
      });
      if (back) current = this.withStep(current, back);
      return { status: 'refused', message: call.message };
    }
    if (call.status === 'not_sent') {
      const reset = await this.writeStep(action.id, step.index, ['sending'], {
        state: 'cancelled',
        sendingAt: null,
        job: { state: 'cancelled', message: call.message },
        endedAt: now,
      });
      if (reset) current = this.withStep(current, reset);
      await this.end(current, 'failed', call.message);
      return { status: 'refused', message: call.message };
    }
    if (call.status === 'reply_error') {
      if (action.kind !== 'rollback') {
        this.port.refusePlan(read.connectionId, step.sourceNodeId, plannedMovesOf(action));
      }
      const failed = await this.writeStep(action.id, step.index, ['sending'], {
        state: 'failed',
        job: { state: 'failed', message: call.message },
        endedAt: now,
      });
      if (failed) current = this.withStep(current, failed);
      await this.end(current, 'failed', call.message);
      return { status: 'refused', message: call.message, serverReply: true };
    }
    this.port.slotMoveStarted(read.connectionId);
    this.followedAt.delete(seedId);
    const running = await this
      .writeStep(action.id, step.index, ['sending'], {
        state: 'running',
        startedAt: now,
        job:
          call.status === 'maybe_sent'
            ? { ...sentFieldsOf(step), state: 'starting', message: call.message }
            : { ...sentFieldsOf(step), state: 'starting' },
      })
      .catch((err: unknown) => {
        this.warn(
          `Could not store the send of step ${step.index} of placement action ${action.id}: ${errorText(err)}`,
        );
        return null;
      });
    if (running) current = this.withStep(current, running);
    const marked = running ?? (await this.markedStep(current, step.index));
    if (marked && marked.cancelRequestedAt !== null) {
      current = await this.cancelAfterSend(current, marked, read.connectionId, source);
    }
    current = await this.raiseEvent(current, read.connectionId, running ?? step);
    if (call.status === 'maybe_sent') {
      if (action.kind !== 'rollback') {
        this.port.refusePlan(read.connectionId, step.sourceNodeId, plannedMovesOf(action));
      }
    }
    return { status: 'started', run: view() };
  }

  private async markedStep(entry: Entry, index: number): Promise<PlacementStep | undefined> {
    const fresh = await this.store.getPlacementAction(entry.action.id).catch(() => null);
    const steps = fresh
      ? this.remember(fresh).steps
      : this.entryOf(entry.action.connectionId, entry.action.id).steps;
    return steps.find((each) => each.index === index);
  }

  private async cancelAfterSend(
    entry: Entry,
    step: PlacementStep,
    connectionId: string,
    source: SlotMoveNode,
  ): Promise<Entry> {
    const call = await this.port.cancelSlotMigrations(connectionId, source);
    this.port.slotMoveEnded(connectionId);
    this.followedAt.delete(entry.action.connectionId);
    let current = entry;
    if (call.status === 'sent' || call.status === 'maybe_sent') {
      if (step.cancelAcceptedAt === null) {
        const accepted = await this.writeStep(
          entry.action.id,
          step.index,
          LIVE_STEP,
          { cancelAcceptedAt: this.now() },
        );
        if (accepted) current = this.withStep(current, accepted);
      }
    } else {
      this.warn(
        `Could not cancel step ${step.index} of placement action ${entry.action.id} after its send: ${call.message}`,
      );
    }
    return (await this.cancelPlanned(current, NOT_SENT.aborted)).entry;
  }

  private async overBudget(
    action: PlacementAction,
    claimed: PlacementStep,
    limits: PlacementBudgetLimits,
  ): Promise<PlacementBlocker | null> {
    const now = this.now();
    const steps = await this.store.placementStepsSince(
      action.connectionId,
      now - PLACEMENT_BUDGET_WINDOW_MS,
    );
    const before = steps.filter(
      (each) =>
        (each.actionId !== claimed.actionId || each.index !== claimed.index) &&
        (each.claimOrder === null ||
          claimed.claimOrder === null ||
          each.claimOrder < claimed.claimOrder),
    );
    const over = (counted: readonly PlacementStep[]) => {
      const used = budgetUse(counted, now);
      return (
        used.jobsUsed + 1 > limits.maxMigrationsPerHour ||
        used.bytesUsed + claimed.bytesEstimated > limits.maxBytesPerHour
      );
    };
    if (!over(before)) return null;
    if (!over(before.filter((each) => each.state !== 'sending'))) return BUDGET_TAKEN;
    return placementAutoBudget(action) ? PLACEMENT_AUTO_BUDGET_USED : PLACEMENT_BUDGET_USED;
  }

  private entryOf(seedId: string, actionId: string): Entry {
    const entry = this.cache.get(seedId)?.get(actionId);
    if (!entry) throw new Error(`placement action ${actionId} is not cached`);
    return entry;
  }

  private async dropStep(entry: Entry, step: PlacementStep, message: string): Promise<Entry> {
    return (await this.tryDrop(entry, step, message)).entry;
  }

  private async tryDrop(
    entry: Entry,
    step: PlacementStep,
    message: string,
  ): Promise<{ entry: Entry; dropped: boolean }> {
    const dropped = await this.writeStep(entry.action.id, step.index, ['planned'], {
      state: 'cancelled',
      job: { state: 'cancelled', message },
      endedAt: this.now(),
    });
    return dropped
      ? { entry: this.withStep(entry, dropped), dropped: true }
      : { entry, dropped: false };
  }

  private async reread(entry: Entry): Promise<Entry> {
    const read = await this.store.getPlacementAction(entry.action.id);
    return read ? this.remember(read) : entry;
  }

  private async end(
    entry: Entry,
    state: EndState,
    message: string | null,
    patch: Partial<PlacementAction> = {},
  ): Promise<Entry> {
    const final = rollsBack(entry.action) ? ROLLBACK_END[state] : state;
    const left = await this.cancelPlanned(entry, NOT_SENT[final]);
    if (!left.complete) return this.reread(left.entry);
    const ended = await this.store.transitionPlacementAction(
      entry.action.id,
      [entry.action.state],
      { ...patch, state: final, ...(message === null ? {} : { message }) },
    );
    if (!ended) return this.reread(left.entry);
    // The start is known from the id stored with the terminal write, or from the
    // id this runner raised and could not store yet. A step recovered from sending
    // has no startedAt, so the steps cannot tell.
    const heldStart = this.startUnstored.delete(ended.id);
    const started = ended.anomalyEventIds.length > 0 || heldStart;
    await this.closeEvents(ended);
    const rollback = ended.kind === 'rollback';
    if (rollback) await this.announce(movedOf(ended, left.entry.steps));
    else {
      const steps = started ? await this.committedSteps(ended.id, left.entry.steps) : undefined;
      await this.announce(ended, undefined, steps);
    }
    if (rollback) await this.endRolledBack(ended, left.entry.steps);
    return this.withAction(left.entry, ended);
  }

  async settledRollbacks(actions: PlacementAction[]): Promise<PlacementAction[]> {
    const settled: PlacementAction[] = [];
    for (const action of actions) {
      settled.push(
        PLACEMENT_ROLLBACK_RETRYABLE.includes(action.state)
          ? (await this.settledRollback(action)).action
          : action,
      );
    }
    return settled;
  }

  private async settledRollback(
    action: PlacementAction,
  ): Promise<{ action: PlacementAction; rollback: PlacementAction | null }> {
    const failed = (err: unknown) =>
      this.warn(
        `Could not settle the rollback of placement action ${action.id}: ${errorText(err)}`,
      );
    let read: Entry | null;
    try {
      read = await this.linkedRollbackOf(action);
    } catch (err) {
      failed(err);
      return { action, rollback: null };
    }
    if (!read) return { action, rollback: null };
    const rollback = read.action;
    if (
      !PLACEMENT_ROLLBACK_RETRYABLE.includes(action.state) ||
      rollback.approvedBy?.source === 'system' ||
      !TERMINAL_ACTION.has(rollback.state) ||
      rollback.state === action.state
    ) {
      return { action, rollback };
    }
    try {
      await this.endRolledBack(rollback, read.steps);
      const settled = (await this.store.getPlacementAction(action.id))?.action ?? action;
      if (settled.rolledBackBy !== rollback.id) return this.settledRollback(settled);
      return { action: settled, rollback };
    } catch (err) {
      failed(err);
      return { action, rollback };
    }
  }

  private async endRolledBack(
    rollback: PlacementAction,
    steps: readonly PlacementStep[],
  ): Promise<void> {
    if (rollback.rollbackOf === null) return;
    const system = rollback.approvedBy?.source === 'system';
    const ended = await this.store.transitionPlacementAction(
      rollback.rollbackOf,
      system ? ['rolling_back'] : ['rolling_back', ...PLACEMENT_ROLLBACK_RETRYABLE],
      {
        state: rollback.state,
        ...(rollback.message === null ? {} : { message: rollback.message }),
      },
      { rolledBackBy: rollback.id },
    );
    if (!ended) return;
    const read = await this.store.getPlacementAction(ended.id);
    if (read) this.remember(read);
    await this.closeEvents(ended);
    if (system) await this.announce(ended, movedOf(rollback, steps));
  }

  private async rollBack(entry: Entry): Promise<Entry> {
    const { action } = entry;
    const id = action.rolledBackBy;
    if (id === null) return entry;
    const seedId = action.connectionId;
    const known = this.cache.get(seedId)?.get(id) ?? (await this.store.getPlacementAction(id));
    if (known) {
      const rollback = this.remember(known);
      if (TERMINAL_ACTION.has(rollback.action.state)) {
        await this.endRolledBack(rollback.action, rollback.steps);
      }
      return this.entryOf(seedId, action.id);
    }
    const late = () =>
      action.verifiedAt !== null && this.now() - action.verifiedAt >= PLACEMENT_ROLLBACK_BLOCKED_MS;
    if (late()) return this.endUnsent(entry, id, 'rollback_failed', ROLLBACK_NOT_STARTED);
    let slots: SlotMoveRead;
    try {
      slots = await this.port.readSlotMoves(seedId);
    } catch (err) {
      this.warn(`Could not read the cluster to roll back ${action.id}: ${errorText(err)}`);
      return entry;
    }
    if (late()) return this.endUnsent(entry, id, 'rollback_failed', ROLLBACK_NOT_STARTED);
    if (!entry.steps.some((step) => step.state === 'done')) {
      return this.endUnsent(entry, id, 'rollback_failed', NOTHING_TO_ROLL_BACK);
    }
    const ownerOf = ownerIn(slots.nodes);
    const layout = movedSlotsLayout(entry.steps, ownerOf);
    if (layout === 'moved') {
      return this.endUnsent(entry, id, 'rollback_failed', ROLLBACK_SLOTS_MOVED);
    }
    if (layout === 'back') return this.endUnsent(entry, id, 'rolled_back', ROLLBACK_ALREADY_BACK);
    const steps = rollbackStepsOf(id, action, entry.steps, ownerOf);
    const rollback = rollbackActionOf(id, action, steps, SYSTEM_APPROVER, this.now());
    try {
      this.remember({ action: await this.store.createPlacementAction(rollback, steps), steps });
    } catch (err) {
      await this.rollbackNotStored(action.id, id, err);
    }
    return entry;
  }

  private async rollbackNotStored(actionId: string, id: string, err: unknown): Promise<void> {
    const stored = await this.store.getPlacementAction(id).catch(() => null);
    if (stored) {
      this.debug(`Rollback ${id} of placement action ${actionId} was stored by another monitor first.`);
      return;
    }
    this.warn(`Could not store the rollback of placement action ${actionId}: ${errorText(err)}`);
  }

  private async endUnsent(
    entry: Entry,
    id: string,
    state: 'rollback_failed' | 'rolled_back',
    message: string,
  ): Promise<Entry> {
    const { action } = entry;
    const now = this.now();
    const ended: PlacementAction = {
      ...rollbackActionOf(id, action, [], SYSTEM_APPROVER, now),
      state,
      endedAt: now,
      message,
    };
    let created: PlacementAction;
    try {
      created = await this.store.createPlacementAction(ended, []);
    } catch (err) {
      await this.rollbackNotStored(action.id, id, err);
      return entry;
    }
    this.remember({ action: created, steps: [] });
    await this.endRolledBack(created, []);
    return this.entryOf(action.connectionId, action.id);
  }

  private async patchStep(
    entry: Entry,
    step: PlacementStep,
    next: PlacementStep,
    from: readonly PlacementStepState[],
  ): Promise<Entry> {
    const patch: PlacementStepPatch = {};
    if (next.state !== step.state) patch.state = next.state;
    if (JSON.stringify(next.job) !== JSON.stringify(step.job)) patch.job = next.job;
    if (next.endedAt !== step.endedAt) patch.endedAt = next.endedAt;
    if (next.startedAt !== step.startedAt) patch.startedAt = next.startedAt;
    if (Object.keys(patch).length === 0) return entry;
    const written = await this.writeStep(
      entry.action.id,
      step.index,
      from,
      patch,
      step.state === 'sending'
        ? { claimOrder: step.claimOrder, sendingAt: step.sendingAt }
        : undefined,
    );
    return written ? this.withStep(entry, written) : this.reread(entry);
  }

  /**
   * Every write to a step, one at a time per step and merged with the step as last written, so a
   * slower write built from an older copy cannot lower the export peak or drop an export field.
   */
  private writeStep(
    ...[actionId, index, from, patch, guard]: Parameters<
      PlacementRunner['store']['updatePlacementStep']
    >
  ): Promise<PlacementStep | null> {
    const key = `${actionId}:${index}`;
    const write = async () => {
      const entry = [...this.cache.values()].map((each) => each.get(actionId)).find(Boolean);
      const latest = entry?.steps.find((each) => each.index === index);
      const merged =
        patch.job && patch.state !== 'planned'
          ? { ...patch, job: mergeExportFields(latest?.job, patch.job) }
          : patch;
      const written = await this.store.updatePlacementStep(actionId, index, from, merged, guard);
      if (written && entry) this.withStep(entry, written);
      return written;
    };
    const earlier = this.stepWrites.get(key);
    const run = earlier ? earlier.then(write) : write();
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.stepWrites.set(key, settled);
    void settled.then(() => {
      if (this.stepWrites.get(key) === settled) this.stepWrites.delete(key);
    });
    return run;
  }

  /** Keeps the source's export buffer peak and disconnect baseline on a running step. */
  private async observeExport(
    via: string,
    seedId: string,
    actionId: string,
    index: number,
  ): Promise<void> {
    const readState = this.port.readExportState?.bind(this.port);
    const key = `${actionId}:${index}`;
    if (!readState || this.observing.has(key)) return;
    this.observing.add(key);
    try {
      const before = this.entryOf(seedId, actionId).steps.find((each) => each.index === index);
      if (!before || before.state !== 'running') return;
      const read = await readState(via, before.sourceNodeId).catch(() => null);
      if (!read) return;
      // Merge with the step as it is now: a follow may have stored a higher peak during the read.
      const entry = this.entryOf(seedId, actionId);
      const step = entry.steps.find((each) => each.index === index);
      if (!step || step.state !== 'running') return;
      const job = step.job ?? { state: 'running' };
      const patch: Partial<PlacementStepJob> = {};
      if (typeof read.bufferBytes === 'number' && read.bufferBytes > (job.exportPeakBytes ?? -1)) {
        patch.exportPeakBytes = read.bufferBytes;
      }
      if (job.exportDisconnectsBefore === undefined && typeof read.disconnections === 'number') {
        patch.exportDisconnectsBefore = read.disconnections;
      }
      if (Object.keys(patch).length === 0) return;
      await this.patchStep(entry, step, { ...step, job: { ...job, ...patch } }, ['running']);
    } catch (err) {
      this.warn(`Could not read the slot export buffer on ${seedId}: ${errorText(err)}`);
    } finally {
      this.observing.delete(key);
    }
  }

  /**
   * Names an export buffer overrun on a failed step whose link was lost. The disconnect counter is
   * read once, on the first try: a later rise could be any client's. Returns false when the limit
   * could not decide it or a write failed, so the caller can try again before the action ends.
   */
  private async classifyFailed(
    entry: Entry,
    step: PlacementStep,
    final = false,
  ): Promise<boolean> {
    const job = step.job;
    const readState = this.port.readExportState?.bind(this.port);
    if (!readState || !job || job.exportChecked || job.exportOverrun !== undefined) return true;
    const message = job.message ?? '';
    if (step.state !== 'failed' || !/^Connection lost to target/.test(message)) return true;
    const via = entry.action.connectionId;
    try {
      const first = job.exportFailureSeenAt === undefined;
      const [read, limit] = await Promise.all([
        first ? readState(via, step.sourceNodeId).catch(() => null) : Promise.resolve(null),
        (this.port.readExportLimit?.(via, step.sourceNodeId) ?? Promise.resolve(null)).catch(
          () => null,
        ),
      ]);
      let current = entry;
      let marked = job;
      if (first) {
        const after = read?.disconnections;
        marked = {
          ...job,
          exportFailureSeenAt: this.now(),
          ...(typeof after === 'number' ? { exportDisconnectsAfter: after } : {}),
        };
        current = await this.patchStep(entry, step, { ...step, job: marked }, ['failed']);
      }
      const disconnectsAfter = marked.exportDisconnectsAfter ?? null;
      const counterComparable =
        marked.exportDisconnectsBefore !== undefined && disconnectsAfter !== null;
      // With neither a counter nor a limit nothing can be concluded yet.
      if (!counterComparable && limit === null) return false;
      // A counter rise needs the limit to be tied to this move. The first counter sample is kept
      // above; only the limit is read again, until the retry window ends. Then it stays unconfirmed.
      const rose = counterComparable && disconnectsAfter > marked.exportDisconnectsBefore!;
      if (rose && limit === null && !final) return false;
      const overrun = classifyExportFailure({
        disconnectsBefore: marked.exportDisconnectsBefore,
        disconnectsAfter,
        peakBytes: marked.exportPeakBytes,
        limit,
      });
      const checked: PlacementStepJob = overrun
        ? {
            ...marked,
            exportChecked: true,
            exportOverrun: overrun,
            message: `${message} ${overrunSentence(stepSourceAddrOf(entry.action, step), overrun)}`,
          }
        : { ...marked, exportChecked: true };
      await this.patchStep(current, { ...step, job: marked }, { ...step, job: checked }, [
        'failed',
      ]);
      return true;
    } catch (err) {
      this.warn(
        `Could not check step ${step.index} of placement action ${entry.action.id} for an export buffer overrun: ${errorText(err)}`,
      );
      return false;
    }
  }

  /** Classifies every failed step before the action ends; 'retry' keeps it open for a later follow. */
  private async classifyFailedSteps(entry: Entry): Promise<Entry | 'retry'> {
    const { action } = entry;
    for (const step of entry.steps) {
      if (step.state !== 'failed') continue;
      const current = this.entryOf(action.connectionId, action.id);
      const latest = current.steps.find((each) => each.index === step.index) ?? step;
      const age = this.now() - (latest.endedAt ?? this.now());
      const final = age >= EXPORT_CLASSIFY_RETRY_MS;
      if (await this.classifyFailed(current, latest, final)) continue;
      if (!final) return 'retry';
    }
    return this.entryOf(action.connectionId, action.id);
  }

  private async reportRecoveredStart(
    entry: Entry,
    before: PlacementStep,
    connectionId: string,
  ): Promise<void> {
    if (before.state !== 'sending') return;
    const after = entry.steps.find((each) => each.index === before.index);
    if (!after || (after.state !== 'running' && after.state !== 'done')) return;
    await this.raiseEvent(entry, connectionId, after);
  }

  async followOnPoll(
    connectionId: string,
    read: { report?: RunReport; reportReadFrom?: number; nodes?: readonly RunNode[] },
  ): Promise<void> {
    const seedId = this.port.seedOf(connectionId);
    if (this.liveSteps(seedId).length === 0) return;
    const settling = this.liveSteps(seedId).some(cancelMayHaveLanded);
    try {
      await this.follow(seedId, {
        connectionId,
        report: read.report,
        reportReadFrom: read.reportReadFrom,
        nodes: settling ? undefined : read.nodes,
      });
    } catch (err) {
      this.warn(`Could not follow the slot rebalance on ${seedId}: ${errorText(err)}`);
    }
  }

  private async follow(
    seedId: string,
    options: {
      connectionId?: string;
      report?: RunReport;
      /** When the read of `report` was started. */
      reportReadFrom?: number;
      nodes?: readonly RunNode[];
      force?: boolean;
      fallback?: boolean;
      open?: readonly PlacementAction[];
      sample?: boolean;
    } = {},
  ): Promise<SlotMoveRead | undefined> {
    const entries = await this.load(seedId, options.open);
    const now = this.now();
    const live = entries.flatMap((entry) =>
      entry.steps.filter((step) => LIVE_STEP.includes(step.state)).map((step) => ({ entry, step })),
    );
    const followed = this.followedAt.get(seedId);
    const due =
      options.force ||
      options.report !== undefined ||
      followed === undefined ||
      now - followed >= (options.fallback ? FALLBACK_FOLLOW_MS : REBALANCE_FOLLOW_MS);
    let read: SlotMoveRead | undefined;
    if (live.length > 0 && due) {
      this.followedAt.set(seedId, now);
      try {
        const via = options.connectionId ?? seedId;
        // The views of a report can be as old as the start of its read.
        const readFrom = options.report ? (options.reportReadFrom ?? now) : this.now();
        if (options.report && options.nodes) {
          read = { report: options.report, nodes: [] };
        } else if (options.report) {
          const discovered = await this.port.readSlotMoves(via);
          read = { report: options.report, nodes: discovered.nodes };
        } else {
          read = await this.port.readSlotMoves(via, options.nodes);
        }
        const nodes = options.nodes ?? read.nodes;
        for (const { entry, step } of live) {
          const current = this.entryOf(seedId, entry.action.id);
          const latest = current.steps.find((each) => each.index === step.index) ?? step;
          const next =
            latest.state === 'sending'
              ? now - (latest.sendingAt ?? now) >= REBALANCE_JOB_LISTING_GRACE_MS
                ? recoverStep(latest, read.report, nodes, now, readFrom)
                : latest
              : followStep(latest, read.report, nodes, this.now(), readFrom);
          const written = await this.patchStep(current, latest, next, [latest.state]);
          await this.reportRecoveredStart(written, latest, options.connectionId ?? seedId);
          await this.observeExport(via, seedId, entry.action.id, step.index);
          const after = written.steps.find((each) => each.index === step.index);
          if (after && !LIVE_STEP.includes(after.state)) {
            this.port.slotMoveEnded(options.connectionId ?? seedId);
          }
        }
        const report = read.report;
        for (const actionId of new Set(live.map((each) => each.entry.action.id))) {
          const hold = await this.foreignJobHold(this.entryOf(seedId, actionId), report);
          if (hold) this.foreignHolds.set(actionId, hold);
        }
      } catch (err) {
        this.warn(`Could not follow the slot rebalance on ${seedId}: ${errorText(err)}`);
      }
    }
    for (const entry of entries) {
      await this.settle(this.entryOf(seedId, entry.action.id), options.sample === true);
    }
    return read;
  }

  private async settle(entry: Entry, sample = false): Promise<Entry> {
    const { action, steps } = entry;
    const now = this.now();
    if (action.state === 'verifying') return this.verify(entry, now, sample);
    if (action.state === 'rolling_back') return this.rollBack(entry);
    if (action.state !== 'running' && action.state !== 'aborted_pending') return entry;
    if (steps.some((step) => LIVE_STEP.includes(step.state))) return entry;
    const checked = await this.classifyFailedSteps(entry);
    if (checked === 'retry') return entry;
    if (checked !== entry) return this.settle(checked, sample);
    if (action.state === 'aborted_pending') {
      if (steps.every((step) => step.state === 'done')) return this.toVerify(entry);
      return this.end(entry, 'aborted', endMessage(entry));
    }
    const cancelled = steps.some(
      (step) => step.cancelAcceptedAt !== null || step.cancelRequestedAt !== null,
    );
    if (
      (cancelled || lastTrip(action) !== undefined) &&
      !steps.every((step) => step.state === 'done')
    ) {
      return this.end(entry, 'aborted', endMessage(entry));
    }
    const move = nextMove(action, steps, { gate: ALLOWED, nodes: [], now });
    if (move.kind === 'fail') return this.end(entry, 'failed', move.message);
    if (move.kind === 'verify') return this.toVerify(entry);
    return entry;
  }

  private async autoTurnedOff(action: PlacementAction): Promise<boolean> {
    if (action.modeAtCreation !== 'auto' || action.kind === 'rollback' || !this.policyOf) {
      return false;
    }
    try {
      return (await this.policyOf(action.connectionId)).mode !== 'auto';
    } catch {
      return false;
    }
  }

  private async expireUnstarted(entry: Entry): Promise<void> {
    await this.endUnstarted(entry, 'expired', NOT_STARTED);
  }

  private async endUnstarted(
    entry: Entry,
    state: 'aborted' | 'expired',
    message: string,
  ): Promise<Entry> {
    const final = rollsBack(entry.action) ? ROLLBACK_END[state] : state;
    const ended = await this.store.transitionPlacementAction(entry.action.id, ['approved'], {
      state: final,
      message,
    });
    if (!ended) return this.reread(entry);
    const left = await this.cancelPlanned(this.withAction(entry, ended), NOT_SENT[final]);
    await this.closeEvents(ended);
    const rollback = ended.kind === 'rollback';
    await this.announce(rollback ? movedOf(ended, left.entry.steps) : ended);
    if (rollback) await this.endRolledBack(ended, left.entry.steps);
    return left.entry;
  }

  private async cancelPlanned(
    entry: Entry,
    message: string,
  ): Promise<{ entry: Entry; complete: boolean }> {
    let current = entry;
    let complete = true;
    for (const step of entry.steps) {
      if (step.state !== 'planned') continue;
      const drop = await this.tryDrop(current, step, message);
      current = drop.entry;
      complete &&= drop.dropped;
    }
    return { entry: current, complete };
  }

  private async toVerify(entry: Entry, notSent: string = NOT_SENT.verifying): Promise<Entry> {
    if (entry.action.kind === 'rollback') {
      if (entry.steps.some((step) => step.state === 'planned')) {
        return this.end(entry, 'rollback_blocked', ROLLBACK_BLOCKED);
      }
      const dropped = entry.steps.find((step) => step.state === 'cancelled');
      return dropped
        ? this.end(entry, 'rollback_failed', dropped.job?.message ?? ROLLBACK_DROPPED)
        : this.end(entry, 'rolled_back', null);
    }
    const left = await this.cancelPlanned(entry, notSent);
    if (!left.complete) return this.reread(left.entry);
    const pending = entry.action.state === 'aborted_pending';
    const verifying = await this.store.transitionPlacementAction(
      entry.action.id,
      [pending ? 'aborted_pending' : 'running'],
      { state: 'verifying', ...(pending ? { message: null } : {}) },
    );
    if (!verifying) return this.reread(left.entry);
    return this.verify(this.withAction(left.entry, verifying), this.now());
  }

  private async verify(entry: Entry, now: number, sample = false): Promise<Entry> {
    const { action, steps } = entry;
    const done = steps.filter((step) => step.state === 'done');
    const ends = steps.flatMap((step) => (step.endedAt === null ? [] : [step.endedAt]));
    const lastEnd = ends.length > 0 ? Math.max(...ends) : (action.startedAt ?? action.createdAt);
    const windowMinutes = placementVerifyMinutes(action.settingsSnapshot);
    const from = lastEnd + PLACEMENT_MOVE_SETTLE_MS;
    const to = from + windowMinutes * MINUTE_MS;
    if (now < from) return entry;
    if (now < to) {
      if (sample) await this.pingVerified(action, steps, now);
      return entry;
    }
    const verdict = this.verdictOf(action, done, from, to);
    const rollBack = verdict.verdict === 'worse' && action.settingsSnapshot.autoRollback;
    const written = await this.store.transitionPlacementAction(action.id, ['verifying'], {
      state: rollBack ? 'rolling_back' : VERDICT_STATE[verdict.verdict],
      verdict,
      verifiedAt: now,
      loadMeasured:
        verdict.measuredNodeRatio === null ? null : { measuredNodeRatio: verdict.measuredNodeRatio },
      ...(rollBack ? { rolledBackBy: this.newId() } : {}),
    });
    if (!written) return entry;
    this.verifyPings.delete(action.id);
    if (rollBack) return this.rollBack(this.withAction(entry, written));
    await this.closeEvents(written);
    await this.announce(movedOf(written, steps));
    return this.withAction(entry, written);
  }

  private async pingVerified(
    action: PlacementAction,
    steps: readonly PlacementStep[],
    now: number,
  ): Promise<void> {
    const nodes = verifiedNodes(steps);
    await this.loopDelayMs('verify');
    const replies = await Promise.all(
      nodes.map((nodeId) =>
        this.port
          .pingNode(action.connectionId, nodeId, PLACEMENT_PING_TIMEOUT_MS)
          .catch((): null => null)
          .then((rtt) => ({ rtt, at: this.clock() })),
      ),
    );
    const lag = await this.readLag('verify');
    const limitMs = placementLatencyLimitMs(action.settingsSnapshot);
    const kept = this.verifyPings.get(action.id) ?? [];
    kept.push({
      at: now,
      nodeCpu: {},
      pingP50Ms: Object.fromEntries(
        nodes.flatMap((nodeId, index) => {
          const { rtt, at } = replies[index];
          return rtt === 'no_slot' ||
            rtt === 'not_kept' ||
            rtt === 'unlisted' ||
            rtt === 'in_flight' ||
            (rtt !== null && lagExplains(rtt, lag, at, limitMs))
            ? []
            : [[nodeId, rtt]];
        }),
      ),
      unlisted: nodes.filter((_, index) => replies[index].rtt === 'unlisted'),
    });
    this.verifyPings.set(action.id, kept);
  }

  private verdictOf(
    action: PlacementAction,
    done: readonly PlacementStep[],
    from: number,
    to: number,
  ): PlacementVerdict {
    const seedId = action.connectionId;
    const cpu = (this.nodeCpu.get(seedId)?.samples(from, to) ?? [])
      .slice(SHARD_LOAD_SETTLE_SAMPLES)
      .map((sample) => ({ ...sample, pingP50Ms: {} }));
    const pings = this.verifyPings.get(action.id) ?? [];
    const verdict = verifyMove({
      nodeBefore: nodeCpuBeforeOf(action.loadBefore),
      pingBefore: Object.fromEntries(
        pingBaselineOf(action.loadBefore).map((row) => [row.nodeId, row.p50Ms]),
      ),
      moved: done.map((step) => ({
        stepIndex: step.index,
        sourceNodeId: step.sourceNodeId,
        targetNodeId: step.targetNodeId,
        slotCpu: step.slotCpuBefore,
        slotCpuNow: this.port.slotCpuOf(seedId, step.targetNodeId, step.ranges),
      })),
      samples: done.length > 0 ? [...cpu, ...pings] : [],
      settings: action.settingsSnapshot,
      window: { from, to },
    });
    const redirects = judgeRedirects({
      sources: [...new Set(done.map((step) => step.sourceNodeId))],
      before: redirectsBeforeOf(action.loadBefore),
      samples: this.redirects.get(seedId)?.samples(from, to) ?? [],
      window: { from, to },
    });
    if (!redirects) return verdict;
    return {
      ...verdict,
      redirects,
      ...(redirects.some((row) => row.sustained)
        ? { explanation: 'stale_slot_maps' as const }
        : {}),
    };
  }

  async followRuns(connectionId: string): Promise<RebalanceRunView[]> {
    const seedId = this.port.seedOf(connectionId);
    await this.follow(seedId, { connectionId });
    this.forgetOld(this.now());
    return this.runViews(seedId, true);
  }

  /**
   * The runs of the cluster as the last follow left them: reads storage and the cache only.
   * It never reads the cluster, advances a step, writes to storage or drops a cached entry.
   * A rollback that has ended but whose move has not been settled yet is shown as it ended
   * (actionRunView derives the run's state from the rollback), without settling the move.
   */
  async runsSnapshot(connectionId: string): Promise<RebalanceRunView[]> {
    return this.runViews(this.port.seedOf(connectionId), false);
  }

  private async runViews(seedId: string, settle: boolean): Promise<RebalanceRunView[]> {
    const now = this.now();
    const live = await this.liveActions(seedId, now - REBALANCE_RUN_KEPT_MS);
    const moves = new Map(
      live.filter((action) => action.kind === 'spread').map((action) => [action.id, action]),
    );
    for (const action of live) {
      if (action.kind !== 'rollback' || action.rollbackOf === null) continue;
      if (moves.has(action.rollbackOf)) continue;
      const original = (await this.store.getPlacementAction(action.rollbackOf))?.action;
      if (original?.kind === 'spread') moves.set(original.id, original);
    }
    const recent = (endedAt: number | null) =>
      endedAt === null || now - endedAt < REBALANCE_RUN_KEPT_MS;
    const views: RebalanceRunView[] = [];
    for (const listed of moves.values()) {
      // The snapshot takes the action and its steps from one stored entry, so a run another
      // monitor ended is never shown with the steps this runner cached before it ended.
      const stored = settle ? null : await this.store.getPlacementAction(listed.id);
      if (!settle && !stored) continue;
      const action = stored?.action ?? listed;
      if (action.startedAt === null) continue;
      const { action: shown, rollback } = settle
        ? await this.settledRollback(action)
        : await this.viewedRollback(action);
      if (!recent(shown.endedAt) && (!rollback || !recent(rollback.endedAt))) continue;
      const entry =
        stored ??
        this.cache.get(seedId)?.get(action.id) ??
        (await this.store.getPlacementAction(action.id));
      if (!entry) continue;
      views.push(actionRunView(shown, entry.steps, rollback?.state));
    }
    return views.sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * The latest rollback of a move, read and never settled: the read-only half of settledRollback.
   * A failed read is thrown, not taken for "no rollback", which would drop the move from the list.
   */
  private async viewedRollback(
    action: PlacementAction,
  ): Promise<{ action: PlacementAction; rollback: PlacementAction | null }> {
    return { action, rollback: (await this.linkedRollbackOf(action))?.action ?? null };
  }

  private async liveActions(seedId: string, endedFrom: number): Promise<PlacementAction[]> {
    const actions: PlacementAction[] = [];
    let cursor: string | null = null;
    do {
      const page: PlacementActionPage = await this.store.listPlacementActions(seedId, {
        openOrEndedFrom: endedFrom,
        limit: 200,
        ...(cursor === null ? {} : { cursor }),
      });
      actions.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return actions;
  }

  /**
   * Stored slot rebalances of the cluster that started at or after `since`, newest first, at most
   * `limit`. It does not follow the runs (the live list stays `followRuns`), but settles a linked
   * rollback as `followRuns` does, so a move rolled back by hand shows its rollback.
   */
  async historyRuns(
    connectionId: string,
    options: { since: number; limit?: number },
  ): Promise<RebalanceRunView[]> {
    const seedId = this.port.seedOf(connectionId);
    const limit = Math.min(
      Math.max(Math.floor(options.limit ?? REBALANCE_HISTORY_DEFAULT_LIMIT), 1),
      REBALANCE_HISTORY_MAX_LIMIT,
    );
    const found: PlacementAction[] = [];
    let cursor: string | null = null;
    do {
      const page: PlacementActionPage = await this.store.listPlacementActions(seedId, {
        startedOnly: true,
        from: Math.max(0, options.since - HISTORY_CREATED_BEFORE_START_MS),
        limit: REBALANCE_HISTORY_MAX_LIMIT,
        ...(cursor === null ? {} : { cursor }),
      });
      for (const action of page.items) {
        const started = action.startedAt !== null && action.startedAt >= options.since;
        if (action.kind === 'spread' && started) found.push(action);
      }
      cursor = page.nextCursor;
      // Pages come newest created first, and a move starts at most HISTORY_CREATED_BEFORE_START_MS
      // after it was stored, so no later page can hold a run newer than the `limit`-th found.
      const oldest = page.items.at(-1);
      if (cursor !== null && oldest && found.length >= limit) {
        const starts = found.map((action) => action.startedAt as number).sort((a, b) => b - a);
        if (starts[limit - 1] > oldest.createdAt + HISTORY_CREATED_BEFORE_START_MS) break;
      }
    } while (cursor !== null);
    found.sort((a, b) => (b.startedAt as number) - (a.startedAt as number));
    const views: RebalanceRunView[] = [];
    for (const action of found.slice(0, limit)) {
      const { action: settled, rollback } = await this.settledRollback(action);
      const entry =
        this.cache.get(seedId)?.get(action.id) ?? (await this.store.getPlacementAction(action.id));
      if (!entry) continue;
      views.push(actionRunView(settled, entry.steps, rollback?.state));
    }
    return views;
  }

  async cancelSource(
    connectionId: string,
    sourceShardId: string,
    actor: ActivityActor,
    actionId?: string,
  ): Promise<PlacementCancelResult> {
    const found: CancelFound = {};
    const result = await this.cancelRunning(connectionId, sourceShardId, found, null, true, actionId);
    this.recordAbort(actor, connectionId, sourceShardId, result, found);
    return result;
  }

  private recordAbort(
    actor: ActivityActor,
    connectionId: string,
    sourceShardId: string,
    result: PlacementCancelResult,
    found: CancelFound,
  ): void {
    if (!found.entry) return;
    this.record(
      actor,
      'placement.action.abort',
      ABORT_STATUS[result.status],
      connectionId,
      found.entry.action,
      {
        step: found.step?.index ?? null,
        sourceShardId,
        outcome: result.status,
        ...(result.status === 'refused' ? { message: result.message } : {}),
        ...(result.status === 'foreign_job' ? { jobName: result.jobName } : {}),
      },
    );
  }

  private async openRollbackOf(entries: readonly Entry[]): Promise<string | null> {
    for (const entry of entries) {
      const linked = await this.linkedRollbackOf(entry.action);
      if (linked && PLACEMENT_OPEN_STATES.includes(linked.action.state)) return linked.action.id;
    }
    return null;
  }

  private async openRollbackFrom(seedId: string, sourceShardId: string): Promise<string | null> {
    for (const { action } of this.entriesOf(seedId)) {
      if (action.kind !== 'rollback' || action.rollbackOf === null) continue;
      if (action.sourceShardId !== sourceShardId) continue;
      if (!PLACEMENT_OPEN_STATES.includes(action.state)) continue;
      const original = await this.store.getPlacementAction(action.rollbackOf);
      if (original?.action.rolledBackBy === action.id) return action.id;
    }
    return null;
  }

  private async cancelRunning(
    connectionId: string,
    sourceShardId: string,
    found: CancelFound,
    tripped: { actionId: string; stepIndex: number } | null = null,
    retry = true,
    actionId = tripped?.actionId,
  ): Promise<PlacementCancelResult> {
    const blockedBy = this.port.cancelBlocker(connectionId);
    if (blockedBy) return { status: 'blocked', blockedBy };
    const seedId = this.port.seedOf(connectionId);
    const read = await this.follow(seedId, { connectionId, force: true });
    const chosen = (each: Entry) =>
      actionId
        ? each.action.id === actionId
        : each.action.sourceShardId === sourceShardId && each.action.kind !== 'rollback';
    const entries = this.entriesOf(seedId).filter(chosen);
    const entry = entries.find(
      (each) =>
        each.action.state === 'running' ||
        each.action.state === 'aborted_pending' ||
        (each.action.state === 'approved' && !tripped),
    );
    if (!entry) {
      const rolling = entries.find((each) => each.action.state === 'rolling_back');
      if (!rolling) {
        const open =
          (await this.openRollbackOf(entries)) ??
          (actionId ? null : await this.openRollbackFrom(seedId, sourceShardId));
        return open ? { status: 'rolling_back', rollbackActionId: open } : { status: 'not_running' };
      }
      const linked = await this.linkedRollbackOf(rolling.action);
      if (!linked) return { status: 'rolling_back', rollbackActionId: null };
      return PLACEMENT_OPEN_STATES.includes(linked.action.state)
        ? { status: 'rolling_back', rollbackActionId: linked.action.id }
        : { status: 'not_running' };
    }
    const step = entry.steps.find((each) => LIVE_STEP.includes(each.state));
    if (tripped && step && step.index !== tripped.stepIndex) return { status: 'not_running' };
    found.entry = entry;
    found.step = step;
    if (!step) {
      const ended =
        entry.action.state === 'approved'
          ? await this.endUnstarted(entry, 'aborted', abortMessage(entry.action))
          : await this.end(entry, 'aborted', endMessage(entry));
      if (retry && ended.action.state === 'running') {
        return this.cancelRunning(connectionId, sourceShardId, found, tripped, false, actionId);
      }
      return { status: 'cancelling', run: actionRunView(ended.action, ended.steps) };
    }
    const key = entry.action.id;
    const stored = await this.store.getPlacementAction(key);
    const fresh = stored?.steps.find((each) => each.index === step.index) ?? step;
    const earlier =
      fresh.cancelAcceptedAt !== null ||
      fresh.cancelMaybeSentAt !== null ||
      this.cancelsInFlight.has(key);
    const report = read?.report;
    const leaving = step.sourceNodeId;
    const sourceRead =
      report !== undefined &&
      (report.complete !== false || (report.jobsReadNodeIds ?? []).includes(leaving));
    if (!earlier && !sourceRead) {
      return {
        status: 'refused',
        message: 'Could not read the slot migrations on the hot shard, so no cancel was sent',
      };
    }
    const foreign = report && this.foreignJob(entry.steps, report, leaving);
    if (foreign) return { status: 'foreign_job', jobName: foreign };
    const source = read?.nodes.find((node) => node.id === leaving);
    if (!source) {
      return {
        status: 'refused',
        message: 'Could not find the hot shard in CLUSTER NODES, so no cancel was sent',
      };
    }
    const inFlight = this.cancelsInFlight.get(key) ?? {
      count: 0,
      requestedBefore: fresh.cancelRequestedAt,
    };
    inFlight.count += 1;
    this.cancelsInFlight.set(key, inFlight);
    try {
      const marked = await this.writeStep(key, step.index, LIVE_STEP, {
        cancelRequestedAt: this.now(),
        ...(earlier
          ? {}
          : { failedBeforeCancel: report?.failed.map((each) => each.jobName) ?? [] }),
      });
      if (marked) {
        const current = this.withStep(entry, marked);
        const call = await this.port.cancelSlotMigrations(connectionId, source);
        found.call = call.status;
        this.port.slotMoveEnded(connectionId);
        this.followedAt.delete(seedId);
        return await this.answerCancel(current, step.index, call, inFlight, tripped !== null);
      }
    } finally {
      inFlight.count -= 1;
      if (inFlight.count === 0) this.cancelsInFlight.delete(key);
    }
    await this.reread(entry);
    if (retry) {
      return this.cancelRunning(connectionId, sourceShardId, found, tripped, false, actionId);
    }
    return {
      status: 'refused',
      message: 'The step ended while the cancel was marked, so no cancel was sent',
    };
  }

  private async answerCancel(
    entry: Entry,
    index: number,
    call: SlotMoveCall,
    inFlight: { count: number; requestedBefore: number | null },
    guarded: boolean,
  ): Promise<PlacementCancelResult> {
    const key = entry.action.id;
    let current = this.remember((await this.store.getPlacementAction(key)) ?? entry);
    const now = current.steps.find((each) => each.index === index);
    const same = now !== undefined && now.cancelAcceptedAt === null;
    if (call.status === 'maybe_sent') {
      if (same && LIVE_STEP.includes(now.state) && !(guarded && now.cancelMaybeSentAt !== null)) {
        const marked = await this.writeStep(
          key,
          index,
          LIVE_STEP,
          guarded ? { cancelMaybeSentAt: this.now() } : { cancelAcceptedAt: this.now() },
        );
        if (marked) current = this.withStep(current, marked);
      }
      await this.cancelPlanned(current, NOT_SENT.aborted);
      return { status: 'refused', message: call.message };
    }
    if (call.status !== 'sent') {
      if (inFlight.count === 1 && same) {
        const restored = await this.writeStep(key, index, null, {
          cancelRequestedAt: inFlight.requestedBefore,
        });
        if (restored) this.withStep(current, restored);
      }
      return { status: 'refused', message: call.message };
    }
    if (same && LIVE_STEP.includes(now.state)) {
      const accepted = await this.writeStep(key, index, LIVE_STEP, {
        cancelAcceptedAt: this.now(),
      });
      if (accepted) current = this.withStep(current, accepted);
    }
    current = (await this.cancelPlanned(current, NOT_SENT.aborted)).entry;
    return { status: 'cancelling', run: actionRunView(current.action, current.steps) };
  }

  private foreignJob(
    steps: readonly PlacementStep[],
    report: RunReport,
    nodeId?: string,
  ): string | undefined {
    const ours = steps.flatMap((step) => (step.job?.jobName ? [step.job.jobName] : []));
    const listed = report.jobViews.find(
      (view) =>
        view.jobName !== undefined &&
        (nodeId === undefined || view.sourceNodeId === nodeId || view.targetNodeId === nodeId) &&
        !ours.includes(view.jobName) &&
        !steps.some(
          (step) =>
            LIVE_STEP.includes(step.state) &&
            matchesJob(stepAsRun(step), stepAsRun(step).jobs[0], view),
        ),
    );
    return listed?.jobName;
  }

  tick(): Promise<void> {
    if (this.ticking || this.stopped) return this.ticking ?? Promise.resolve();
    const ticking = this.tickOnce().finally(() => {
      this.ticking = null;
    });
    this.ticking = ticking;
    return ticking;
  }

  propose(): Promise<void> {
    if (this.proposing || this.stopped || !this.proposer) {
      return this.proposing ?? Promise.resolve();
    }
    const proposing = this.proposer()
      .catch((err: unknown) => this.warn(`The placement proposer failed: ${errorText(err)}`))
      .finally(() => {
        this.proposing = null;
      });
    this.proposing = proposing;
    return proposing;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([this.ticking, this.guarding, this.proposing]);
    await Promise.all([...this.guards.values()].map((guard) => guard.handler));
    await Promise.all(this.guardEvents);
    this.port.keepPingClients([]);
  }

  guard(): Promise<void> {
    if (this.guarding || this.stopped) return this.guarding ?? Promise.resolve();
    const sampling = this.guardOnce().catch((err: unknown): Promise<void>[] => {
      this.warn(`The placement guard round failed: ${errorText(err)}`);
      return [];
    });
    this.guarding = sampling
      .then(() => undefined)
      .finally(() => {
        this.guarding = null;
      });
    return sampling.then(async (handlers) => {
      await Promise.all(handlers);
    });
  }

  private verifyingEntries(): Entry[] {
    return [...this.cache].flatMap(([seedId, entries]) =>
      this.removed.has(seedId)
        ? []
        : [...entries.values()].filter((entry) => entry.action.state === 'verifying'),
    );
  }

  private noteVerifying(): void {
    if (this.stopped) return;
    const verifying = this.verifyingEntries();
    if (verifying.length > 0 !== this.verifyingNow) {
      this.verifyingNow = verifying.length > 0;
      this.onVerifying(this.verifyingNow);
    }
    const kept = verifying
      .map((entry) => entry.action.id)
      .sort()
      .join(' ');
    if (kept === this.keptVerifying) return;
    this.keptVerifying = kept;
    const pinged = this.watchedSteps().flatMap(({ entry, step }) =>
      guardedNodes(entry.action, step).map((node) => ({
        connectionId: entry.action.connectionId,
        nodeId: node.nodeId,
      })),
    );
    try {
      this.port.keepPingClients([...pinged, ...this.verifiedPingNodes(verifying)]);
    } catch (err) {
      this.warn(`Keeping the PING clients failed: ${errorText(err)}`);
    }
  }

  private verifiedPingNodes(
    verifying: readonly Entry[],
  ): { connectionId: string; nodeId: string }[] {
    return verifying.flatMap((entry) =>
      verifiedNodes(entry.steps).map((nodeId) => ({
        connectionId: entry.action.connectionId,
        nodeId,
      })),
    );
  }

  private async guardOnce(): Promise<Promise<void>[]> {
    const now = this.now();
    const tick = this.clock();
    await this.loopDelayMs('guard');
    const watched = this.watchedSteps().map(({ entry, step }) => ({
      entry,
      step,
      nodes: guardedNodes(entry.action, step),
    }));
    const pinged = watched.flatMap(({ entry, nodes }) =>
      nodes.map((node) => ({ connectionId: entry.action.connectionId, nodeId: node.nodeId })),
    );
    this.pings.keepOnly(pinged.map(({ connectionId, nodeId }) => `${connectionId} ${nodeId}`));
    const verifying = this.verifyingEntries();
    for (const actionId of [...this.verifyPings.keys()]) {
      if (!verifying.some((entry) => entry.action.id === actionId)) {
        this.verifyPings.delete(actionId);
      }
    }
    this.port.keepPingClients([...pinged, ...this.verifiedPingNodes(verifying)]);
    const unwatched = (actionId: string) =>
      !watched.some(({ entry }) => entry.action.id === actionId);
    for (const [actionId, guard] of this.guards) {
      if (!unwatched(actionId)) continue;
      guard.since = null;
      guard.trip = null;
      this.tidyGuard(actionId);
    }
    const seeds = new Set(watched.map(({ entry }) => entry.action.connectionId));
    for (const seedId of [...this.guardSettings.keys()]) {
      if (!seeds.has(seedId)) this.guardSettings.delete(seedId);
    }
    const [{ replies, lag }] = await Promise.all([
      Promise.all(
        watched.map(({ entry, nodes }) => this.pingAll(entry.action.connectionId, nodes)),
      ).then(async (replies) => ({ replies, lag: await this.readLag('guard') })),
      Promise.all([...seeds].map((seedId) => this.readGuardSettings(seedId))),
    ]);
    if (this.watchedSteps().length === 0) {
      this.port.keepPingClients(this.verifiedPingNodes(this.verifyingEntries()));
    }
    if (this.stopped) return [];
    this.warnBlind(replies.flat(), tick);
    return watched.flatMap(({ entry, step, nodes }, index) => {
      const started = this.guardStep(entry, step, nodes, replies[index], lag, now, tick);
      return started ? [started] : [];
    });
  }

  private warnBlind(replies: readonly PingReply[], tick: number): void {
    const blind = replies.filter(({ rtt }) => rtt === 'no_slot').length;
    if (blind === 0) return;
    if (this.blindWarnedAt !== null && tick - this.blindWarnedAt < PLACEMENT_GUARD_BLIND_LOG_MS) {
      return;
    }
    this.blindWarnedAt = tick;
    this.warn(
      `The placement guard could not PING ${blind} nodes: the node connection pool is full, so it cannot see them.`,
    );
  }

  private async readLag(reader: LoopDelayReader): Promise<LagRead> {
    const lagMs = await this.loopDelayMs(reader);
    return { lagMs, readAt: this.clock() };
  }

  private async readGuardSettings(seedId: string): Promise<void> {
    if (!this.guardPolicyOf) return;
    try {
      const read = await withTimeout(this.guardPolicyOf(seedId), PLACEMENT_PING_TIMEOUT_MS);
      this.guardSettings.set(seedId, read.settings);
    } catch {
      return;
    }
  }

  private pingAll(seedId: string, nodes: readonly GuardedNode[]): Promise<PingReply[]> {
    return Promise.all(
      nodes.map((node) =>
        this.port
          .pingNode(seedId, node.nodeId, PLACEMENT_PING_TIMEOUT_MS)
          .then((rtt) => ({ rtt: rtt === 'in_flight' ? null : rtt, at: this.clock() })),
      ),
    );
  }

  private guardStep(
    entry: Entry,
    step: PlacementStep,
    nodes: readonly GuardedNode[],
    replies: readonly PingReply[],
    lag: LagRead,
    now: number,
    tick: number,
  ): Promise<void> | null {
    const seedId = entry.action.connectionId;
    const id = entry.action.id;
    const stepKey = `${step.index} ${step.claimOrder} ${step.sendingAt}`;
    const guard = this.guardOf(id);
    const since =
      guard.since?.step === stepKey
        ? guard.since
        : { step: stepKey, at: tick, measured: new Map<string, number[]>() };
    guard.since = since;
    let slow: { node: GuardedNode; detail: string } | undefined;
    let allFast = true;
    const primaries = [step.sourceNodeId, step.targetNodeId];
    const ownBaseline = monitorOfLoadBefore(entry.action.loadBefore) === this.monitorId;
    const measured = (nodeId: string, read: number | null) => {
      const samples = since.measured.get(nodeId) ?? [];
      if (read !== null && samples.length < PLACEMENT_GUARD_BASELINE_ROUNDS) samples.push(read);
      since.measured.set(nodeId, samples);
      return measuredBaselineMs(samples);
    };
    nodes.forEach((node, index) => {
      const key = `${seedId} ${node.nodeId}`;
      const { rtt, at } = replies[index];
      if (rtt === 'no_slot' || rtt === 'not_kept') {
        allFast = false;
        return;
      }
      const unlisted = rtt === 'unlisted';
      if (unlisted && !primaries.includes(node.nodeId)) return;
      const read = unlisted ? null : rtt;
      const p50Ms = ownBaseline ? node.p50Ms : measured(node.nodeId, read);
      const thresholdMs =
        p50Ms === undefined
          ? PLACEMENT_PING_TIMEOUT_MS
          : guardThresholdMs(
              this.guardSettings.get(seedId) ?? entry.action.settingsSnapshot,
              p50Ms,
            );
      if (read === null || read > thresholdMs) allFast = false;
      if (read === null || !lagExplains(read, lag, at, thresholdMs)) this.pings.add(key, at, read);
      if (!slow && this.pings.tripped(key, thresholdMs, since.at)) {
        slow = {
          node,
          detail: unlisted
            ? guardUnlistedMessage(node.nodeId)
            : guardTripMessage(node.nodeId, thresholdMs),
        };
      }
    });
    if (allFast) guard.trip = null;
    if (!slow) return null;
    const last = guard.trip;
    if (guard.handler) return null;
    if (last && tick - last.at < guardRetryMs(last.attempts)) return null;
    const attempts = (last?.attempts ?? 0) + 1;
    guard.trip = { at: tick, attempts };
    const undo = () => {
      if (guard.trip?.at === tick) guard.trip = last;
    };
    const handler = this.trip(entry, step, slow.node, slow.detail, now, attempts === 1)
      .then((stored) => {
        if (!stored) undo();
      })
      .catch((err) => {
        undo();
        this.warn(`The guard could not stop placement action ${id}: ${errorText(err)}`);
      })
      .finally(() => {
        guard.handler = null;
        this.tidyGuard(id);
      });
    guard.handler = handler;
    return handler;
  }

  private async liveAt(entry: Entry, sampled: PlacementStep): Promise<Entry | null> {
    const read = await this.store.getPlacementAction(entry.action.id);
    if (!read) return null;
    const current = this.remember(read);
    return stillLive(current, sampled) ? current : null;
  }

  private async trip(
    entry: Entry,
    step: PlacementStep,
    node: GuardedNode,
    detail: string,
    now: number,
    first: boolean,
  ): Promise<boolean> {
    const seedId = entry.action.connectionId;
    const id = entry.action.id;
    const live = await this.liveAt(entry, step);
    if (!live) return true;
    const gate: PlacementGateResult = {
      allowed: false,
      blockers: [{ kind: 'latency', scope: node.scope, nodeId: node.nodeId, detail }],
      warnings: [],
    };
    const before = live.action.gateDecisions.length;
    const decided = await this.recordGate(live, step.index, gate, now, { tripped: true }, step);
    if (!stillLive(decided, step)) return true;
    const written = decided.action.gateDecisions.at(-1);
    if (!written?.tripped || written.stepIndex !== step.index) return false;
    if (decided.action.gateDecisions.length > before && written.at === now) {
      this.raiseGuardEvent(seedId, decided.action, detail);
    }
    const sourceShardId = live.action.sourceShardId;
    const found: CancelFound = {};
    const result = await this.cancelRunning(seedId, sourceShardId, found, {
      actionId: id,
      stepIndex: step.index,
    });
    const accepted = (this.cache.get(seedId)?.get(id) ?? decided).steps.some(
      (each) => each.index === step.index && each.cancelAcceptedAt !== null,
    );
    if (first || accepted || result.status === 'cancelling' || found.call === 'maybe_sent') {
      this.recordAbort(SYSTEM_PLACEMENT_ACTOR, seedId, sourceShardId, result, found);
    }
    if (result.status !== 'foreign_job') return true;
    const current = await this.liveAt(live, step);
    if (!current) return true;
    const pending = await this.store.transitionPlacementAction(id, ['running'], {
      state: 'aborted_pending',
      message: notCancelled(abortMessage(current.action), result.jobName),
    });
    if (!pending) {
      await this.reread(current);
      return true;
    }
    const dropped = await this.cancelPlanned(this.withAction(current, pending), NOT_SENT.aborted);
    const after = await this.reread(dropped.entry);
    if (after.steps.every((each) => each.state === 'done')) await this.toVerify(after);
    return true;
  }

  private raiseGuardEvent(seedId: string, action: PlacementAction, detail: string): void {
    const raised = this.port
      .placementGuardTripped(seedId, action, detail)
      .catch((err) => {
        this.warn(
          `Could not raise the guard event of placement action ${action.id}: ${errorText(err)}`,
        );
      })
      .then(() => this.closeIfEnded(action.id))
      .finally(() => {
        this.guardEvents.delete(raised);
      });
    this.guardEvents.add(raised);
  }

  private async tickOnce(): Promise<void> {
    let open: PlacementAction[];
    try {
      open = (await this.store.listOpenPlacementActions()).filter(
        (action) => action.state !== 'proposed',
      );
    } catch (err) {
      this.warn(`The placement runner could not list the open actions: ${errorText(err)}`);
      return;
    }
    for (const actionId of [...this.closing.keys()]) await this.closeIfEnded(actionId);
    await this.storeHeldStarts();
    for (const connectionId of [...this.removed]) {
      if (this.port.knows(connectionId)) {
        this.removed.delete(connectionId);
        this.noteGuarded();
      } else await this.endRemoved(connectionId);
    }
    const seeds = [...new Set(open.map((action) => action.connectionId))].filter(
      (seedId) => this.port.knows(seedId) && !this.removed.has(seedId),
    );
    const ended = [...this.cache.keys()].filter(
      (seedId) =>
        !seeds.includes(seedId) &&
        this.entriesOf(seedId).some((entry) => entry.action.endedAt === null),
    );
    for (const seedId of [...ended, ...seeds]) {
      if (this.stopped) return;
      // Let in only a seed no manual start holds. The mark stays until this
      // work ends, including the awaits before a step is claimed, so a start
      // by hand cannot pass its gate and claim one of its own meanwhile.
      if (this.starting.has(seedId) || this.admitted.has(seedId)) continue;
      this.admitted.add(seedId);
      try {
        if (!seeds.includes(seedId)) {
          await this.load(seedId, open);
          continue;
        }
        await this.follow(seedId, { fallback: true, open, sample: true });
        for (const entry of this.entriesOf(seedId)) {
          if (this.stopped) return;
          if (entry.action.state === 'running' || entry.action.state === 'approved') {
            await this.advance(entry);
          }
        }
      } catch (err) {
        this.warn(`The placement runner tick failed on ${seedId}: ${errorText(err)}`);
      } finally {
        this.admitted.delete(seedId);
      }
    }
    this.forgetOld(this.now());
  }

  private async checkStep(
    entry: Entry,
    step: PlacementStep,
  ): Promise<{ gate: PlacementGateResult; limits: PlacementBudgetLimits | null }> {
    if (!this.gate) return { gate: GATE_NOT_READY, limits: null };
    try {
      const policy = this.policyOf ? await this.policyOf(entry.action.connectionId) : null;
      return {
        gate: await this.gate(entry.action, step, policy ?? undefined),
        limits: placementBudgetLimits(
          entry.action,
          policy?.settings ?? entry.action.settingsSnapshot,
        ),
      };
    } catch (err) {
      this.warn(
        `Could not run the safety checks for step ${step.index} of placement action ${entry.action.id}: ${errorText(err)}`,
      );
      return { gate: GATE_UNREADABLE, limits: null };
    }
  }

  private async advance(entry: Entry): Promise<void> {
    const seedId = entry.action.connectionId;
    const now = this.now();
    if (entry.action.state === 'approved' && entry.action.approvedBy?.source !== 'system') {
      const approvedAt = entry.action.approvedAt ?? entry.action.createdAt;
      if (now - approvedAt >= PLACEMENT_APPROVED_START_MS) await this.expireUnstarted(entry);
      return;
    }
    if (entry.action.state === 'approved' && (await this.autoTurnedOff(entry.action))) {
      await this.endUnstarted(entry, 'expired', AUTO_OFF_NOT_STARTED);
      return;
    }
    const plain = nextMove(entry.action, entry.steps, { gate: ALLOWED, nodes: [], now });
    if (plain.kind === 'wait' || plain.kind === 'fail' || plain.kind === 'verify') {
      if (entry.action.state === 'approved' && plain.kind !== 'wait') {
        await this.end(
          entry,
          plain.kind === 'fail' ? 'failed' : 'expired',
          plain.kind === 'fail' ? plain.message : null,
        );
      }
      return;
    }
    let read: SlotMoveRead;
    try {
      read = await this.port.readSlotMoves(seedId);
    } catch (err) {
      this.warn(
        `Could not read the cluster for placement action ${entry.action.id}: ${errorText(err)}`,
      );
      const planned = entry.steps.find((step) => step.state === 'planned');
      if (!planned) return;
      await this.recordGate(entry, planned.index, CLUSTER_UNREADABLE, now);
      await this.afterGiveBack(seedId, entry.action.id, CLUSTER_UNREADABLE.blockers, null, now);
      return;
    }
    let foreign: PlacementGateResult | null;
    const held = this.foreignHolds.get(entry.action.id) ?? null;
    this.foreignHolds.delete(entry.action.id);
    try {
      foreign = await this.foreignJobHold(entry, read.report);
      if (!foreign && held && (await this.pausedNow(seedId))) foreign = held;
    } catch (err) {
      this.warn(
        `Could not check for a slot migration that is not ours for placement action ${entry.action.id}: ${errorText(err)}`,
      );
      foreign = GATE_UNREADABLE;
    }
    const planned = entry.steps
      .filter((step) => step.state === 'planned')
      .sort((a, b) => a.index - b.index);
    let next = planned[0];
    let checked = foreign
      ? { gate: foreign, limits: null }
      : next
        ? await this.checkStep(entry, next)
        : { gate: ALLOWED, limits: null };
    let decided = await this.recordGate(entry, next?.index ?? null, checked.gate, now);
    if (!foreign && next && heldByOwnMemory(checked.gate, next)) {
      const around = await this.stepAroundFullTargets(decided, planned);
      if (around) {
        next = around.step;
        checked = around.checked;
        decided = await this.recordGate(decided, next.index, checked.gate, now);
      }
    }
    const { gate } = checked;
    const move = nextMove(decided.action, decided.steps, {
      gate,
      nodes: read.nodes,
      now,
      stepIndex: next?.index,
    });
    switch (move.kind) {
      case 'send': {
        if (!checked.limits || move.step.index !== next?.index) return;
        const ready = decided.action.state === 'approved' ? await this.start(decided) : decided;
        if (!ready) return;
        const sent = await this.send(ready, move.step, SYSTEM_PLACEMENT_ACTOR, {
          connectionId: seedId,
          nodes: read.nodes,
          jobsBefore: jobNamesOf(read.report),
          limits: checked.limits,
          retry: true,
        });
        if (sent.status === 'started') {
          // The send went out: record the check it went on, even right after a give-back
          // of the same step, so a step held by its target's memory counts its wait from here.
          await this.recordGate(
            this.entryOf(seedId, entry.action.id),
            move.step.index,
            checked.gate,
            now,
            {},
            null,
            true,
          );
        }
        if (sent.status === 'blocked' && sent.blockedBy === 'gate') {
          await this.afterGiveBack(
            seedId,
            entry.action.id,
            sent.blockers ?? [],
            read.nodes,
            now,
            move.step.index,
          );
        }
        return;
      }
      case 'drop':
        await this.dropStep(decided, move.step, move.message);
        return;
      case 'verify':
        await this.toVerify(decided, move.notSent);
        return;
      case 'expire':
        await this.end(decided, 'expired', move.message);
        return;
      case 'fail':
        await this.end(decided, 'failed', move.message);
        return;
      case 'wait':
        return;
    }
  }

  /**
   * The first planned step is held only by its own target's memory. A full target
   * rarely clears on its own, so rather than let it run out the 30 minutes and end
   * the action with steps to targets that have room never sent, check the later
   * planned steps to other targets, in order, and return the first one the checks
   * allow. A step held for any other reason stops the search: that blocker would
   * hold the rest too. Only the step it returns gets a decision recorded.
   */
  private async stepAroundFullTargets(
    entry: Entry,
    planned: readonly PlacementStep[],
  ): Promise<{
    step: PlacementStep;
    checked: { gate: PlacementGateResult; limits: PlacementBudgetLimits | null };
  } | null> {
    const full = new Set([planned[0].targetNodeId]);
    for (const step of planned.slice(1)) {
      if (full.has(step.targetNodeId)) continue;
      const checked = await this.checkStep(entry, step);
      if (checked.gate.allowed) return { step, checked };
      if (!heldByOwnMemory(checked.gate, step)) return null;
      full.add(step.targetNodeId);
    }
    return null;
  }

  private async afterGiveBack(
    seedId: string,
    actionId: string,
    blockers: PlacementBlocker[],
    nodes: readonly SlotMoveNode[] | null,
    now: number,
    stepIndex?: number,
  ): Promise<void> {
    const current = this.cache.get(seedId)?.get(actionId);
    if (!current) return;
    const gate = { allowed: false, blockers, warnings: [] };
    const move = nextMove(current.action, current.steps, { gate, nodes, now, stepIndex });
    if (move.kind === 'verify') await this.toVerify(current, move.notSent);
    if (move.kind === 'expire') await this.end(current, 'expired', move.message);
  }

  private async recordGate(
    entry: Entry,
    stepIndex: number | null,
    gate: PlacementGateResult,
    now: number,
    flags: Pick<PlacementGateDecision, 'givenBack' | 'tripped'> = {},
    sampled: PlacementStep | null = null,
    sentNow = false,
  ): Promise<Entry> {
    const decision: PlacementGateDecision = { at: now, stepIndex, result: gate, ...flags };
    let current = entry;
    for (let attempt = 0; attempt < STORE_ATTEMPTS; attempt += 1) {
      const { state, gateDecisions } = current.action;
      if (state !== 'approved' && state !== 'running') return current;
      if (sampled && !stillLive(current, sampled)) return current;
      // Once a run goes past a held step, decisions of other steps come between this
      // step's own, so compare with its own last one.
      const last = ownGateDecisions(gateDecisions, stepIndex)[0];
      let decisions = [...gateDecisions, decision];
      if (last) {
        // A give-back compares blockers only: send() builds it without the gate's warnings.
        const same = flags.givenBack
          ? sameBlockers(last.result, gate)
          : sameResult(last.result, gate);
        if (same) return current;
        if (gate.allowed && last.givenBack && !sentNow) {
          // An allowed check right after the budget recount gave the step back is not
          // stored on its own: the 30-minute wait would start again on every tick that
          // loses the race. Its warnings still go on record, on the give-back.
          if (blockerKeys(last.result.warnings) === blockerKeys(gate.warnings)) return current;
          const at = gateDecisions.lastIndexOf(last);
          decisions = gateDecisions.map((each, index) =>
            index === at ? { ...last, result: { ...last.result, warnings: gate.warnings } } : each,
          );
        }
      }
      const written = await this.store.transitionPlacementAction(
        current.action.id,
        [state],
        { state, gateDecisions: decisions },
        { gateDecisions: gateDecisions.length },
      );
      if (written) return this.withAction(current, written);
      current = await this.reread(current);
    }
    return current;
  }

  async connectionRemoved(connectionId: string): Promise<void> {
    this.removed.add(connectionId);
    this.noteGuarded();
    await this.endRemoved(connectionId);
  }

  private async endRemoved(connectionId: string): Promise<void> {
    if (this.starting.has(connectionId)) return;
    const openOf = async () =>
      (await this.store.listOpenPlacementActions()).filter(
        (action) => action.connectionId === connectionId,
      );
    try {
      const open = await openOf();
      const rollbacksFirst = [
        ...open.filter((action) => action.kind === 'rollback'),
        ...open.filter((action) => action.kind !== 'rollback'),
      ];
      for (const action of rollbacksFirst) {
        const read = await this.store.getPlacementAction(action.id);
        if (!read || TERMINAL_ACTION.has(read.action.state)) continue;
        if (read.action.state === 'proposed') {
          await this.expireProposal(action.id, CONNECTION_REMOVED);
        } else if (read.action.state === 'approved') {
          const ending = read.action.kind === 'rollback' ? 'aborted' : 'expired';
          await this.endUnstarted(this.remember(read), ending, CONNECTION_REMOVED);
        } else if (read.action.state === 'rolling_back') {
          await this.endRemovedRollingBack(this.remember(read));
        } else await this.end(this.remember(read), 'failed', CONNECTION_REMOVED);
      }
      this.followedAt.delete(connectionId);
      this.recentSteps.delete(connectionId);
      this.nodeCpu.delete(connectionId);
      this.redirects.delete(connectionId);
      if ((await openOf()).length === 0) {
        this.removed.delete(connectionId);
        this.noteGuarded();
      }
    } catch (err) {
      this.warn(
        `Could not end the placement actions of removed connection ${connectionId}: ${errorText(err)}`,
      );
    }
  }

  private async endRemovedRollingBack(entry: Entry): Promise<void> {
    const id = entry.action.rolledBackBy;
    if (id === null) {
      await this.end(entry, 'failed', CONNECTION_REMOVED);
      return;
    }
    const rollback = await this.store.getPlacementAction(id);
    if (!rollback) {
      await this.endUnsent(entry, id, 'rollback_failed', CONNECTION_REMOVED);
    } else if (TERMINAL_ACTION.has(rollback.action.state)) {
      await this.endRolledBack(rollback.action, rollback.steps);
    }
  }

  async recover(): Promise<void> {
    try {
      await this.store.freeOrphanedPlacementLocks();
      const open = await this.store.listOpenPlacementActions();
      const seeds = [...new Set(open.map((action) => action.connectionId))].filter((seedId) =>
        this.port.knows(seedId),
      );
      for (const seedId of seeds) {
        const entries = await this.load(seedId, open);
        const live = entries.flatMap((entry) =>
          entry.steps
            .filter((step) => LIVE_STEP.includes(step.state))
            .map((step) => ({ entry, step })),
        );
        if (live.length === 0) continue;
        const now = this.now();
        const pending = live.filter(
          ({ step }) =>
            step.state === 'running' ||
            now - (step.sendingAt ?? 0) >= REBALANCE_JOB_LISTING_GRACE_MS,
        );
        if (pending.length === 0) continue;
        const readFrom = this.now();
        const read = await this.port.readSlotMoves(seedId);
        for (const { entry, step } of pending) {
          const current = this.entryOf(seedId, entry.action.id);
          const written = await this.patchStep(
            current,
            step,
            recoverStep(step, read.report, read.nodes, now, readFrom),
            [step.state],
          );
          await this.reportRecoveredStart(written, step, seedId);
        }
      }
    } catch (err) {
      this.warn(`Could not recover the placement actions after a restart: ${errorText(err)}`);
    }
  }
}
