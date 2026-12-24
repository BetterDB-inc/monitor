import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Feature,
  type Action,
  type ActionIgnoreView,
  type ActionKind,
  type ActionKindStatus,
  type ActionMode,
  type ActionView,
  type InboxPage,
  type OperatorDriftView,
} from '@betterdb/shared';
import { actionsApi, type ApproveOptions } from '../api/actions';
import { useLicense } from './useLicense';

export const ACTIONS_FAST_POLL_MS = 10_000;
export const ACTIONS_SLOW_POLL_MS = 60_000;
const OPEN_LIMIT = 200;
const HISTORY_LIMIT = 50;

export const actionsInboxKey = (connectionId: string | undefined) => [
  'actions-inbox',
  connectionId,
];
export const actionKindsKey = (connectionId: string | undefined) => ['action-kinds', connectionId];
export const actionIgnoresKey = (connectionId: string | undefined) => [
  'action-ignores',
  connectionId,
];
export const operatorDriftKey = (connectionId: string | undefined) => [
  'operator-drift',
  connectionId,
];
export const actionKey = (connectionId: string | undefined, id: string | null) => [
  'action',
  connectionId,
  id,
];

export function inboxPollInterval(pages: readonly InboxPage[] | undefined): number {
  const moving = pages?.some((page) =>
    page.items.some((item) => item.state === 'approved' || item.state === 'running'),
  );
  return moving ? ACTIONS_FAST_POLL_MS : ACTIONS_SLOW_POLL_MS;
}

function useLicensed(): boolean {
  const { hasFeature } = useLicense();
  return hasFeature(Feature.ANOMALY_DETECTION);
}

