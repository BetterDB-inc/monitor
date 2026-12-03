import {
  PLACEMENT_OPEN_STATES,
  PLACEMENT_ROLLBACK_RETRYABLE,
  type OutcomeMetric,
  type OutcomeRecord,
  type OutcomeVerdict,
  type PlacementAction,
  type PlacementActionState,
  type PlacementVerdict,
  type PlacementVerdictKind,
} from '@betterdb/shared';
import { outcomeId } from '../outcome-source';

const VERDICT_KINDS: readonly PlacementVerdictKind[] = ['pass', 'ineffective', 'worse', 'inconclusive'];

const INCONCLUSIVE_REASONS: Record<NonNullable<PlacementVerdict['reason']>, string> = {
  no_samples: 'Not enough node CPU or PING reads to judge.',
  cluster_moved: 'The rest of the cluster moved while this was measured.',
  node_unlisted: 'A node of this move left the cluster listing.',
};

const ROLLBACK_STATES: readonly PlacementActionState[] = [
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'rollback_blocked',
];

type StoredVerdict = Pick<PlacementVerdict, 'verdict' | 'reason'> &
  Partial<
    Pick<
      PlacementVerdict,
      'nodeRatioBefore' | 'projectedNodeRatio' | 'measuredNodeRatio' | 'actualDrop'
    >
  >;

export type PlacementRollbackRead = Pick<PlacementAction, 'id' | 'state'>;

function storedVerdictOf(value: unknown): StoredVerdict | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const verdict = (value as { verdict?: unknown }).verdict;
  if (!VERDICT_KINDS.includes(verdict as PlacementVerdictKind)) return null;
  return value as StoredVerdict;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function metricOf(stored: StoredVerdict | null): OutcomeMetric | null {
  if (!stored || !finite(stored.nodeRatioBefore) || !finite(stored.projectedNodeRatio)) {
    return null;
  }
  // The verifier stores no measured ratio when it had no node CPU to measure (an unjudged
  // move, a node that left the listing, worse on PING alone). Rows from before that stored 0
  // for the ratio and the drop. Either way the before and projected ratios are still shown.
  const measured = finite(stored.measuredNodeRatio) ? stored.measuredNodeRatio : null;
  const placeholder =
    (stored.verdict === 'inconclusive' || stored.verdict === 'worse') &&
    measured === 0 &&
    (stored.actualDrop === 0 || stored.actualDrop === null);
  return {
    label: 'Hot shard node CPU, times the median',
    unit: 'x median',
    before: stored.nodeRatioBefore,
    projected: stored.projectedNodeRatio,
    measured: placeholder ? null : measured,
    lowerIsBetter: true,
  };
}

function reasonText(stored: StoredVerdict | null): string | null {
  const reason = stored?.reason;
  return typeof reason === 'string' && Object.prototype.hasOwnProperty.call(INCONCLUSIVE_REASONS, reason)
    ? INCONCLUSIVE_REASONS[reason]
    : null;
}

