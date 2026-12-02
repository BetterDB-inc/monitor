import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { OutcomeListParams, OutcomePage, OutcomeSummary } from '@betterdb/shared';
import { getOutcomeSummary, listOutcomes, type OutcomeSummaryParams } from '../api/outcomes';
import { useConnection } from './useConnection';

const STALE_MS = 30_000;

export interface OutcomeQuery extends Omit<OutcomeListParams, 'cursor' | 'from' | 'to'> {
  rangeMs: number;
}

export interface OutcomeSummaryQuery extends Omit<OutcomeSummaryParams, 'from' | 'to'> {
  rangeMs: number;
}

interface NextOutcomePage {
  cursor: string;
  from: number;
  to: number;
}

function windowOf(rangeMs: number): { from: number; to: number } {
  const to = Date.now();
  return { from: Math.max(0, to - rangeMs), to };
}

export const outcomesQueryKey = (connectionId: string | null, params: OutcomeQuery) =>
  ['outcomes', connectionId, params] as const;

export const outcomeSummaryQueryKey = (connectionId: string | null, params: OutcomeSummaryQuery) =>
  ['outcomes-summary', connectionId, params] as const;

export function useOutcomes({ rangeMs, ...params }: OutcomeQuery) {
  const { currentConnection } = useConnection();
  const connectionId = currentConnection?.id ?? null;
  return useInfiniteQuery<OutcomePage>({
    queryKey: outcomesQueryKey(connectionId, { rangeMs, ...params }),
    queryFn: ({ pageParam, signal }) => {
      const next = pageParam as NextOutcomePage | null;
      return listOutcomes(
        connectionId as string,
        next
          ? { from: next.from, to: next.to, ...params, cursor: next.cursor }
          : { ...windowOf(rangeMs), ...params },
        signal,
      );
    },
    initialPageParam: null,
    getNextPageParam: (last): NextOutcomePage | null =>
      last.nextCursor ? { cursor: last.nextCursor, from: last.from, to: last.to } : null,
    enabled: !!connectionId,
    staleTime: STALE_MS,
  });
}

export function useOutcomeSummary({ rangeMs, ...params }: OutcomeSummaryQuery) {
  const { currentConnection } = useConnection();
  const connectionId = currentConnection?.id ?? null;
  return useQuery<OutcomeSummary>({
    queryKey: outcomeSummaryQueryKey(connectionId, { rangeMs, ...params }),
    queryFn: ({ signal }) =>
      getOutcomeSummary(connectionId as string, { ...windowOf(rangeMs), ...params }, signal),
    enabled: !!connectionId,
    staleTime: STALE_MS,
  });
}
