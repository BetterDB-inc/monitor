import {
  PLACEMENT_OPEN_STATES,
  PLACEMENT_PROPOSAL_ENDED,
  PLACEMENT_ROLLBACK_RETRYABLE,
  type PlacementProposalEndedReason,
} from '@betterdb/shared';
import type {
  PlacementAction,
  PlacementGateDecision,
  PlacementVerdict,
  PlacementGateResult,
  PlacementSettings,
  PlacementStep,
  PlacementStepJob,
  PlacementStepState,
} from '@betterdb/shared';
import type { RebalanceMove, RebalancePlan } from '../anomaly-detection/rebalance-planner';
import { placementBudgetOf } from './placement-gate';
import {
  followRun,
  matchesJob,
  owns,
  REBALANCE_JOB_LISTING_GRACE_MS,
  type RebalanceJobState,
  type RebalanceRun,
  type RebalanceRunJob,
  type RebalanceRunRollback,
  type RebalanceRunState,
  type RebalanceRunView,
  type RunJob,
  type RunNode,
  type RunReport,
} from '../anomaly-detection/slot-rebalance-run';
import { BEFORE_SNAPSHOT, exportFieldsOf, timedSnapshot } from './placement-export-buffer';

export const PLACEMENT_STEP_PAUSE_MS = 120_000;
export const PLACEMENT_STEP_BLOCKED_MS = 30 * 60_000;
export const PLACEMENT_APPROVED_BLOCKED_MS = 15 * 60_000;
export const PLACEMENT_APPROVED_START_MS = 60_000;
export const PLACEMENT_PROPOSAL_TIMED_OUT = 'Not approved within 30 minutes.';
export const PLACEMENT_PROPOSAL_PLAN_CHANGED = 'The plan changed before it was approved.';
export const PLACEMENT_PROPOSAL_POLICY_CHANGED = 'The policy changed before it was approved.';
export const PLACEMENT_PROPOSAL_NOT_SENT = 'Not sent: the proposal expired.';
export const PLACEMENT_PROPOSAL_UNMATCHED = 'No current plan includes these moves.';
export const PLACEMENT_BUDGET_WINDOW_MS = 60 * 60_000;

export function placementProposalEndedMessage(reason: string): string | null {
  return reason in PLACEMENT_PROPOSAL_ENDED
    ? PLACEMENT_PROPOSAL_ENDED[reason as PlacementProposalEndedReason]
    : null;
}

const DAY_MS = 24 * 60 * 60_000;

export type PlacementNextMove =
  | { kind: 'send'; step: PlacementStep }
  | { kind: 'wait'; reason: 'pause' | 'gate' | 'running' }
  | { kind: 'drop'; step: PlacementStep; message: string }
  | { kind: 'verify'; notSent?: string }
  | { kind: 'expire'; message: string }
  | { kind: 'fail'; message: string };

interface StoredVerdict extends Partial<PlacementVerdict> {
  outcome?: { projectedRatio: number; actualRatio: number; measuredAt: number };
  outcomeUnavailable?: boolean;
}

function outcomeOf(
  action: PlacementAction,
): Pick<
  RebalanceRunView,
  'outcome' | 'outcomeUnavailable' | 'verdict' | 'verdictReason' | 'rollbackRequested'
> {
  const stored = (action.verdict ?? {}) as StoredVerdict;
  if (stored.verdict === undefined) {
    return { outcome: stored.outcome, outcomeUnavailable: stored.outcomeUnavailable };
  }
  if (action.verifiedAt === null) return { outcomeUnavailable: true };
  if (stored.verdict === 'inconclusive') {
    return {
      outcomeUnavailable: true,
      verdict: 'inconclusive',
      verdictReason: stored.reason ?? 'no_samples',
    };
  }
  if (stored.verdict === 'worse') {
    return action.rolledBackBy === null
      ? { verdict: 'worse' }
      : { verdict: 'worse', rollbackRequested: true };
  }
  return {
    outcome: {
      projectedRatio: stored.projectedNodeRatio ?? 0,
      actualRatio: stored.measuredNodeRatio ?? 0,
      measuredAt: action.verifiedAt,
    },
    verdict: stored.verdict,
  };
}

