import type { ProposalStatus, StoredCacheProposal } from '@betterdb/shared';
import {
  CACHE_EVALUATION_WAIT_MS,
  cacheProposalOutcomeOf,
} from '../sources/cache-proposal-outcome.mapper';

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const APPLIED = NOW - 2 * CACHE_EVALUATION_WAIT_MS;

const snapshot = (overrides: Record<string, number> = {}) => ({
  hit_rate: 0.5,
  uncertain_hit_rate: 0.2,
  distant_hit_rate: 0.1,
  near_miss_rate: 0.3,
  ...overrides,
});

const evaluation = (overrides: Record<string, unknown> = {}) => ({
  verdict: 'improved',
  evaluated_at: APPLIED + 20 * 60_000,
  window_ms: 15 * 60_000,
  signal: 'uncertain_hits',
  before: snapshot(),
  after: snapshot({ uncertain_hit_rate: 0.1 }),
  detail: 'uncertain_hits: 20.0% → 10.0% (50.0% improvement)',
  ...overrides,
});

function threshold(overrides: Partial<StoredCacheProposal> = {}): StoredCacheProposal {
  return {
    id: 'p1',
    connection_id: 'c1',
    cache_name: 'faq',
    reasoning: null,
    status: 'applied',
    proposed_by: 'mcp:agent',
    proposed_at: APPLIED - 120_000,
    reviewed_by: null,
    reviewed_at: APPLIED - 1_000,
    applied_at: APPLIED,
    applied_result: { success: true, details: { outcome_evaluation: evaluation() } },
    expires_at: APPLIED + 24 * 60 * 60_000,
    cache_type: 'semantic_cache',
    proposal_type: 'threshold_adjust',
    proposal_payload: { category: null, current_threshold: 0.1, new_threshold: 0.08 },
    ...overrides,
  } as StoredCacheProposal;
}

function ttl(overrides: Partial<StoredCacheProposal> = {}): StoredCacheProposal {
  return {
    ...threshold(),
    cache_type: 'agent_cache',
    proposal_type: 'tool_ttl_adjust',
    proposal_payload: { tool_name: 'search', current_ttl_seconds: 60, new_ttl_seconds: 120 },
    applied_result: { success: true },
    ...overrides,
  } as StoredCacheProposal;
}

function invalidate(overrides: Partial<StoredCacheProposal> = {}): StoredCacheProposal {
  return {
    ...threshold(),
    proposal_type: 'invalidate',
    proposal_payload: {
      filter_kind: 'valkey_search',
      filter_expression: '@model:{gpt}',
      estimated_affected: 10,
    },
    applied_result: { success: true },
    ...overrides,
  } as StoredCacheProposal;
}

