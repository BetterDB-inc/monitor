import {
  OUTCOME_ACTION_KINDS,
  OUTCOME_VERDICTS,
  type OutcomeKindSummary,
  type OutcomeRecord,
  type OutcomeSourceStatus,
  type OutcomeSummary,
  type OutcomeSummaryScope,
  type OutcomeVerdict,
} from '@betterdb/shared';

export function summarise(
  records: readonly Pick<OutcomeRecord, 'kind' | 'verdict'>[],
  window: { from: number; to: number; scope: OutcomeSummaryScope; connections: number },
  sources: OutcomeSourceStatus[],
): OutcomeSummary {
  const byVerdict = Object.fromEntries(OUTCOME_VERDICTS.map((verdict) => [verdict, 0])) as Record<
    OutcomeVerdict,
    number
  >;
  const kinds = new Map<string, OutcomeKindSummary>();
  for (const record of records) {
    byVerdict[record.verdict] += 1;
    const kind = kinds.get(record.kind) ?? {
      kind: record.kind,
      total: 0,
      improved: 0,
      noChange: 0,
      worse: 0,
      reverted: 0,
    };
    kind.total += 1;
    if (record.verdict === 'improved') kind.improved += 1;
    if (record.verdict === 'no_change') kind.noChange += 1;
    if (record.verdict === 'worse') kind.worse += 1;
    if (record.verdict === 'reverted') kind.reverted += 1;
    kinds.set(record.kind, kind);
  }
  const judged = byVerdict.improved + byVerdict.no_change + byVerdict.worse + byVerdict.reverted;
  return {
    ...window,
    total: records.length,
    byVerdict,
    byKind: OUTCOME_ACTION_KINDS.flatMap((kind) => {
      const summary = kinds.get(kind);
      return summary ? [summary] : [];
    }),
    judged,
    improvedShare: judged === 0 ? null : byVerdict.improved / judged,
    sources,
  };
}