export const slotsOf = (ranges: ReadonlyArray<readonly [number, number]>) =>
  ranges.flatMap(([start, end]) => Array.from({ length: end - start + 1 }, (_, i) => start + i));

const rangeText = (ranges: ReadonlyArray<readonly [number, number]>) =>
  ranges.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(', ');

export function stepsOf(
  actionId: string,
  plan: RebalancePlan,
  bytes: (move: RebalanceMove) => number,
): PlacementStep[] {
  return plan.moves.map((move, index) => ({
    actionId,
    index,
    state: 'planned',
    sourceNodeId: plan.sourceShardId,
    targetNodeId: move.targetShardId,
    targetShardId: move.targetShardId,
    targetAddr: move.targetAddr,
    ranges: move.ranges.map(([start, end]) => [start, end]),
    jobsBefore: null,
    job: null,
    cancelRequestedAt: null,
    cancelAcceptedAt: null,
    cancelMaybeSentAt: null,
    failedBeforeCancel: null,
    bytesEstimated: bytes(move),
    keysMoved: move.keyCount,
    slotsMoved: move.slotCount,
    slotCpuBefore: move.cpuUsecPerSecond,
    sendingAt: null,
    claimOrder: null,
    startedAt: null,
    endedAt: null,
  }));
}

export function budgetUse(
  steps: readonly PlacementStep[],
  now: number,
): { jobsUsed: number; bytesUsed: number } {
  const sent = steps.filter(
    (step) => step.sendingAt !== null && step.sendingAt >= now - PLACEMENT_BUDGET_WINDOW_MS,
  );
  return {
    jobsUsed: sent.length,
    bytesUsed: sent.reduce((total, step) => total + step.bytesEstimated, 0),
  };
}

export function cooldownSlots(
  steps: readonly PlacementStep[],
  settings: Pick<PlacementSettings, 'slotCooldownDays' | 'noReturnDays'>,
  now: number,
): { cooldown: Set<number>; noReturn: Map<number, Set<string>> } {
  const cooldown = new Set<number>();
  const noReturn = new Map<number, Set<string>>();
  for (const step of steps) {
    if (step.state !== 'done' || step.endedAt === null) continue;
    const age = now - step.endedAt;
    const cooling = age < settings.slotCooldownDays * DAY_MS;
    const barred = age < settings.noReturnDays * DAY_MS;
    for (const slot of slotsOf(step.ranges)) {
      if (cooling) cooldown.add(slot);
      if (barred) noReturn.set(slot, (noReturn.get(slot) ?? new Set()).add(step.sourceNodeId));
    }
  }
  return { cooldown, noReturn };
}

/**
 * The gate decisions of one step, newest first. Decisions of other steps come
 * between them once a run goes past a step held by its target's memory: a step
 * the budget recount gave back leaves them alone, and so does its allowed check.
 * A step that was let go ahead ends the list, as it starts that step's wait over.
 */
export function ownGateDecisions(
  decisions: readonly PlacementGateDecision[],
  stepIndex: number | null,
): PlacementGateDecision[] {
  const own: PlacementGateDecision[] = [];
  const givenBack = new Set<number | null>();
  for (let i = decisions.length - 1; i >= 0; i--) {
    const decision = decisions[i];
    if (decision.stepIndex === stepIndex) {
      own.push(decision);
    } else if (decision.givenBack) {
      givenBack.add(decision.stepIndex);
    } else if (decision.result.allowed && !givenBack.has(decision.stepIndex)) {
      break;
    }
  }
  return own;
}

function blockedSince(action: PlacementAction, stepIndex: number, now: number): number {
  let since = now;
  for (const decision of ownGateDecisions(action.gateDecisions, stepIndex)) {
    if (decision.result.allowed) break;
    since = decision.at;
  }
  return since;
}

