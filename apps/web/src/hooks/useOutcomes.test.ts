import { describe, expect, it } from 'vitest';
import { outcomeSummaryQueryKey, outcomesQueryKey } from './useOutcomes';

describe('outcome query keys', () => {
  const params = { rangeMs: 1_000 };

  it('keeps one cached page per viewer, so a member never reads the page cached for an admin', () => {
    expect(outcomesQueryKey('c1', 'u1:admin', params)).not.toEqual(
      outcomesQueryKey('c1', 'u2:member', params),
    );
    expect(outcomesQueryKey('c1', 'u1:admin', params)).not.toEqual(
      outcomesQueryKey('c1', 'u1:member', params),
    );
  });

  it('keys the summary by viewer as well', () => {
    expect(outcomeSummaryQueryKey('c1', 'u1:admin', params)).not.toEqual(
      outcomeSummaryQueryKey('c1', 'anonymous', params),
    );
  });
});
