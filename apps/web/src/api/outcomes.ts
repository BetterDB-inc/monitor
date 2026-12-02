import { fetchApi } from './client';
import type {
  OutcomeListParams,
  OutcomePage,
  OutcomeSummary,
  OutcomeSummaryScope,
} from '@betterdb/shared';

export interface OutcomeSummaryParams {
  from?: number;
  to?: number;
  scope?: OutcomeSummaryScope;
}

function queryOf(entries: Array<[string, string | number | undefined]>): string {
  const query = new URLSearchParams();
  for (const [name, value] of entries) {
    if (value !== undefined && value !== '') query.set(name, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : '';
}

export function listOutcomes(
  connectionId: string,
  params: OutcomeListParams = {},
  signal?: AbortSignal,
): Promise<OutcomePage> {
  const query = queryOf([
    ['from', params.from],
    ['to', params.to],
    ['kind', params.kinds?.join(',')],
    ['verdict', params.verdicts?.join(',')],
    ['cursor', params.cursor],
    ['limit', params.limit],
  ]);
  return fetchApi<OutcomePage>(`/outcomes${query}`, {
    signal,
    headers: { 'x-connection-id': connectionId },
  });
}

export function getOutcomeSummary(
  connectionId: string,
  params: OutcomeSummaryParams = {},
  signal?: AbortSignal,
): Promise<OutcomeSummary> {
  const query = queryOf([
    ['from', params.from],
    ['to', params.to],
    ['scope', params.scope],
  ]);
  return fetchApi<OutcomeSummary>(`/outcomes/summary${query}`, {
    signal,
    headers: { 'x-connection-id': connectionId },
  });
}