describe('cacheProposalOutcomeOf', () => {
  it('maps every field of an evaluated threshold change', () => {
    expect(cacheProposalOutcomeOf(threshold(), NOW)).toEqual({
      id: 'cache_proposal:p1',
      source: 'cache_proposal',
      sourceId: 'p1',
      connectionId: 'c1',
      kind: 'cache_threshold_adjust',
      title: 'Adjusted the similarity threshold of cache faq',
      detail: 'uncertain_hits: 20.0% → 10.0% (50.0% improvement)',
      trigger: 'approved',
      actor: null,
      startedAt: APPLIED,
      endedAt: APPLIED,
      verifiedAt: APPLIED + 20 * 60_000,
      verdict: 'improved',
      metric: {
        label: 'Uncertain hit rate',
        unit: 'rate',
        before: 0.2,
        projected: null,
        measured: 0.1,
        lowerIsBetter: true,
      },
      revertedBySourceId: null,
      link: '/cache-proposals',
    });
  });

  it.each<ProposalStatus>(['pending', 'approved', 'rejected', 'expired'])(
    'skips a %s proposal',
    (status) => {
      expect(cacheProposalOutcomeOf(threshold({ status }), NOW)).toBeNull();
    },
  );

  describe('failed', () => {
    it('uses the apply error', () => {
      expect(
        cacheProposalOutcomeOf(
          ttl({
            status: 'failed',
            applied_at: null,
            applied_result: { success: false, error: 'Cache is gone' },
          }),
          NOW,
        ),
      ).toMatchObject({ verdict: 'failed', detail: 'Cache is gone', startedAt: APPLIED - 1_000 });
    });

    it('fails an applied proposal whose result was not a success', () => {
      expect(
        cacheProposalOutcomeOf(threshold({ applied_result: { success: false } }), NOW),
      ).toMatchObject({ verdict: 'failed', detail: 'The change could not be applied.' });
    });

    it('falls back to the proposal time when it was never reviewed', () => {
      expect(
        cacheProposalOutcomeOf(
          threshold({ status: 'failed', applied_at: null, reviewed_at: null, applied_result: null }),
          NOW,
        ),
      ).toMatchObject({
        verdict: 'failed',
        detail: 'The change could not be applied.',
        startedAt: APPLIED - 120_000,
        endedAt: APPLIED - 120_000,
      });
    });
  });

  it.each([
    ['improved', 'improved'],
    ['degraded', 'worse'],
    ['neutral', 'no_change'],
  ])('maps the evaluation %s to %s', (evaluated, outcome) => {
    const proposal = threshold({
      applied_result: {
        success: true,
        details: { outcome_evaluation: evaluation({ verdict: evaluated }) },
      },
    });
    expect(cacheProposalOutcomeOf(proposal, NOW)?.verdict).toBe(outcome);
  });

  it.each([
    ['uncertain_hits', 'Uncertain hit rate', 0.2, true],
    ['distant_hits', 'Distant hit rate', 0.1, true],
    ['near_misses', 'Near miss rate', 0.3, true],
    ['low_hit_rate', 'Hit rate', 0.5, false],
  ])('reports the rate the %s signal compares', (signal, label, before, lowerIsBetter) => {
    const proposal = threshold({
      applied_result: { success: true, details: { outcome_evaluation: evaluation({ signal }) } },
    });
    expect(cacheProposalOutcomeOf(proposal, NOW)?.metric).toMatchObject({
      label,
      before,
      lowerIsBetter,
      unit: 'rate',
      projected: null,
    });
  });

  it('is inconclusive without a metric for a signal the evaluator could not compare', () => {
    const proposal = threshold({
      applied_result: {
        success: true,
        details: {
          outcome_evaluation: evaluation({
            verdict: 'neutral',
            signal: 'mystery',
            detail: 'Unknown signal "mystery" — cannot evaluate',
          }),
        },
      },
    });
    expect(cacheProposalOutcomeOf(proposal, NOW)).toMatchObject({
      verdict: 'inconclusive',
      metric: null,
      detail: 'Unknown signal "mystery" — cannot evaluate',
    });
  });

  it('gives null rates for a snapshot it cannot read', () => {
    const proposal = threshold({
      applied_result: {
        success: true,
        details: { outcome_evaluation: evaluation({ before: 'broken', after: { uncertain_hit_rate: 'x' } }) },
      },
    });
    expect(cacheProposalOutcomeOf(proposal, NOW)?.metric).toMatchObject({
      before: null,
      measured: null,
    });
  });

  describe('a threshold change without an evaluation', () => {
    const unevaluated = (appliedAt: number) =>
      threshold({ applied_at: appliedAt, applied_result: { success: true } });

    it('is pending just under 60 minutes after it was applied', () => {
      expect(
        cacheProposalOutcomeOf(unevaluated(NOW - CACHE_EVALUATION_WAIT_MS + 1), NOW),
      ).toMatchObject({ verdict: 'pending', detail: 'Waiting for the outcome evaluation.' });
    });

    it('is inconclusive at 60 minutes', () => {
      expect(
        cacheProposalOutcomeOf(unevaluated(NOW - CACHE_EVALUATION_WAIT_MS), NOW),
      ).toMatchObject({ verdict: 'inconclusive', detail: 'No outcome evaluation was recorded.' });
    });

    it('ignores an evaluation it cannot read', () => {
      const proposal = threshold({
        applied_result: { success: true, details: { outcome_evaluation: { verdict: 'great' } } },
      });
      expect(cacheProposalOutcomeOf(proposal, NOW)?.verdict).toBe('inconclusive');
    });
  });

  it('does not measure a tool TTL change', () => {
    expect(cacheProposalOutcomeOf(ttl(), NOW)).toMatchObject({
      kind: 'cache_tool_ttl_adjust',
      title: 'Adjusted a tool TTL of cache faq',
      verdict: 'not_measured',
      detail: null,
      metric: null,
    });
  });

  it('does not measure an invalidation', () => {
    expect(cacheProposalOutcomeOf(invalidate(), NOW)).toMatchObject({
      kind: 'cache_invalidate',
      title: 'Invalidated entries of cache faq',
      verdict: 'not_measured',
    });
  });

  it('names the reviewer as the actor', () => {
    expect(cacheProposalOutcomeOf(ttl({ reviewed_by: 'agent-42' }), NOW)?.actor).toEqual({
      userId: 'agent-42',
      email: null,
      via: 'unknown',
    });
  });

  it('treats a reviewer that is an email address as the email', () => {
    expect(cacheProposalOutcomeOf(ttl({ reviewed_by: 'ops@example.com' }), NOW)?.actor).toEqual({
      userId: 'ops@example.com',
      email: 'ops@example.com',
      via: 'unknown',
    });
  });
});
