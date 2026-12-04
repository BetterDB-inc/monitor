import type { OutcomeActionKind, OutcomeVerdict } from '@betterdb/shared';
import { summarise } from '../outcome-summary';

const window = { from: 1, to: 2, scope: 'connection' as const, connections: 1 };

const record = (kind: OutcomeActionKind, verdict: OutcomeVerdict) => ({ kind, verdict });

describe('summarise', () => {
  it('counts every verdict and kind', () => {
    const summary = summarise(
      [
        record('bulk_delete', 'not_measured'),
        record('slot_move', 'improved'),
        record('slot_move', 'improved'),
        record('slot_move', 'worse'),
        record('cache_threshold_adjust', 'no_change'),
        record('slot_move', 'reverted'),
        record('cache_threshold_adjust', 'pending'),
        record('slot_move', 'failed'),
        record('slot_move', 'inconclusive'),
      ],
      window,
      [],
    );
    expect(summary).toEqual({
      ...window,
      total: 9,
      byVerdict: {
        improved: 2,
        no_change: 1,
        worse: 1,
        reverted: 1,
        inconclusive: 1,
        failed: 1,
        pending: 1,
        not_measured: 1,
      },
      byKind: [
        { kind: 'slot_move', total: 6, improved: 2, noChange: 0, worse: 1, reverted: 1 },
        {
          kind: 'cache_threshold_adjust',
          total: 2,
          improved: 0,
          noChange: 1,
          worse: 0,
          reverted: 0,
        },
        { kind: 'bulk_delete', total: 1, improved: 0, noChange: 0, worse: 0, reverted: 0 },
      ],
      judged: 5,
      improvedShare: 2 / 5,
      sources: [],
    });
  });

  it('has every verdict at zero and no share when nothing was judged', () => {
    const summary = summarise(
      [record('bulk_delete', 'not_measured'), record('slot_move', 'pending')],
      window,
      [],
    );
    expect(summary.byVerdict).toEqual({
      improved: 0,
      no_change: 0,
      worse: 0,
      reverted: 0,
      inconclusive: 0,
      failed: 0,
      pending: 1,
      not_measured: 1,
    });
    expect(summary.judged).toBe(0);
    expect(summary.improvedShare).toBeNull();
  });

  it('is empty without records', () => {
    expect(summarise([], window, [])).toMatchObject({
      total: 0,
      byKind: [],
      judged: 0,
      improvedShare: null,
    });
  });
});
