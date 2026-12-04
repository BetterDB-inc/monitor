import type { Feature, OutcomeRecord, OutcomeSourceKind } from '@betterdb/shared';

export interface OutcomeSourceRead {
  records: OutcomeRecord[];
  truncated: boolean;
}

export interface OutcomeSource {
  readonly source: OutcomeSourceKind;
  readonly feature: Feature;
  read(connectionId: string, from: number, to: number, now: number): Promise<OutcomeSourceRead>;
  // The id the history of a connection is stored under, when several connections share one
  // (cluster members read their seed's slot moves). Defaults to the connection itself.
  storedUnder?(connectionId: string): string;
}

export const OUTCOME_SOURCES = 'OUTCOME_SOURCES';

export function outcomeId(source: OutcomeSourceKind, sourceId: string): string {
  return `${source}:${sourceId}`;
}