export function placementAutoBudget(
  action: Pick<PlacementAction, 'kind' | 'modeAtCreation'>,
): boolean {
  return action.modeAtCreation === 'auto' && action.kind !== 'rollback';
}

export function placementBudgetLimits(
  action: Pick<PlacementAction, 'kind' | 'modeAtCreation'>,
  settings: Pick<PlacementSettings, 'maxMigrationsPerHour' | 'maxBytesPerHour'>,
): { maxMigrationsPerHour: number; maxBytesPerHour: number } {
  return placementBudgetOf(placementAutoBudget(action), settings);
}

export function nextMove(
  action: PlacementAction,
  steps: readonly PlacementStep[],
  facts: {
    gate: PlacementGateResult;
    nodes: readonly RunNode[] | null;
    now: number;
    /**
     * The planned step the gate was run for, when the runner went past a first
     * step held by its own target's memory. Defaults to the first planned step.
     */
    stepIndex?: number;
  },
): PlacementNextMove {
  const ordered = [...steps].sort((a, b) => a.index - b.index);
  if (ordered.some((step) => step.state === 'sending' || step.state === 'running')) {
    return { kind: 'wait', reason: 'running' };
  }
  const failed = ordered.find((step) => step.state === 'failed');
  if (failed) return { kind: 'fail', message: failed.job?.message ?? 'A step failed.' };
  const done = ordered.filter((step) => step.state === 'done');
  const planned = ordered.filter((step) => step.state === 'planned');
  const next =
    (facts.stepIndex === undefined
      ? undefined
      : planned.find((step) => step.index === facts.stepIndex)) ?? planned[0];
  if (!next) {
    return done.length > 0
      ? { kind: 'verify' }
      : { kind: 'fail', message: 'No step moved any slots.' };
  }
  const lastEnd = Math.max(...done.map((step) => step.endedAt ?? 0), -Infinity);
  if (facts.now - lastEnd < PLACEMENT_STEP_PAUSE_MS) return { kind: 'wait', reason: 'pause' };
  const source = facts.nodes?.find((node) => node.id === next.sourceNodeId);
  if (facts.nodes && !owns(source, next.ranges)) {
    return {
      kind: 'drop',
      step: next,
      message: `Slots ${rangeText(next.ranges)} left the source before this step was sent.`,
    };
  }
  const unreached = next.job?.unreadSince;
  if (unreached !== undefined && facts.now - unreached >= PLACEMENT_STEP_BLOCKED_MS) {
    return done.length > 0
      ? { kind: 'verify', notSent: 'Not sent: the source could not be reached for 30 minutes.' }
      : { kind: 'expire', message: 'The source could not be reached for 30 minutes.' };
  }
  if (!facts.gate.allowed) {
    const blocked = facts.now - blockedSince(action, next.index, facts.now);
    if (action.state === 'approved' && action.kind !== 'rollback') {
      return blocked >= PLACEMENT_APPROVED_BLOCKED_MS
        ? { kind: 'expire', message: 'The gate stayed closed for 15 minutes after approval.' }
        : { kind: 'wait', reason: 'gate' };
    }
    if (blocked < PLACEMENT_STEP_BLOCKED_MS) return { kind: 'wait', reason: 'gate' };
    return done.length > 0
      ? { kind: 'verify' }
      : {
          kind: 'expire',
          message: 'The gate stayed closed for 30 minutes before any step moved slots.',
        };
  }
  return { kind: 'send', step: next };
}

const defined = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as T;

const STEP_OF_JOB: Record<RebalanceJobState, PlacementStepState> = {
  planned: 'planned',
  starting: 'running',
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'failed',
};

const RUN_OF_JOB: Record<RebalanceJobState, RebalanceRunState> = {
  planned: 'running',
  starting: 'running',
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'unknown',
};