export function useActionInbox(connectionId: string | undefined, enabled = true) {
  const active = useLicensed() && enabled && !!connectionId;
  return useInfiniteQuery<InboxPage, Error>({
    queryKey: [...actionsInboxKey(connectionId), 'open'],
    queryFn: ({ signal, pageParam }) =>
      actionsApi.inbox(
        connectionId as string,
        { open: true, limit: OPEN_LIMIT, ...(pageParam ? { cursor: pageParam as string } : {}) },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: active,
    refetchInterval: (query) => inboxPollInterval(query.state.data?.pages),
  });
}

export function useActionHistory(
  connectionId: string | undefined,
  kinds: string[],
  enabled = true,
) {
  const active = useLicensed() && enabled && !!connectionId;
  return useInfiniteQuery<InboxPage, Error>({
    queryKey: [...actionsInboxKey(connectionId), 'closed', kinds.join(',')],
    queryFn: ({ signal, pageParam }) =>
      actionsApi.inbox(
        connectionId as string,
        {
          open: false,
          kinds,
          limit: HISTORY_LIMIT,
          ...(pageParam ? { cursor: pageParam as string } : {}),
        },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: active,
    refetchInterval: ACTIONS_SLOW_POLL_MS,
  });
}

export function useActionsOpenCount(connectionId: string | undefined): number {
  const active = useLicensed() && !!connectionId;
  const { data } = useQuery<InboxPage, Error>({
    queryKey: [...actionsInboxKey(connectionId), 'count'],
    queryFn: ({ signal }) =>
      actionsApi.inbox(connectionId as string, { open: true, limit: 1 }, signal),
    enabled: active,
    refetchInterval: ACTIONS_SLOW_POLL_MS,
    retry: false,
  });
  return active ? (data?.openCount ?? 0) : 0;
}

export function useActionKinds(connectionId: string | undefined, enabled = true) {
  const active = useLicensed() && enabled && !!connectionId;
  return useQuery<ActionKindStatus[], Error>({
    queryKey: actionKindsKey(connectionId),
    queryFn: ({ signal }) => actionsApi.kinds(connectionId as string, signal),
    enabled: active,
    refetchInterval: ACTIONS_SLOW_POLL_MS,
  });
}

export function useActionIgnores(connectionId: string | undefined, enabled = true) {
  const active = useLicensed() && enabled && !!connectionId;
  return useQuery<ActionIgnoreView[], Error>({
    queryKey: actionIgnoresKey(connectionId),
    queryFn: ({ signal }) => actionsApi.ignores(connectionId as string, signal),
    enabled: active,
  });
}

// The operator's drift: read with GET every 30 seconds on every licensed connection. One no
// operator runs answers not_managed, and the panel shows nothing for it.
export function useOperatorDrift(connectionId: string | undefined, enabled = true) {
  const active = useLicensed() && enabled && !!connectionId;
  return useQuery<OperatorDriftView, Error>({
    queryKey: operatorDriftKey(connectionId),
    queryFn: ({ signal }) => actionsApi.operatorDrift(connectionId as string, signal),
    enabled: active,
    refetchInterval: 30_000,
  });
}

export function useActionView(
  connectionId: string | undefined,
  id: string | null,
  options: { enabled?: boolean; poll?: 'fast' | 'slow' } = {},
) {
  const active = (options.enabled ?? true) && !!connectionId && !!id;
  return useQuery<ActionView, Error>({
    queryKey: actionKey(connectionId, id),
    queryFn: ({ signal }) => actionsApi.get(connectionId as string, id as string, signal),
    enabled: active,
    retry: false,
    refetchInterval:
      options.poll === 'fast'
        ? ACTIONS_FAST_POLL_MS
        : options.poll === 'slow'
          ? ACTIONS_SLOW_POLL_MS
          : false,
  });
}

export function useActionMutations(connectionId: string | undefined) {
  const queryClient = useQueryClient();
  const settledFor = async (target: string | undefined) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: actionsInboxKey(target) }),
      queryClient.invalidateQueries({ queryKey: actionKindsKey(target) }),
      queryClient.invalidateQueries({ queryKey: ['action', target] }),
      queryClient.invalidateQueries({ queryKey: actionIgnoresKey(target) }),
    ]);
  };
  const settled = () => settledFor(connectionId);
  const approve = useMutation<Action, Error, { id: string } & ApproveOptions>({
    mutationFn: ({ id, ...options }) => actionsApi.approve(connectionId as string, id, options),
    onSettled: settled,
  });
  const reject = useMutation<Action, Error, { id: string; reason?: string; ignore?: boolean }>({
    mutationFn: ({ id, reason, ignore }) =>
      actionsApi.reject(connectionId as string, id, reason, ignore),
    onSettled: settled,
  });
  const ignore = useMutation<ActionIgnoreView, Error, { id: string }>({
    mutationFn: ({ id }) => actionsApi.ignore(connectionId as string, id),
    onSettled: settled,
  });
  const removeIgnore = useMutation<
    { removed: true },
    Error,
    { connectionId: string; kind: string; key: string }
  >({
    mutationFn: ({ connectionId: target, kind, key }) => actionsApi.removeIgnore(target, kind, key),
    onSettled: (_data, _error, variables) => settledFor(variables.connectionId),
  });
  const revert = useMutation<{ original: Action; revert: Action }, Error, { id: string }>({
    mutationFn: ({ id }) => actionsApi.revert(connectionId as string, id),
    onSettled: settled,
  });
  // The connection travels with the request: a change queued while offline must still reach
  // the connection it was made for if another one is selected before it is sent.
  const setMode = useMutation<
    ActionKindStatus,
    Error,
    {
      connectionId: string;
      kind: ActionKind;
      mode: ActionMode;
      confirm?: { name: string; address: string };
    }
  >({
    mutationFn: ({ connectionId: target, kind, mode, confirm }) =>
      actionsApi.setMode(target, kind, mode, confirm),
    onSettled: (_data, _error, variables) => settledFor(variables.connectionId),
  });
  return { approve, reject, revert, setMode, ignore, removeIgnore };
}
