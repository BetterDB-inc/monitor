import {
  PLACEMENT_PROPOSAL_ENDED,
  PLACEMENT_PROPOSAL_TTL_MS,
  excludedPrimaryIds,
  type PlacementAction,
  type PlacementActionState,
  type PlacementAutoHold,
  type PlacementAutoHoldReason,
  type PlacementGateResult,
  type PlacementMode,
  type PlacementPolicy,
  type PlacementPolicyInvalid,
  type PlacementSettings,
  type PlacementStep,
  type PlacementTriggerRead,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import {
  DEFAULT_REBALANCE_POLICY,
  isDefinitiveNoPlan,
  movesExcludedBy,
  noRebalancePlan,
  type RebalanceNoPlanReason,
  type RebalancePlan,
  type RebalanceProjection,
} from '../anomaly-detection/rebalance-planner';
import { hotShardRatio } from '../anomaly-detection/hot-shard-detector';
import { median } from '../latency-regression/regression-detector';
import { pickMoves } from '../anomaly-detection/slot-rebalance-run';
import { slotRangesOverlap } from '../anomaly-detection/topology-divergence';
import {
  PLACEMENT_PROPOSAL_PLAN_CHANGED,
  PLACEMENT_PROPOSAL_POLICY_CHANGED,
  PLACEMENT_PROPOSAL_TIMED_OUT,
  PLACEMENT_PROPOSAL_UNMATCHED,
  stepsOf,
} from './placement-steps';
import { SYSTEM_APPROVER } from './placement-actor';
import { placementBudgetOf } from './placement-gate';
import type { PlacementPingBaseline } from './placement-guard';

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
>;

export interface PlacementProposerDeps {
  store: PlacementProposerStore;
  plansOf: (seedId: string) => RebalancePlan[];
  triggerOf: (seedId: string, shardId: string) => PlacementTriggerRead | null;
  slotOwnersOf?: (seedId: string) => readonly string[] | null;
  noPlanOf?: (seedId: string, shardId: string) => RebalanceNoPlanReason | null;
  clusterNodesOf?: (seedId: string) => ReadonlyArray<{ id: string; master: string }> | null;
  churnOf?: (
    seedId: string,
    moves: RebalancePlan['moves'],
    settings: PlacementSettings,
  ) => Promise<PlacementChurn>;
  policyOf: (seedId: string) => Promise<PlacementProposalPolicy>;
  budgetOf: (seedId: string) => Promise<{ jobsUsed: number; bytesUsed: number }>;
  bytesPerKeyOf: (seedId: string, shardId: string) => Promise<number | null>;
  knows: (seedId: string) => boolean;
  monitorId?: string;
  expire: (actionId: string, message: string) => Promise<PlacementAction | null>;
  proposed?: (action: PlacementAction, steps: PlacementStep[]) => void;
  launch?: (action: PlacementAction, steps: PlacementStep[]) => Promise<void>;
  loadBeforeOf?: (
    seedId: string,
    policy: PlacementProposalPolicy,
    pingBaseline: PlacementPingBaseline[],
  ) => Record<string, unknown>;
  autoGateOf?: (
    seedId: string,
    plan: RebalancePlan,
    churn: PlacementChurn | null,
  ) => Promise<{ gate: PlacementGateResult; pingBaseline: PlacementPingBaseline[] }>;
  recheckOf?: (seedId: string, plan: RebalancePlan) => Promise<string | null>;
  autoHeldOf?: (seedId: string) => string | null;
  now?: () => number;
  newId?: () => string;
  warn?: (message: string) => void;
}

export const PLACEMENT_PROPOSE_EVERY_MS = 30_000;

const LEFT_APPROVE = 'The cluster left Approve mode.';
const SLACK = 1e-6;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const REJECTED_HOLD_MS = 30 * 60_000;
const AUTO_STOPPED_STATES: PlacementActionState[] = ['aborted', 'failed', 'expired'];
const REJECTED_READ = 100;

const useOf = (steps: PlacementStep[]) => ({
  jobsUsed: steps.length,
  bytesUsed: steps.reduce((total, step) => total + step.bytesEstimated, 0),
});

const stepBytesOf = (plan: RebalancePlan, bytesPerKey: number): number[] =>
  plan.moves.map((move) => Math.round(move.keyCount * bytesPerKey));

export const plannedMovesOf = (action: PlacementAction): RebalancePlan['moves'] =>
  (action.plan as Partial<RebalancePlan> | null)?.moves ?? [];

function excludes(
  plan: Pick<RebalancePlan, 'sourceShardId' | 'moves'>,
  settings: PlacementSettings,
  nodes: ReadonlyArray<{ id: string; master: string }>,
): boolean {
  return movesExcludedBy(plan, {
    ...DEFAULT_REBALANCE_POLICY,
    excludedShardIds: excludedPrimaryIds(settings.excludedShardIds, nodes),
    excludedSlots: settings.excludedSlots,
  });
}

function sharesMoves(plan: RebalancePlan, action: PlacementAction): boolean {
  if (action.sourceShardId !== plan.sourceShardId) return false;
  const theirs = plannedMovesOf(action);
  return plan.moves.some((ours) =>
    theirs.some(
      (move) =>
        move.targetShardId === ours.targetShardId && slotRangesOverlap(ours.ranges, move.ranges),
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

export interface PlacementChurn {
  cooldown: number;
  noReturn: number;
}

type PlacementCreatedAs =
  | { mode: 'approve' }
  | { mode: 'auto'; loadBefore: Record<string, unknown> };

const churned = (churn: PlacementChurn | null) =>
  churn !== null && (churn.cooldown > 0 || churn.noReturn > 0);

const AUTO_BUSY = 'Auto starts nothing while another action of the cluster is open.';
export const AUTO_NO_ROOM =
  'No part of this plan that helps fits in what is left of the half of the hourly budget that Auto may use, or the key sizes of its source could not be read.';
const AUTO_CHURN =
  'A shard of this plan moved slots too recently for another move (cooldown or no-return rule).';

export class PlacementProposer {
  private readonly autoHolds = new Map<string, Map<string, PlacementAutoHold>>();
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
    return action.proposedBy === this.monitorId;
  }

  async tick(listed?: readonly PlacementPolicy[]): Promise<void> {
    let acting: Map<string, PlacementMode>;
    let open: PlacementAction[];
    try {
      const policies = listed ?? (await this.store.listPlacementPolicies());
      acting = new Map(
        policies
          .filter((policy) => policy.mode === 'approve' || policy.mode === 'auto')
          .map((policy) => [policy.connectionId, policy.mode]),
      );
      open = await this.store.listOpenPlacementActions();
    } catch (err) {
      this.warn(`The placement proposer could not read the policies: ${errorText(err)}`);
      return;
    }
    for (const seedId of [...this.autoHolds.keys()]) {
      if (acting.get(seedId) !== 'auto') this.autoHolds.delete(seedId);
    }
    for (const action of open) {
      if (action.state !== 'proposed' || acting.has(action.connectionId)) continue;
      try {
        await this.expire(action, LEFT_APPROVE);
      } catch (err) {
        this.warn(`The placement proposer could not expire ${action.id}: ${errorText(err)}`);
      }
    }
    for (const [seedId, stored] of acting) {
      if (!this.deps.knows(seedId)) continue;
      try {
        await this.proposeFor(seedId, open, stored);
      } catch (err) {
        this.warn(`The placement proposer failed on ${seedId}: ${errorText(err)}`);
      }
    }
  }

  async proposeFor(
    seedId: string,
    listed?: readonly PlacementAction[],
    stored?: PlacementMode,
  ): Promise<void> {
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
    const { settings } = policy;
    const nodes = this.deps.clusterNodesOf?.(seedId) ?? [];
    const owners = this.deps.slotOwnersOf?.(seedId) ?? null;
    for (const action of [...open]) {
      const gone = this.owns(action) && this.planGone(seedId, action, settings, nodes, owners);
      if (gone && (await this.expire(action, gone))) open.splice(open.indexOf(action), 1);
    }
    if (stored === 'auto' && policy.mode === 'auto') {
      for (const action of [...open]) {
        if (await this.expire(action, LEFT_APPROVE)) open.splice(open.indexOf(action), 1);
      }
    }
    if (
      (policy.mode !== 'approve' && policy.mode !== 'auto') ||
      policy.paused ||
      (policy.invalid && !policy.invalid.exclusionsReadable)
    ) {
      this.autoHolds.delete(seedId);
      return;
    }
    const eligible = this.deps
      .plansOf(seedId)
      .filter((plan) => !busy.has(plan.sourceShardId) && !excludes(plan, settings, nodes));
    const wanted = eligible.filter(
      (plan) => this.deps.triggerOf(seedId, plan.sourceShardId)?.state === 'over',
    );
    if (policy.mode === 'auto') {
      const holds = new Map<string, PlacementAutoHold>();
      this.autoHolds.set(seedId, holds);
      if (busy.size === 0) await this.runAuto(seedId, wanted, policy, now, holds);
      else {
        for (const plan of wanted) {
          holds.set(plan.sourceShardId, { reason: 'busy', detail: AUTO_BUSY, until: null, at: now });
        }
      }
      return;
    }
    this.autoHolds.delete(seedId);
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
      const sized = await this.sized(seedId, plan, settings, budget);
      if (!sized || churned(await this.churnOf(seedId, sized.plan, settings))) continue;
      rejected ??= await this.rejectedSince(seedId, now);
      if (rejected.some((action) => sharesMoves(sized.plan, action))) continue;
      if (existing) {
        const message = policyChanged
          ? PLACEMENT_PROPOSAL_POLICY_CHANGED
          : PLACEMENT_PROPOSAL_PLAN_CHANGED;
        if (!(await this.expire(existing, message))) continue;
        held.delete(plan.sourceShardId);
      }
      const created = await this.create(seedId, sized.plan, sized.bytesPerKey, policy, now, {
        mode: 'approve',
      });
      if (created) held.set(plan.sourceShardId, useOf(created.steps));
    }
  }

  async autoPlanOf(
    seedId: string,
    plan: RebalancePlan,
    settings: PlacementSettings,
  ): Promise<{ plan: RebalancePlan; stepBytes: number[] | null; fits: boolean }> {
    const budget = await this.deps.budgetOf(seedId);
    const sized = await this.sized(
      seedId,
      plan,
      { ...settings, ...placementBudgetOf(true, settings) },
      budget,
    );
    if (sized) {
      return {
        plan: sized.plan,
        stepBytes: stepBytesOf(sized.plan, sized.bytesPerKey),
        fits: true,
      };
    }
    const bytesPerKey = await this.deps.bytesPerKeyOf(seedId, plan.sourceShardId);
    return {
      plan,
      stepBytes: bytesPerKey === null ? null : stepBytesOf(plan, bytesPerKey),
      fits: false,
    };
  }

  autoHoldOf(seedId: string, sourceShardId: string): PlacementAutoHold | null {
    return this.autoHolds.get(seedId)?.get(sourceShardId) ?? null;
  }

  private async runAuto(
    seedId: string,
    wanted: readonly RebalancePlan[],
    policy: PlacementProposalPolicy,
    now: number,
    holds: Map<string, PlacementAutoHold>,
  ): Promise<void> {
    const { launch, autoGateOf, loadBeforeOf, recheckOf } = this.deps;
    if (!launch || !autoGateOf || !loadBeforeOf || !recheckOf) return;
    const hold = (
      plans: readonly RebalancePlan[],
      reason: PlacementAutoHoldReason,
      detail: string,
      until: number | null = null,
    ) => {
      for (const plan of plans) holds.set(plan.sourceShardId, { reason, detail, until, at: now });
    };
    const held = this.deps.autoHeldOf?.(seedId) ?? null;
    if (held !== null) {
      hold(wanted, 'gate', held);
      return;
    }
    const { settings } = policy;
    const limits = { ...settings, ...placementBudgetOf(true, settings) };
    const budget = await this.deps.budgetOf(seedId);
    const stopped = await this.autoStoppedSince(seedId, now);
    for (const [index, plan] of wanted.entries()) {
      if (plan.execution?.available === false) {
        const cause = plan.execution.blockedBy ? ` (${plan.execution.blockedBy})` : '';
        hold([plan], 'unavailable', `This plan cannot run from the monitor${cause}.`);
        continue;
      }
      const ended = stopped.get(plan.sourceShardId);
      if (ended) {
        hold(
          [plan],
          'stopped',
          `Auto holds ${plan.sourceShardId} for 30 minutes after its last Auto move ended ${ended.state}.`,
          (ended.endedAt ?? now) + REJECTED_HOLD_MS,
        );
        continue;
      }
      const sized = await this.sized(seedId, plan, limits, budget);
      if (!sized) {
        hold([plan], 'no_room', AUTO_NO_ROOM);
        continue;
      }
      const cold = this.coldShard(seedId, sized.plan);
      if (cold) {
        hold(
          [plan],
          'warming',
          `Auto waits until ${cold.shardId} has been measured for a whole sustainMinutes.`,
          cold.until,
        );
        continue;
      }
      const churn = await this.churnOf(seedId, sized.plan, settings);
      if (churned(churn)) {
        hold([plan], 'churn', AUTO_CHURN);
        continue;
      }
      const { gate, pingBaseline } = await autoGateOf(seedId, sized.plan, churn);
      if (!gate.allowed) {
        hold([plan], 'gate', gate.blockers.map((blocker) => blocker.detail).join(' '));
        const clusterWide = gate.blockers.filter((blocker) => blocker.scope === 'cluster');
        if (clusterWide.length === 0) continue;
        hold(
          wanted.slice(index + 1),
          'gate',
          clusterWide.map((blocker) => blocker.detail).join(' '),
        );
        return;
      }
      const failure = await recheckOf(seedId, sized.plan);
      if (failure !== null) {
        hold([plan], 'unavailable', `This plan cannot run from the monitor (${failure}).`);
        continue;
      }
      const loadBefore = loadBeforeOf(seedId, policy, pingBaseline);
      const created = await this.create(seedId, sized.plan, sized.bytesPerKey, policy, now, {
        mode: 'auto',
        loadBefore,
      });
      if (created) await launch(created.action, created.steps);
      else hold([plan], 'busy', AUTO_BUSY);
      hold(wanted.slice(index + 1), 'busy', AUTO_BUSY);
      return;
    }
  }

  private coldShard(
    seedId: string,
    plan: RebalancePlan,
  ): { shardId: string; until: number | null } | null {
    for (const shardId of [plan.sourceShardId, ...plan.moves.map((move) => move.targetShardId)]) {
      const read = this.deps.triggerOf(seedId, shardId);
      if (read === null || read.state === 'short_history' || read.autoWarmUntil !== null) {
        return { shardId, until: read?.autoWarmUntil ?? null };
      }
    }
    return null;
  }

  private planGone(
    seedId: string,
    action: PlacementAction,
    settings: PlacementSettings,
    nodes: ReadonlyArray<{ id: string; master: string }>,
    owners: readonly string[] | null,
  ): string | null {
    const source = action.sourceShardId;
    const moves = plannedMovesOf(action);
    if (excludes({ sourceShardId: source, moves }, settings, nodes)) {
      return PLACEMENT_PROPOSAL_UNMATCHED;
    }
    if (this.deps.triggerOf(seedId, source)?.state === 'under') return PLACEMENT_PROPOSAL_UNMATCHED;
    if (owners !== null && owners.length > 0 && !owners.includes(source)) {
      return PLACEMENT_PROPOSAL_UNMATCHED;
    }
    const reason = this.deps.noPlanOf?.(seedId, source) ?? null;
    return reason && isDefinitiveNoPlan(noRebalancePlan(reason))
      ? PLACEMENT_PROPOSAL_ENDED.no_plan
      : null;
  }

  private async churnOf(
    seedId: string,
    plan: RebalancePlan,
    settings: PlacementSettings,
  ): Promise<PlacementChurn | null> {
    return this.deps.churnOf ? this.deps.churnOf(seedId, plan.moves, settings) : null;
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

  private async autoStoppedSince(
    seedId: string,
    now: number,
  ): Promise<Map<string, PlacementAction>> {
    const stopped = new Map<string, PlacementAction>();
    let cursor: string | undefined;
    do {
      const page = await this.store.listPlacementActions(seedId, {
        states: AUTO_STOPPED_STATES,
        endedFrom: now - REJECTED_HOLD_MS,
        limit: REJECTED_READ,
        cursor,
      });
      for (const action of page.items) {
        if (action.modeAtCreation !== 'auto' || action.kind === 'rollback') continue;
        const last = stopped.get(action.sourceShardId);
        if (!last || (action.endedAt ?? 0) > (last.endedAt ?? 0)) {
          stopped.set(action.sourceShardId, action);
        }
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return stopped;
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
    settings: PlacementSettings,
    budget: { jobsUsed: number; bytesUsed: number },
  ): Promise<{ plan: RebalancePlan; bytesPerKey: number } | null> {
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
    made: PlacementCreatedAs,
  ): Promise<{ action: PlacementAction; steps: PlacementStep[] } | null> {
    const auto = made.mode === 'auto';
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
      state: auto ? 'approved' : 'proposed',
      modeAtCreation: made.mode,
      plan: kept,
      settingsSnapshot: policy.settings,
      policyVersion: policy.version,
      gateDecisions: [],
      approvedBy: auto ? SYSTEM_APPROVER : null,
      proposedBy: this.monitorId,
      loadBefore: made.mode === 'auto' ? made.loadBefore : null,
      loadProjected: source ? { projectedRatio: source.after.ratio } : null,
      loadMeasured: null,
      verdict: null,
      sourceShardId: kept.sourceShardId,
      rollbackOf: null,
      rolledBackBy: null,
      createdAt: now,
      approvedAt: auto ? now : null,
      startedAt: null,
      endedAt: null,
      verifiedAt: null,
      anomalyEventIds: [],
      message: null,
    };
    const created = await this.store.createPlacementActionIfNoneOpen(action, steps, {
      aloneOnConnection: auto,
    });
    if (!created) return null;
    if (!auto) this.deps.proposed?.(created, steps);
    return { action: created, steps };
  }

  private async expire(action: PlacementAction, message: string): Promise<boolean> {
    return Boolean(await this.deps.expire(action.id, message));
  }
}