export function stepAsRun(step: PlacementStep): RebalanceRun {
  const job = step.job;
  const live = step.state === 'sending' || step.state === 'running';
  const ended = viewJobState(step);
  const cancelAcceptedAt = step.cancelAcceptedAt ?? step.cancelMaybeSentAt ?? undefined;
  const heldForCancel =
    ended === 'failed' && step.cancelRequestedAt != null && cancelAcceptedAt === undefined;
  const state: RebalanceJobState = heldForCancel ? 'running' : ended;
  const runJob: RunJob = defined({
    targetShardId: step.targetNodeId,
    targetAddr: step.targetAddr,
    ranges: step.ranges,
    state,
    jobName: job?.jobName,
    phase: job?.phase,
    message: job?.message,
    finishedSeenAt: job?.finishedSeenAt,
    unreadSince: job?.unreadSince,
  });
  return defined({
    sourceShardId: step.sourceNodeId,
    sourceAddr: '',
    startedBy: { userId: null, email: null },
    startedAt: step.sendingAt ?? step.startedAt ?? 0,
    projectedRatio: 0,
    jobs: [runJob],
    jobsBefore: step.jobsBefore ?? [],
    state: RUN_OF_JOB[state],
    endedAt: live ? undefined : (step.endedAt ?? undefined),
    failedBeforeCancel: step.failedBeforeCancel ?? undefined,
    cancelRequestedAt: step.cancelRequestedAt ?? undefined,
    cancelAcceptedAt,
  });
}

const jobOf = (job: RunJob): PlacementStepJob =>
  defined({
    jobName: job.jobName,
    state: job.state,
    phase: job.phase,
    message: job.message,
    finishedSeenAt: job.finishedSeenAt,
    unreadSince: job.unreadSince,
  });

function stepFromRun(step: PlacementStep, run: RebalanceRun, now: number): PlacementStep {
  const [job] = run.jobs;
  const state = run.state === 'running' ? 'running' : STEP_OF_JOB[job.state];
  return {
    ...step,
    state,
    job: jobOf(job),
    endedAt: state === 'running' ? null : (step.endedAt ?? now),
  };
}

/** The source's view of the step's job: the target lists it as an import, with its own phases. */
export function exportViewOf(step: Pick<PlacementStep, 'job' | 'sourceNodeId'>, report: RunReport) {
  const jobName = step.job?.jobName;
  if (jobName === undefined) return undefined;
  const views = report.jobViews.filter((view) => view.jobName === jobName);
  return (
    views.find((view) => view.state === 'migrating') ??
    views.find((view) => view.state === undefined && view.sourceNodeId === step.sourceNodeId)
  );
}

/** `readFrom` is when the read of `report` was started, at or before anything it shows. */
export function followStep(
  step: PlacementStep,
  report: RunReport,
  nodes: readonly RunNode[],
  now: number,
  readFrom: number = now,
): PlacementStep {
  if (step.state !== 'running') return step;
  const next = stepFromRun(step, followRun(stepAsRun(step), report, nodes, now), now);
  const exportView = exportViewOf(next, report);
  // A buffer read as empty is kept too: only a buffer never read cannot refute a counter rise.
  const seen = [step.job?.exportPeakBytes, exportView?.remainingReplBytes].filter(
    (bytes) => bytes !== undefined,
  );
  return {
    ...next,
    job: next.job && {
      ...exportFieldsOf(step.job),
      ...next.job,
      ...(seen.length > 0 ? { exportPeakBytes: Math.max(...seen) } : {}),
      ...timedSnapshot(step, exportView?.phase, next.state, now, readFrom),
    },
  };
}

/** What a recovery can say about the snapshot's start: only an earlier phase brackets it. */
function snapshotStartOf(
  step: PlacementStep,
  jobName: string | undefined,
  report: RunReport,
  readFrom: number,
): Partial<PlacementStepJob> {
  if (step.job?.snapshotUntimed || step.job?.snapshotStartedAt !== undefined) return {};
  const phase = exportViewOf({ ...step, job: { state: 'running', jobName } }, report)?.phase;
  return phase !== undefined && BEFORE_SNAPSHOT.has(phase)
    ? { snapshotStartAfter: Math.max(step.job?.snapshotStartAfter ?? 0, readFrom) }
    : { snapshotUntimed: true };
}