const plural =(count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function titleOf(action: PlacementAction, verdict: OutcomeVerdict): string {
  const shard = action.sourceShardId.slice(0, 8);
  if (verdict === 'failed' || verdict === 'pending') return `Slot move off shard ${shard}`;
  const short = `Moved slots off shard ${shard}`;
  const plan = action.plan;
  if (typeof plan !== 'object' || plan === null) return short;
  const moves = (plan as { moves?: unknown }).moves;
  if (!Array.isArray(moves) || moves.length === 0) return short;
  let slots = 0;
  const targets = new Set<string>();
  for (const move of moves as unknown[]) {
    if (typeof move !== 'object' || move === null) return short;
    const { targetShardId, slotCount } = move as { targetShardId?: unknown; slotCount?: unknown };
    if (typeof targetShardId !== 'string' || targetShardId === '') return short;
    if (!Number.isSafeInteger(slotCount) || (slotCount as number) < 0) return short;
    slots += slotCount as number;
    targets.add(targetShardId);
  }
  if (slots === 0) return short;
  return `Moved ${plural(slots, 'slot')} off shard ${shard} to ${plural(targets.size, 'shard')}`;
}

function judged(
  action: PlacementAction,
  stored: StoredVerdict | null,
): { verdict: OutcomeVerdict; detail: string } {
  const message = action.message || null;
  switch (action.state) {
    case 'succeeded':
      if (stored?.verdict === 'worse') {
        return {
          verdict: 'worse',
          detail: message ?? 'Made a target worse and was kept (automatic rollback is off).',
        };
      }
      // A move stored before moves were verified has no verdict; nothing was measured for it.
      if (!stored) {
        return { verdict: 'not_measured', detail: message ?? 'The move finished; it was not measured.' };
      }
      return { verdict: 'improved', detail: message ?? 'Node CPU dropped as projected.' };
    case 'ineffective':
      return {
        verdict: 'no_change',
        detail: message ?? "Dropped by less than the policy's tolerance of the projection.",
      };
    case 'inconclusive':
      return {
        verdict: 'inconclusive',
        detail: message ?? reasonText(stored) ?? 'The result could not be judged.',
      };
    case 'rolled_back':
      return { verdict: 'reverted', detail: message ?? 'Rolled back.' };
    case 'rollback_failed':
    case 'rollback_blocked':
      return {
        verdict: 'worse',
        detail: message ?? 'Judged worse; the rollback did not complete.',
      };
    case 'failed':
      return { verdict: 'failed', detail: message ?? 'The move failed.' };
    case 'aborted':
    case 'expired':
      return { verdict: 'failed', detail: message ?? 'The move was stopped before it finished.' };
    default:
      return { verdict: 'pending', detail: message ?? 'In progress.' };
  }
}

function withRollback(
  action: PlacementAction,
  rollback: PlacementRollbackRead | null,
  own: { verdict: OutcomeVerdict; detail: string },
): { verdict: OutcomeVerdict; detail: string } {
  if (!rollback || rollback.id !== action.rolledBackBy) return own;
  // The original's own state can lag its rollback (the write that ends it can be missed), so
  // a rollback that is done decides first.
  if (rollback.state === 'rolled_back') return { verdict: 'reverted', detail: 'Rolled back.' };
  const open = PLACEMENT_OPEN_STATES.includes(rollback.state);
  // A rollback retried by hand leaves the original rollback_failed or rollback_blocked until
  // the retry ends.
  if (ROLLBACK_STATES.includes(action.state)) {
    return open && PLACEMENT_ROLLBACK_RETRYABLE.includes(action.state)
      ? { verdict: 'pending', detail: 'Being rolled back.' }
      : own;
  }
  if (open) return { verdict: 'pending', detail: 'Being rolled back.' };
  // The move keeps its own state when a rollback by hand ends early, but some slots may be
  // back on the source, so its verdict no longer describes what is in place.
  if (PLACEMENT_ROLLBACK_RETRYABLE.includes(rollback.state)) {
    return {
      verdict: 'worse',
      detail: 'A rollback by hand did not complete; some slots may have moved back.',
    };
  }
  return own;
}

export function placementOutcomeOf(
  action: PlacementAction,
  rollback: PlacementRollbackRead | null = null,
): OutcomeRecord | null {
  if (action.kind === 'rollback' || action.startedAt === null) return null;
  if (action.state === 'rejected') return null;
  const stored = storedVerdictOf(action.verdict);
  const { verdict, detail } = withRollback(action, rollback, judged(action, stored));
  return {
    id: outcomeId('placement', action.id),
    source: 'placement',
    sourceId: action.id,
    connectionId: action.connectionId,
    kind: 'slot_move',
    title: titleOf(action, verdict),
    detail,
    trigger: action.modeAtCreation === 'auto' ? 'automatic' : 'approved',
    actor: action.approvedBy
      ? {
          userId: action.approvedBy.userId,
          email: action.approvedBy.email,
          via: action.approvedBy.via,
        }
      : null,
    startedAt: action.startedAt,
    endedAt: action.endedAt,
    verifiedAt: action.verifiedAt,
    verdict,
    metric: metricOf(stored),
    revertedBySourceId: verdict === 'reverted' ? action.rolledBackBy : null,
    link: '/cluster',
  };
}
