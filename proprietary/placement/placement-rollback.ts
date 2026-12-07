import {
  placementRollbackRefusal,
  placementVerdictOf,
  type PlacementAction,
  type PlacementActionState,
  type PlacementRollbackRefusal,
  type PlacementStep,
} from '@betterdb/shared';
import type { RebalancePlan } from '../anomaly-detection/rebalance-planner';
import { slotsOf } from './placement-steps';

export const PLACEMENT_QUARANTINE_MS = 24 * 60 * 60_000;
export { PLACEMENT_ROLLBACK_WINDOW_MS, type PlacementRollbackRefusal } from '@betterdb/shared';
export const PLACEMENT_ROLLBACK_BLOCKED_MS = 30 * 60_000;

const QUARANTINING = new Set<PlacementActionState>([
  'ineffective',
  'rolling_back',
  'rolled_back',
  'rollback_blocked',
  'rollback_failed',
]);

const sourceAddrOf = (action: PlacementAction) =>
  (action.plan as RebalancePlan | null)?.projection?.find(
    (shard) => shard.shardId === action.sourceShardId,
  )?.nodeAddr ?? action.sourceShardId;

/** The address of the node a step exports from: in a rollback that is not the action's source. */
export function stepSourceAddrOf(action: PlacementAction, step: PlacementStep): string {
  const plan = action.plan as RebalancePlan | null;
  return (
    plan?.projection?.find((shard) => shard.shardId === step.sourceNodeId)?.nodeAddr ??
    plan?.moves?.find((move) => move.targetShardId === step.sourceNodeId)?.targetAddr ??
    step.sourceNodeId
  );
}

function stillMoved(
  step: PlacementStep,
  ownerOf: (slot: number) => string | undefined,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const slot of slotsOf(step.ranges)) {
    if (ownerOf(slot) !== step.targetNodeId) continue;
    const last = ranges.at(-1);
    if (last && last[1] === slot - 1) last[1] = slot;
    else ranges.push([slot, slot]);
  }
  return ranges;
}

export function rollbackStepsOf(
  rollbackId: string,
  action: PlacementAction,
  steps: readonly PlacementStep[],
  ownerOf: (slot: number) => string | undefined,
): PlacementStep[] {
  const sourceAddr = sourceAddrOf(action);
  return steps
    .filter((step) => step.state === 'done')
    .map((step) => ({ step, ranges: stillMoved(step, ownerOf) }))
    .filter(({ ranges }) => ranges.length > 0)
    .map(({ step, ranges }, index) => {
      const slots = slotsOf(ranges).length;
      const share = slots / slotsOf(step.ranges).length;
      return {
        actionId: rollbackId,
        index,
        state: 'planned',
        sourceNodeId: step.targetNodeId,
        targetNodeId: step.sourceNodeId,
        targetShardId: action.sourceShardId,
        targetAddr: sourceAddr,
        ranges,
        jobsBefore: null,
        job: null,
        cancelRequestedAt: null,
        cancelAcceptedAt: null,
        cancelMaybeSentAt: null,
        failedBeforeCancel: null,
        bytesEstimated: Math.round(step.bytesEstimated * share),
        keysMoved: Math.round(step.keysMoved * share),
        slotsMoved: slots,
        slotCpuBefore: Math.round(step.slotCpuBefore * share),
        sendingAt: null,
        claimOrder: null,
        startedAt: null,
        endedAt: null,
      };
    });
}

export function rollbackPlanOf(action: PlacementAction, steps: readonly PlacementStep[]): unknown {
  const plan = action.plan as RebalancePlan | null;
  if (!plan) return plan;
  return {
    ...plan,
    moves: steps.map((step) => {
      const move = plan.moves.find((each) => each.targetShardId === step.sourceNodeId);
      return {
        targetShardId: step.sourceNodeId,
        targetAddr: move?.targetAddr ?? step.sourceNodeId,
        ranges: step.ranges,
        slotCount: step.slotsMoved,
        keyCount: step.keysMoved,
        cpuUsecPerSecond: step.slotCpuBefore,
        shareOfShard:
          move && move.slotCount > 0 ? move.shareOfShard * (step.slotsMoved / move.slotCount) : 0,
      };
    }),
  };
}

export function movedOf(
  action: PlacementAction,
  steps: readonly PlacementStep[],
): PlacementAction {
  const plan = action.plan as RebalancePlan | null;
  if (!plan) return action;
  const done = new Set(steps.filter((step) => step.state === 'done').map((step) => step.index));
  return {
    ...action,
    plan: { ...plan, moves: plan.moves.filter((_, index) => done.has(index)) },
  };
}

export type MovedSlotsLayout = 'on_targets' | 'moved' | 'back';

export function movedSlotsLayout(
  steps: readonly PlacementStep[],
  ownerOf: (slot: number) => string | undefined,
): MovedSlotsLayout {
  const owners = steps
    .filter((step) => step.state === 'done')
    .flatMap((step) => slotsOf(step.ranges).map((slot) => ({ step, owner: ownerOf(slot) })));
  if (
    owners.some(({ step, owner }) => owner !== step.targetNodeId && owner !== step.sourceNodeId)
  ) {
    return 'moved';
  }
  return owners.some(({ step, owner }) => owner === step.targetNodeId) ? 'on_targets' : 'back';
}

export function rollbackRefusal(
  action: PlacementAction,
  steps: readonly PlacementStep[],
  ownerOf: (slot: number) => string | undefined,
  now: number,
  previous: PlacementActionState | null = null,
): PlacementRollbackRefusal | null {
  const refused = placementRollbackRefusal(action, previous, now);
  if (refused) return refused;
  const done = steps.filter((step) => step.state === 'done');
  if (done.length === 0) return 'state';
  const layout = movedSlotsLayout(done, ownerOf);
  if (layout === 'moved') return 'ranges_moved';
  return layout === 'on_targets' ? null : 'state';
}

export function quarantinedShardIds(actions: readonly PlacementAction[], now: number): string[] {
  const since = now - PLACEMENT_QUARANTINE_MS;
  const shards = new Set<string>();
  for (const action of actions) {
    if (action.kind === 'rollback') {
      if (action.createdAt >= since) shards.add(action.sourceShardId);
      continue;
    }
    const flagged =
      QUARANTINING.has(action.state) || placementVerdictOf(action)?.verdict === 'worse';
    if (flagged && action.verifiedAt !== null && action.verifiedAt >= since) {
      shards.add(action.sourceShardId);
    }
  }
  return [...shards];
}