export function recoverStep(
  step: PlacementStep,
  report: RunReport,
  nodes: readonly RunNode[],
  now: number,
  readFrom: number = now,
): PlacementStep {
  if (step.state !== 'sending' && step.state !== 'running') return step;
  const run = stepAsRun(step);
  const [job] = run.jobs;
  const known = step.job?.jobName;
  // A step just sent has no job name until its first follow: match its job before judging the clock.
  const listed =
    step.state === 'running' && known !== undefined
      ? undefined
      : report.jobViews.find((entry) => matchesJob(run, job, entry));
  const start = snapshotStartOf(step, known ?? listed?.jobName, report, readFrom);
  if (step.state === 'running') {
    if (Object.keys(start).length > 0) {
      step = { ...step, job: { ...(step.job ?? { state: 'starting' }), ...start } };
    }
    if (known !== undefined) return step;
  }
  if (listed?.jobName !== undefined) {
    return {
      ...step,
      state: 'running',
      job: defined({
        ...exportFieldsOf(step.job),
        jobName: listed.jobName,
        state: 'running',
        phase: listed.phase,
        ...start,
      }),
      startedAt: step.startedAt ?? now,
    };
  }
  const failed = report.failed.find((entry) => matchesJob(run, job, entry));
  if (failed) {
    return {
      ...step,
      state: 'failed',
      job: {
        ...exportFieldsOf(step.job),
        jobName: failed.jobName,
        state: 'failed',
        message: failed.message,
      },
      endedAt: now,
    };
  }
  if (
    owns(
      nodes.find((node) => node.id === step.targetNodeId),
      step.ranges,
    )
  ) {
    return {
      ...step,
      state: 'done',
      job: { ...(step.job ?? {}), state: 'succeeded' },
      endedAt: now,
    };
  }
  const read =
    report.complete !== false ||
    [step.sourceNodeId, step.targetNodeId].every((id) => report.jobsReadNodeIds?.includes(id));
  if (!read) {
    const prior = step.job?.unreadSince;
    const since = prior !== undefined && prior >= (step.sendingAt ?? -Infinity) ? prior : now;
    if (now - since < REBALANCE_JOB_LISTING_GRACE_MS) {
      return since === step.job?.unreadSince
        ? step
        : { ...step, job: { ...(step.job ?? { state: 'starting' }), unreadSince: since } };
    }
    return {
      ...step,
      state: 'failed',
      job: {
        ...(step.job ?? {}),
        state: 'unknown',
        message: "The cluster could not be read to find this step's job.",
      },
      endedAt: now,
    };
  }
  const sentAt = step.sendingAt ?? step.startedAt ?? now;
  if (now - sentAt < REBALANCE_JOB_LISTING_GRACE_MS) return step;
  return {
    ...step,
    state: 'failed',
    job: {
      ...exportFieldsOf(step.job),
      state: 'failed',
      message: 'No job found after a restart.',
    },
    endedAt: now,
  };
}

