import type {
  PlacementAction,
  PlacementActionState,
  PlacementVerdict,
} from '../types/placement.types';

export const PLACEMENT_ROLLBACK_WINDOW_MS = 24 * 60 * 60_000;

export const PLACEMENT_ROLLBACK_RETRYABLE: readonly PlacementActionState[] = [
  'rollback_failed',
  'rollback_blocked',
];

export const PLACEMENT_ROLLBACK_FROM: readonly PlacementActionState[] = [
  'succeeded',
  'ineffective',
  ...PLACEMENT_ROLLBACK_RETRYABLE,
];

export type PlacementRollbackRefusal = 'state' | 'too_old' | 'ranges_moved';

export function placementVerdictOf(
  action: Pick<PlacementAction, 'verdict'>,
): PlacementVerdict | null {
  const verdict = action.verdict as Partial<PlacementVerdict> | null;
  return verdict && typeof verdict.verdict === 'string' ? (verdict as PlacementVerdict) : null;
}

export function placementRollbackRefusal(
  action: Pick<PlacementAction, 'kind' | 'state' | 'rolledBackBy' | 'endedAt'>,
  previous: PlacementActionState | null,
  now: number,
): Exclude<PlacementRollbackRefusal, 'ranges_moved'> | null {
  if (action.kind === 'rollback' || !PLACEMENT_ROLLBACK_FROM.includes(action.state)) {
    return 'state';
  }
  if (
    action.rolledBackBy !== null &&
    !PLACEMENT_ROLLBACK_RETRYABLE.includes(previous ?? action.state)
  ) {
    return 'state';
  }
  if (action.endedAt === null || now - action.endedAt > PLACEMENT_ROLLBACK_WINDOW_MS) {
    return 'too_old';
  }
  return null;
}
