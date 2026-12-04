import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { OutcomeListParams, OutcomePage, OutcomeSummary } from '@betterdb/shared';
import { getOutcomeSummary, listOutcomes, type OutcomeSummaryParams } from '../api/outcomes';
import { useAuth } from '../contexts/AuthContext';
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

// Only the length of the period is sent. The server sets both ends by its own clock, so a
// browser clock that is off neither hides the newest changes nor shifts the period. Later
// pages reuse the window the server returned.
function windowOf(rangeMs: number): { rangeMs: number } {
  return { rangeMs };
}

// Records carry the approver's email for admins only, so a cached page belongs to the viewer
// it was read for: a member who signs in after an admin must not be shown the admin's page.
export function useOutcomeViewer(): string {
  const { user } = useAuth();
  return user ? `${user.userId}:${user.role}` : 'anonymous';
}

export const outcomesQueryKey = (
  connectionId: string | null,
  viewer: string,
  params: OutcomeQuery,
) => ['outcomes', connectionId, viewer, params] as const;

export const outcomeSummaryQueryKey = (
  connectionId: string | null,
  viewer: string,
  params: OutcomeSummaryQuery,
) => ['outcomes-summary', connectionId, viewer, params] as const;

export function useOutcomes({ rangeMs, ...params }: OutcomeQuery) {
  const { currentConnection } = useConnection();
  const connectionId = currentConnection?.id ?? null;
  const viewer = useOutcomeViewer();
  return useInfiniteQuery<OutcomePage>({
    queryKey: outcomesQueryKey(connectionId, viewer, { rangeMs, ...params }),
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
  const viewer = useOutcomeViewer();
  return useQuery<OutcomeSummary>({
    queryKey: outcomeSummaryQueryKey(connectionId, viewer, { rangeMs, ...params }),
    queryFn: ({ signal }) =>
      getOutcomeSummary(connectionId as string, { ...windowOf(rangeMs), ...params }, signal),
    enabled: !!connectionId,
    staleTime: STALE_MS,
  });
}