function viewJobState(step: PlacementStep): RebalanceJobState {
  switch (step.state) {
    case 'planned':
      return 'planned';
    case 'sending':
      return 'starting';
    case 'running':
      return step.job?.state === 'running' ? 'running' : 'starting';
    case 'done':
      return 'succeeded';
    case 'failed':
      return step.job?.state === 'unknown' ? 'unknown' : 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

function viewRunState(
  state: PlacementAction['state'],
  jobs: readonly RebalanceRunJob[],
): RebalanceRunState {
  switch (state) {
    case 'verifying':
    case 'succeeded':
    case 'ineffective':
    case 'inconclusive':
      return 'succeeded';
    case 'failed':
    case 'rollback_failed':
    case 'rollback_blocked':
      return jobs.some((job) => job.state === 'unknown') &&
        !jobs.some((job) => job.state === 'failed')
        ? 'unknown'
        : 'failed';
    case 'aborted':
    case 'expired':
    case 'rejected':
    case 'rolled_back':
      return 'cancelled';
    case 'rolling_back':
      return 'rolling_back';
    default:
      return 'running';
  }
}

const RUN_ROLLBACK: Partial<Record<PlacementAction['state'], RebalanceRunRollback>> = {
  rolling_back: 'running',
  rolled_back: 'done',
  rollback_failed: 'failed',
  rollback_blocked: 'blocked',
};

export type EndState =
  | 'failed'
  | 'aborted'
  | 'expired'
  | 'rolled_back'
  | 'rollback_blocked'
  | 'rollback_failed';

export const ROLLBACK_END: Record<EndState, EndState> = {
  failed: 'rollback_failed',
  aborted: 'rollback_failed',
  expired: 'rollback_blocked',
  rolled_back: 'rolled_back',
  rollback_blocked: 'rollback_blocked',
  rollback_failed: 'rollback_failed',
};

function linkedEnd(linked: PlacementAction['state']): PlacementAction['state'] {
  const ended = (ROLLBACK_END as Partial<Record<PlacementAction['state'], EndState>>)[linked];
  return ended ?? 'rollback_failed';
}

function runRollback(
  action: PlacementAction,
  linked: PlacementAction['state'] | undefined,
): RebalanceRunRollback | undefined {
  if (linked === undefined) return RUN_ROLLBACK[action.state];
  return PLACEMENT_OPEN_STATES.includes(linked) ? 'running' : RUN_ROLLBACK[linkedEnd(linked)];
}

function settledState(
  action: PlacementAction,
  linked: PlacementAction['state'] | undefined,
): PlacementAction['state'] {
  return linked !== undefined &&
    !PLACEMENT_OPEN_STATES.includes(linked) &&
    (action.state === 'rolling_back' || PLACEMENT_ROLLBACK_RETRYABLE.includes(action.state))
    ? linkedEnd(linked)
    : action.state;
}

export function actionRunView(
  action: PlacementAction,
  steps: readonly PlacementStep[],
  linkedRollback?: PlacementAction['state'],
): RebalanceRunView {
  const plan = action.plan as Partial<RebalancePlan> | null;
  const source = plan?.projection?.find((row) => row.role === 'source');
  const approver = action.approvedBy;
  const named = approver !== null && approver.via !== 'anonymous' && approver.via !== 'system';
  const ordered = [...steps].sort((a, b) => a.index - b.index);
  const jobs: RebalanceRunJob[] = ordered.map((step) =>
    defined({
      targetShardId: step.targetShardId,
      targetAddr: step.targetAddr,
      ranges: step.ranges,
      state: viewJobState(step),
      jobName: step.job?.jobName,
      phase: step.job?.phase,
      message: step.job?.message,
    }),
  );
  const rollback = runRollback(action, linkedRollback);
  const state =
    rollback === 'running'
      ? 'rolling_back'
      : viewRunState(settledState(action, linkedRollback), jobs);
  const stepEnds = ordered.flatMap((step) => (step.endedAt === null ? [] : [step.endedAt]));
  const endedAt =
    action.endedAt ??
    (state !== 'running' && stepEnds.length > 0 ? Math.max(...stepEnds) : undefined);
  return defined({
    actionId: action.id,
    sourceShardId: action.sourceShardId,
    sourceAddr: source?.nodeAddr ?? '',
    startedBy: named
      ? { userId: approver.userId, email: approver.email }
      : { userId: null, email: null },
    startedAt: action.startedAt ?? action.approvedAt ?? action.createdAt,
    projectedRatio: source?.after.ratio ?? 0,
    jobs,
    state,
    endedAt,
    rollback,
    ...outcomeOf(action),
  });
}
