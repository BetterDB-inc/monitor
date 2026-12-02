import {
  PLACEMENT_PROPOSAL_TTL_MS,
  type PlacementAction,
  type PlacementMode,
  type PlacementPolicyInvalid,
  type PlacementSettings,
  type PlacementStep,
  type PlacementTriggerRead,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import {
  DEFAULT_REBALANCE_POLICY,
  movesExcludedBy,
  type RebalancePlan,
  type RebalanceProjection,
} from '../anomaly-detection/rebalance-planner';
import { hotShardRatio } from '../anomaly-detection/hot-shard-detector';
import { median } from '../latency-regression/regression-detector';
import {
  pickMoves,
  sameMovesInAnyOrder,
  type ConfirmedMove,
} from '../anomaly-detection/slot-rebalance-run';
import {
  PLACEMENT_PROPOSAL_NOT_SENT,
  PLACEMENT_PROPOSAL_PLAN_CHANGED,
  PLACEMENT_PROPOSAL_POLICY_CHANGED,
  PLACEMENT_PROPOSAL_TIMED_OUT,
  PLACEMENT_PROPOSAL_UNMATCHED,
  stepsOf,
} from './placement-steps';
import { monitorOfLoadBefore } from './placement-guard';

export interface PlacementProposalPolicy {
  mode: PlacementMode;
  settings: PlacementSettings;
  version: number;
  invalid: PlacementPolicyInvalid | null;
  paused: boolean;
}

export type PlacementProposerStore = Pick<
  StoragePort,
  | 'createPlacementActionIfNoneOpen'
  | 'getPlacementAction'
  | 'listOpenPlacementActions'
  | 'listPlacementActions'
  | 'listPlacementPolicies'
  | 'transitionPlacementAction'
  | 'updatePlacementStep'
>;

export interface PlacementProposerDeps {
  store: PlacementProposerStore;
  plansOf: (seedId: string) => RebalancePlan[];
  triggerOf: (seedId: string, shardId: string) => PlacementTriggerRead | null;
  slotOwnersOf?: (seedId: string) => readonly string[] | null;
  churnOf?: (
    seedId: string,
    moves: RebalancePlan['moves'],
    settings: PlacementSettings,
  ) => Promise<{ cooldown: number; noReturn: number }>;
  policyOf: (seedId: string) => Promise<PlacementProposalPolicy>;
  budgetOf: (seedId: string) => Promise<{ jobsUsed: number; bytesUsed: number }>;
  bytesPerKeyOf: (seedId: string, shardId: string) => Promise<number | null>;
  knows: (seedId: string) => boolean;
  monitorId?: string;
  proposed?: (action: PlacementAction, steps: PlacementStep[]) => void;
  now?: () => number;
  newId?: () => string;
  warn?: (message: string) => void;
}

export const PLACEMENT_PROPOSE_EVERY_MS = 30_000;

const LEFT_APPROVE = 'The cluster left Approve mode.';
const SLACK = 1e-6;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const REJECTED_HOLD_MS = 30 * 60_000;
const REJECTED_READ = 100;

const useOf = (steps: PlacementStep[]) => ({
  jobsUsed: steps.length,
  bytesUsed: steps.reduce((total, step) => total + step.bytesEstimated, 0),
});

export const plannedMovesOf = (action: PlacementAction): RebalancePlan['moves'] =>
  (action.plan as Partial<RebalancePlan> | null)?.moves ?? [];

const rangesMeet = (
  ours: ReadonlyArray<readonly [number, number]>,
  theirs: ReadonlyArray<readonly [number, number]>,
) => ours.some(([start, end]) => theirs.some(([from, to]) => start <= to && from <= end));

function excludes(
  plan: Pick<RebalancePlan, 'sourceShardId' | 'moves'>,
  settings: PlacementSettings,
): boolean {
  return movesExcludedBy(plan, {
    ...DEFAULT_REBALANCE_POLICY,
    excludedShardIds: settings.excludedShardIds,
    excludedSlots: settings.excludedSlots,
  });
}

function sharesMoves(plan: RebalancePlan, action: PlacementAction): boolean {
  if (action.sourceShardId !== plan.sourceShardId) return false;
  const theirs = plannedMovesOf(action);
  return plan.moves.some((ours) =>
    theirs.some(
      (move) => move.targetShardId === ours.targetShardId && rangesMeet(ours.ranges, move.ranges),
    ),
  );
}

export function trimPlan(plan: RebalancePlan, keep: number, resolveRatio: number): RebalancePlan {
  if (keep >= plan.moves.length) return plan;
  const moves = plan.moves.slice(0, keep);
  const dropped = plan.moves.slice(keep);
  const kept = new Set(moves.map((move) => move.targetShardId));
  const returned = dropped.reduce((total, move) => total + move.cpuUsecPerSecond, 0);
  const droppedCpu = new Map<string, number>();
  for (const move of dropped) {
    droppedCpu.set(
      move.targetShardId,
      (droppedCpu.get(move.targetShardId) ?? 0) + move.cpuUsecPerSecond,
    );
  }
  const afterCpu = (row: RebalanceProjection) =>
    row.role === 'source'
      ? row.after.cpuUsecPerSecond + returned
      : row.after.cpuUsecPerSecond - (droppedCpu.get(row.shardId) ?? 0);
  const totalCpu = plan.projection.reduce((total, row) => total + row.before.cpuUsecPerSecond, 0);
  const medianAfter = median(
    plan.projection
      .filter(
        (row) =>
          row.role === 'source' ||
          kept.has(row.shardId) ||
          (row.hadSlots ?? row.before.cpuUsecPerSecond > 0),
      )
      .map(afterCpu),
  );
  const projection = plan.projection.map((row): RebalanceProjection => {
    const cpu = afterCpu(row);
    return {
      ...row,
      role: row.role === 'target' && !kept.has(row.shardId) ? 'other' : row.role,
      after: {
        cpuUsecPerSecond: cpu,
        share: totalCpu > 0 ? cpu / totalCpu : 0,
        ratio: hotShardRatio(cpu, medianAfter),
      },
    };
  });
  const source = projection.find((row) => row.role === 'source');
  const { commands, ...rest } = plan;
  return {
    ...rest,
    moves,
    projection,
    medianAfter,
    effect: source && source.after.ratio <= resolveRatio + SLACK ? 'resolves' : 'headroom',
    warnings: plan.warnings.filter(
      (warning) => warning.code === 'source_fork' || kept.has(warning.shardId),
    ),
  };
}

function freesEnough(plan: RebalancePlan): boolean {
  if (plan.effect !== 'headroom') return true;
  const sourceCpu =
    plan.projection.find((row) => row.role === 'source')?.before.cpuUsecPerSecond ?? 0;
  const freed = plan.moves.reduce((total, move) => total + move.cpuUsecPerSecond, 0);
  return freed >= DEFAULT_REBALANCE_POLICY.headroomShare * sourceCpu - SLACK;
}

export class PlacementProposer {
  private readonly store: PlacementProposerStore;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly warn: (message: string) => void;
  private readonly monitorId: string;

  constructor(private readonly deps: PlacementProposerDeps) {
    this.store = deps.store;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.warn = deps.warn ?? (() => {});
    this.monitorId = deps.monitorId ?? crypto.randomUUID();
  }

  private owns(action: PlacementAction): boolean {
    return monitorOfLoadBefore(action.loadBefore) === this.monitorId;
  }

  async tick(): Promise<void> {
    let approving: Set<string>;
    let open: PlacementAction[];
    try {
      const policies = await this.store.listPlacementPolicies();
      approving = new Set(
        policies.filter((policy) => policy.mode === 'approve').map((policy) => policy.connectionId),
      );
      open = await this.store.listOpenPlacementActions();
    } catch (err) {
      this.warn(`The placement proposer could not read the policies: ${errorText(err)}`);
      return;
    }
    for (const action of open) {
      if (action.state !== 'proposed' || approving.has(action.connectionId)) continue;
      try {
        await this.expire(action, LEFT_APPROVE);
      } catch (err) {
        this.warn(`The placement proposer could not expire ${action.id}: ${errorText(err)}`);
      }
    }
    for (const seedId of approving) {
      if (!this.deps.knows(seedId)) continue;
      try {
        await this.proposeFor(seedId, open);
      } catch (err) {
        this.warn(`The placement proposer failed on ${seedId}: ${errorText(err)}`);
      }
    }
  }

  async proposeFor(seedId: string, listed?: readonly PlacementAction[]): Promise<void> {
    const now = this.now();
    const open: PlacementAction[] = [];
    const busy = new Set<string>();
    for (const action of listed ?? (await this.store.listOpenPlacementActions())) {
      if (action.connectionId !== seedId) continue;
      if (action.state !== 'proposed') busy.add(action.sourceShardId);
      else if (now - action.createdAt >= PLACEMENT_PROPOSAL_TTL_MS) {
        await this.expire(action, PLACEMENT_PROPOSAL_TIMED_OUT);
      } else open.push(action);
    }
    const policy = await this.deps.policyOf(seedId);
    if (
      policy.mode !== 'approve' ||
      policy.paused ||
      (policy.invalid && !policy.invalid.exclusionsReadable)
    )
      return;
    const { settings } = policy;
    const eligible = this.deps
      .plansOf(seedId)
      .filter((plan) => !busy.has(plan.sourceShardId) && !excludes(plan, settings));
    const wanted = eligible.filter(
      (plan) => this.deps.triggerOf(seedId, plan.sourceShardId)?.state === 'over',
    );
    const owners = this.deps.slotOwnersOf?.(seedId) ?? null;
    for (const action of [...open]) {
      if (!this.owns(action) || !this.planGone(seedId, action, settings, owners)) continue;
      if (await this.expire(action, PLACEMENT_PROPOSAL_UNMATCHED))
        open.splice(open.indexOf(action), 1);
    }
    let sent: { jobsUsed: number; bytesUsed: number } | null = null;
    let held: Map<string, { jobsUsed: number; bytesUsed: number }> | null = null;
    let rejected: PlacementAction[] | null = null;
    for (const plan of wanted) {
      if (plan.execution?.available === false) continue;
      const existing = open.find((action) => action.sourceShardId === plan.sourceShardId);
      const policyChanged = existing?.policyVersion !== policy.version;
      if (
        existing &&
        (!this.owns(existing) || (!policyChanged && pickMoves(plan, plannedMovesOf(existing))))
      )
        continue;
      sent ??= await this.deps.budgetOf(seedId);
      held ??= await this.heldBy(open);
      let budget = sent;
      for (const [sourceShardId, use] of held) {
        if (sourceShardId === plan.sourceShardId) continue;
        budget = {
          jobsUsed: budget.jobsUsed + use.jobsUsed,
          bytesUsed: budget.bytesUsed + use.bytesUsed,
        };
      }
      const sized = await this.sized(seedId, plan, policy, budget);
      if (!sized || (await this.churns(seedId, sized.plan, settings))) continue;
      rejected ??= await this.rejectedSince(seedId, now);
      if (rejected.some((action) => sharesMoves(sized.plan, action))) continue;
      if (existing) {
        const message = policyChanged
          ? PLACEMENT_PROPOSAL_POLICY_CHANGED
          : PLACEMENT_PROPOSAL_PLAN_CHANGED;
        if (!(await this.expire(existing, message))) continue;
        held.delete(plan.sourceShardId);
      }
      const steps = await this.create(seedId, sized.plan, sized.bytesPerKey, policy, now);
      if (steps) held.set(plan.sourceShardId, useOf(steps));
    }
  }

  private planGone(
    seedId: string,
    action: PlacementAction,
    settings: PlacementSettings,
    owners: readonly string[] | null,
  ): boolean {
    const source = action.sourceShardId;
    if (excludes({ sourceShardId: source, moves: plannedMovesOf(action) }, settings)) return true;
    if (this.deps.triggerOf(seedId, source)?.state === 'under') return true;
    return owners !== null && owners.length > 0 && !owners.includes(source);
  }

  private async churns(
    seedId: string,
    plan: RebalancePlan,
    settings: PlacementSettings,
  ): Promise<boolean> {
    if (!this.deps.churnOf) return false;
    const { cooldown, noReturn } = await this.deps.churnOf(seedId, plan.moves, settings);
    return cooldown > 0 || noReturn > 0;
  }

  private async heldBy(
    open: PlacementAction[],
  ): Promise<Map<string, { jobsUsed: number; bytesUsed: number }>> {
    const reads = await Promise.all(open.map((action) => this.store.getPlacementAction(action.id)));
    const held = new Map<string, { jobsUsed: number; bytesUsed: number }>();
    for (const read of reads) {
      if (read) held.set(read.action.sourceShardId, useOf(read.steps));
    }
    return held;
  }

  private async rejectedSince(seedId: string, now: number): Promise<PlacementAction[]> {
    const page = await this.store.listPlacementActions(seedId, {
      states: ['rejected'],
      from: now - REJECTED_HOLD_MS - PLACEMENT_PROPOSAL_TTL_MS,
      limit: REJECTED_READ,
    });
    return page.items.filter(
      (action) => now - (action.endedAt ?? action.createdAt) < REJECTED_HOLD_MS,
    );
  }

  private async sized(
    seedId: string,
    plan: RebalancePlan,
    policy: PlacementProposalPolicy,
    budget: { jobsUsed: number; bytesUsed: number },
  ): Promise<{ plan: RebalancePlan; bytesPerKey: number } | null> {
    const { settings } = policy;
    const jobsLeft = settings.maxMigrationsPerHour - budget.jobsUsed;
    if (jobsLeft <= 0) return null;
    const bytesPerKey = await this.deps.bytesPerKeyOf(seedId, plan.sourceShardId);
    if (bytesPerKey === null) return null;
    const bytesOf = (count: number) =>
      plan.moves
        .slice(0, count)
        .reduce((total, move) => total + Math.round(move.keyCount * bytesPerKey), 0);
    const bytesLeft = settings.maxBytesPerHour - budget.bytesUsed;
    let keep = Math.min(plan.moves.length, jobsLeft);
    while (keep > 0 && bytesOf(keep) > bytesLeft) keep -= 1;
    if (keep === 0) return null;
    const trimmed = trimPlan(plan, keep, settings.resolveRatio);
    return trimmed === plan || freesEnough(trimmed) ? { plan: trimmed, bytesPerKey } : null;
  }

  private async create(
    seedId: string,
    plan: RebalancePlan,
    bytesPerKey: number,
    policy: PlacementProposalPolicy,
    now: number,
  ): Promise<PlacementStep[] | null> {
    const { execution, gate, ...kept } = plan;
    const id = this.newId();
    const steps = stepsOf(id, kept, (move) => Math.round(move.keyCount * bytesPerKey));
    const source = kept.projection.find((row) => row.role === 'source');
    const action: PlacementAction = {
      id,
      connectionId: seedId,
      clusterNodes: [
        ...new Set([kept.sourceShardId, ...kept.moves.map((move) => move.targetShardId)]),
      ],
      kind: 'spread',
      state: 'proposed',
      modeAtCreation: 'approve',
      plan: kept,
      settingsSnapshot: policy.settings,
      policyVersion: policy.version,
      gateDecisions: [],
      approvedBy: null,
      loadBefore: { monitorId: this.monitorId },
      loadProjected: source ? { projectedRatio: source.after.ratio } : null,
      loadMeasured: null,
      verdict: null,
      sourceShardId: kept.sourceShardId,
      rollbackOf: null,
      rolledBackBy: null,
      createdAt: now,
      approvedAt: null,
      startedAt: null,
      endedAt: null,
      verifiedAt: null,
      anomalyEventIds: [],
      message: null,
    };
    const created = await this.store.createPlacementActionIfNoneOpen(action, steps);
    if (!created) return null;
    this.deps.proposed?.(created, steps);
    return steps;
  }

  private async expire(action: PlacementAction, message: string): Promise<boolean> {
    return Boolean(await expirePlacementProposal(this.store, action.id, message, this.now()));
  }
}

export async function expirePlacementProposal(
  store: Pick<
    StoragePort,
    'transitionPlacementAction' | 'getPlacementAction' | 'updatePlacementStep'
  >,
  actionId: string,
  message: string,
  now: number,
): Promise<PlacementAction | null> {
  const expired = await store.transitionPlacementAction(actionId, ['proposed'], {
    state: 'expired',
    message,
  });
  if (expired) await cancelPlannedSteps(store, actionId, PLACEMENT_PROPOSAL_NOT_SENT, now);
  return expired;
}

export type PlacementProposalRefusal =
  | { status: 'not_proposed'; state: PlacementAction['state'] }
  | { status: 'not_found' }
  | { status: 'changed'; reason: 'plan_changed' };

export async function checkPlacementProposal(
  store: Pick<
    StoragePort,
    'transitionPlacementAction' | 'getPlacementAction' | 'updatePlacementStep'
  >,
  read: { action: PlacementAction },
  confirmed: readonly ConfirmedMove[],
  now: number,
): Promise<PlacementProposalRefusal | null> {
  const proposal = read.action;
  if (proposal.state !== 'proposed') return { status: 'not_proposed', state: proposal.state };
  if (now - proposal.createdAt >= PLACEMENT_PROPOSAL_TTL_MS) {
    const expired = await expirePlacementProposal(
      store,
      proposal.id,
      PLACEMENT_PROPOSAL_TIMED_OUT,
      now,
    );
    if (expired) return { status: 'not_proposed', state: expired.state };
    const current = await store.getPlacementAction(proposal.id);
    return current
      ? { status: 'not_proposed', state: current.action.state }
      : { status: 'not_found' };
  }
  if (!sameMovesInAnyOrder(proposal.plan as RebalancePlan, confirmed)) {
    return { status: 'changed', reason: 'plan_changed' };
  }
  return null;
}

export async function cancelPlannedSteps(
  store: Pick<StoragePort, 'getPlacementAction' | 'updatePlacementStep'>,
  actionId: string,
  message: string,
  now: number,
): Promise<void> {
  const read = await store.getPlacementAction(actionId);
  for (const step of read?.steps ?? []) {
    if (step.state !== 'planned') continue;
    await store.updatePlacementStep(actionId, step.index, ['planned'], {
      state: 'cancelled',
      job: { state: 'cancelled', message },
      endedAt: now,
    });
  }
}
