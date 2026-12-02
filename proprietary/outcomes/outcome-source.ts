import type { Feature, OutcomeRecord, OutcomeSourceKind } from '@betterdb/shared';

export interface OutcomeSourceRead {
  records: OutcomeRecord[];
  truncated: boolean;
}

export interface OutcomeSource {
  readonly source: OutcomeSourceKind;
  readonly feature: Feature;
  read(connectionId: string, from: number, to: number, now: number): Promise<OutcomeSourceRead>;
}

export const OUTCOME_SOURCES = 'OUTCOME_SOURCES';

export function outcomeId(source: OutcomeSourceKind, sourceId: string): string {
  return `${source}:${sourceId}`;
}
