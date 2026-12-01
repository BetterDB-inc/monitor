import type { PlacementAction, PlacementActionState, PlacementStep } from '@betterdb/shared';
import type { RebalancePlan } from '../anomaly-detection/rebalance-planner';
import { slotsOf } from './placement-steps';

export const PLACEMENT_QUARANTINE_MS = 24 * 60 * 60_000;
export const PLACEMENT_ROLLBACK_WINDOW_MS = 24 * 60 * 60_000;
export const PLACEMENT_ROLLBACK_BLOCKED_MS = 30 * 60_000;

export type PlacementRollbackRefusal = 'state' | 'too_old' | 'ranges_moved';

const ROLLED_BACK_ONE_CLICK = new Set<PlacementActionState>(['succeeded', 'ineffective']);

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

export function rollbackStepsOf(
  rollbackId: string,
  action: PlacementAction,
  steps: readonly PlacementStep[],
): PlacementStep[] {
  const sourceAddr = sourceAddrOf(action);
  return steps
    .filter((step) => step.state === 'done')
    .map((step, index) => ({
      actionId: rollbackId,
      index,
      state: 'planned',
      sourceNodeId: step.targetNodeId,
      targetNodeId: step.sourceNodeId,
      targetShardId: action.sourceShardId,
      targetAddr: sourceAddr,
      ranges: step.ranges.map(([start, end]) => [start, end]),
      jobsBefore: null,
      job: null,
      cancelRequestedAt: null,
      cancelAcceptedAt: null,
      failedBeforeCancel: null,
      bytesEstimated: step.bytesEstimated,
      keysMoved: step.keysMoved,
      slotsMoved: step.slotsMoved,
      slotCpuBefore: step.slotCpuBefore,
      sendingAt: null,
      claimOrder: null,
      startedAt: null,
      endedAt: null,
    }));
}

export function rollbackRefusal(
  action: PlacementAction,
  steps: readonly PlacementStep[],
  ownerOf: (slot: number) => string | undefined,
  now: number,
): PlacementRollbackRefusal | null {
  const done = steps.filter((step) => step.state === 'done');
  if (
    action.kind === 'rollback' ||
    action.rolledBackBy !== null ||
    !ROLLED_BACK_ONE_CLICK.has(action.state) ||
    done.length === 0
  ) {
    return 'state';
  }
  if (action.endedAt === null || now - action.endedAt > PLACEMENT_ROLLBACK_WINDOW_MS) {
    return 'too_old';
  }
  const moved = done.some((step) =>
    slotsOf(step.ranges).some((slot) => ownerOf(slot) !== step.targetNodeId),
  );
  return moved ? 'ranges_moved' : null;
}

const verdictOf = (action: PlacementAction) =>
  (action.verdict as { verdict?: string } | null)?.verdict;

export function quarantinedShardIds(actions: readonly PlacementAction[], now: number): string[] {
  const since = now - PLACEMENT_QUARANTINE_MS;
  const shards = new Set<string>();
  for (const action of actions) {
    if (action.kind === 'rollback') {
      if (action.createdAt >= since) shards.add(action.sourceShardId);
      continue;
    }
    const flagged = QUARANTINING.has(action.state) || verdictOf(action) === 'worse';
    if (flagged && action.verifiedAt !== null && action.verifiedAt >= since) {
      shards.add(action.sourceShardId);
    }
  }
  return [...shards];
}
