import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { OutcomeListParams, OutcomePage, OutcomeSummary } from '@betterdb/shared';
import { getOutcomeSummary, listOutcomes, type OutcomeSummaryParams } from '../api/outcomes';
import { useConnection } from './useConnection';

const STALE_MS = 30_000;

export const outcomesQueryKey = (
  connectionId: string | null,
  params: Omit<OutcomeListParams, 'cursor'>,
) => ['outcomes', connectionId, params] as const;

export const outcomeSummaryQueryKey = (connectionId: string | null, params: OutcomeSummaryParams) =>
  ['outcomes-summary', connectionId, params] as const;

export function useOutcomes(params: Omit<OutcomeListParams, 'cursor'>) {
  const { currentConnection } = useConnection();
  const connectionId = currentConnection?.id ?? null;
  return useInfiniteQuery<OutcomePage>({
    queryKey: outcomesQueryKey(connectionId, params),
    queryFn: ({ pageParam, signal }) =>
      listOutcomes(
        connectionId as string,
        { ...params, cursor: (pageParam as string | null) ?? undefined },
        signal,
      ),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!connectionId,
    staleTime: STALE_MS,
  });
}

export function useOutcomeSummary(params: OutcomeSummaryParams) {
  const { currentConnection } = useConnection();
  const connectionId = currentConnection?.id ?? null;
  return useQuery<OutcomeSummary>({
    queryKey: outcomeSummaryQueryKey(connectionId, params),
    queryFn: ({ signal }) => getOutcomeSummary(connectionId as string, params, signal),
    enabled: !!connectionId,
    staleTime: STALE_MS,
  });
}
