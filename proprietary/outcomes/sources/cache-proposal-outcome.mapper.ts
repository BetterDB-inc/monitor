import {
  SEMANTIC_CACHE,
  type OutcomeActionKind,
  type OutcomeMetric,
  type OutcomeRecord,
  type OutcomeVerdict,
  type ProposalType,
  type StoredCacheProposal,
} from '@betterdb/shared';
import type { OutcomeEvaluation } from '../../cache-proposals/cache-outcome-evaluator';
import type { TuningMetricsSnapshot } from '../../cache-proposals/cache-readonly.types';
import { outcomeId } from '../outcome-source';

export const CACHE_EVALUATION_WAIT_MS = 60 * 60_000;

const KINDS: Record<ProposalType, OutcomeActionKind> = {
  threshold_adjust: 'cache_threshold_adjust',
  tool_ttl_adjust: 'cache_tool_ttl_adjust',
  invalidate: 'cache_invalidate',
};

const EVALUATION_VERDICTS: Record<OutcomeEvaluation['verdict'], OutcomeVerdict> = {
  improved: 'improved',
  degraded: 'worse',
  neutral: 'no_change',
};

const SIGNAL_RATES: Record<
  string,
  { rate: keyof TuningMetricsSnapshot; label: string; lowerIsBetter: boolean }
> = {
  uncertain_hits: { rate: 'uncertain_hit_rate', label: 'Uncertain hit rate', lowerIsBetter: true },
  distant_hits: { rate: 'distant_hit_rate', label: 'Distant hit rate', lowerIsBetter: true },
  near_misses: { rate: 'near_miss_rate', label: 'Near miss rate', lowerIsBetter: true },
  low_hit_rate: { rate: 'hit_rate', label: 'Hit rate', lowerIsBetter: false },
};

type Evaluation = Pick<OutcomeEvaluation, 'verdict'> & Partial<OutcomeEvaluation>;

function titleOf(proposal: StoredCacheProposal): string {
  if (proposal.proposal_type === 'threshold_adjust') {
    return `Adjusted the similarity threshold of cache ${proposal.cache_name}`;
  }
  if (proposal.proposal_type === 'tool_ttl_adjust') {
    return `Adjusted a tool TTL of cache ${proposal.cache_name}`;
  }
  return `Invalidated entries of cache ${proposal.cache_name}`;
}

function evaluationOf(proposal: StoredCacheProposal): Evaluation | null {
  const evaluation = proposal.applied_result?.details?.outcome_evaluation;
  if (typeof evaluation !== 'object' || evaluation === null) return null;
  const verdict = (evaluation as { verdict?: unknown }).verdict;
  return typeof verdict === 'string' && Object.prototype.hasOwnProperty.call(EVALUATION_VERDICTS, verdict)
    ? (evaluation as Evaluation)
    : null;
}

function signalOf(evaluation: Evaluation) {
  const signal = evaluation.signal;
  return typeof signal === 'string' && Object.prototype.hasOwnProperty.call(SIGNAL_RATES, signal)
    ? SIGNAL_RATES[signal]
    : null;
}

function rateOf(snapshot: unknown, rate: keyof TuningMetricsSnapshot): number | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null;
  const value = (snapshot as Record<string, unknown>)[rate];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function metricOf(evaluation: Evaluation): OutcomeMetric | null {
  const signal = signalOf(evaluation);
  if (!signal) return null;
  return {
    label: signal.label,
    unit: 'rate',
    before: rateOf(evaluation.before, signal.rate),
    projected: null,
    measured: rateOf(evaluation.after, signal.rate),
    lowerIsBetter: signal.lowerIsBetter,
  };
}

function actorOf(proposal: StoredCacheProposal): OutcomeRecord['actor'] {
  const reviewer = proposal.reviewed_by;
  if (!reviewer) return null;
  return { userId: reviewer, email: reviewer.includes('@') ? reviewer : null, via: 'unknown' };
}

function judged(
  proposal: StoredCacheProposal,
  startedAt: number,
  now: number,
): Pick<OutcomeRecord, 'verdict' | 'detail' | 'metric' | 'verifiedAt'> {
  const unmeasured = { metric: null, verifiedAt: null };
  if (proposal.status === 'failed' || proposal.applied_result?.success === false) {
    return {
      verdict: 'failed',
      detail: proposal.applied_result?.error || 'The change could not be applied.',
      ...unmeasured,
    };
  }
  if (proposal.proposal_type !== 'threshold_adjust' || proposal.cache_type !== SEMANTIC_CACHE) {
    return { verdict: 'not_measured', detail: null, ...unmeasured };
  }
  const evaluation = evaluationOf(proposal);
  if (!evaluation) {
    return now - startedAt < CACHE_EVALUATION_WAIT_MS
      ? { verdict: 'pending', detail: 'Waiting for the outcome evaluation.', ...unmeasured }
      : { verdict: 'inconclusive', detail: 'No outcome evaluation was recorded.', ...unmeasured };
  }
  const metric = metricOf(evaluation);
  const detail = typeof evaluation.detail === 'string' ? evaluation.detail : null;
  const evaluatedAt = evaluation.evaluated_at;
  return {
    verdict: metric ? EVALUATION_VERDICTS[evaluation.verdict] : 'inconclusive',
    detail,
    metric,
    verifiedAt: typeof evaluatedAt === 'number' && Number.isFinite(evaluatedAt) ? evaluatedAt : null,
  };
}

export function cacheProposalOutcomeOf(
  proposal: StoredCacheProposal,
  now: number,
): OutcomeRecord | null {
  if (proposal.status !== 'applied' && proposal.status !== 'failed') return null;
  const startedAt = proposal.applied_at ?? proposal.reviewed_at ?? proposal.proposed_at;
  return {
    id: outcomeId('cache_proposal', proposal.id),
    source: 'cache_proposal',
    sourceId: proposal.id,
    connectionId: proposal.connection_id,
    kind: KINDS[proposal.proposal_type],
    title: titleOf(proposal),
    trigger: 'approved',
    actor: actorOf(proposal),
    startedAt,
    endedAt: startedAt,
    revertedBySourceId: null,
    link: '/cache-proposals',
    ...judged(proposal, startedAt, now),
  };
}
