import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Feature,
  PLACEMENT_OPEN_STATES,
  type PlacementAction,
  type PlacementActionListParams,
  type PlacementActionView,
  type PlacementActionViewPage,
  type PlacementActionState,
  type PlacementActionPage,
  type PlacementMode,
  type PlacementPolicySaved,
  type PlacementSettings,
  type PlacementStatus,
} from '@betterdb/shared';
import { ApiError, PaymentRequiredError } from '../api/client';
import { placementApi, type PlacementConfirmedMove } from '../api/placement';
import { useUpgradePrompt } from './useUpgradePrompt';
import type { RebalancePlan, RebalanceRun } from '../types/anomaly';
import type { DiscoveredNode } from '../types/cluster';
import { useLicense } from './useLicense';
import { usePolling } from './usePolling';

const POLL_INTERVAL_MS = 15_000;

export const placementQueryKey = (connectionId: string | undefined) => ['placement', connectionId];

export const placementActionsQueryKey = (connectionId: string | undefined) => [
  'placement-actions',
  connectionId,
];

export const placementFinishedQueryKey = (connectionId: string | undefined) => [
  'placement-finished-actions',
  connectionId,
];

export const PLACEMENT_FINISHED_STATES: readonly PlacementActionState[] = [
  'succeeded',
  'ineffective',
  'inconclusive',
  'rolled_back',
  'rollback_blocked',
  'rollback_failed',
];

const FINISHED_SPAN_MS = 48 * 60 * 60_000;

export const placementNodesQueryKey = (connectionId: string | undefined) => [
  'placement-nodes',
  connectionId,
];

export const placementRollbackPreviewQueryKey = (connectionId: string, actionId: string) => [
  'placement-rollback-preview',
  connectionId,
  actionId,
];

export function usePlacementRollbackPreview(
  connectionId: string,
  actionId: string,
): { plan: RebalancePlan | null; error: Error | null } {
  const { data, error } = useQuery({
    queryKey: placementRollbackPreviewQueryKey(connectionId, actionId),
    queryFn: ({ signal }) => placementApi.previewRollback(connectionId, actionId, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  return { plan: data?.plan ?? null, error };
}

export function placementPlanOf(action: PlacementAction): RebalancePlan | null {
  const plan = action.plan as Partial<RebalancePlan> | null;
  return plan && Array.isArray(plan.moves) ? (plan as RebalancePlan) : null;
}

export function confirmedMovesOf(action: PlacementAction): PlacementConfirmedMove[] {
  return (placementPlanOf(action)?.moves ?? []).map(({ targetShardId, ranges }) => ({
    targetShardId,
    ranges,
  }));
}

export function usePlacement(connectionId: string | undefined, enabled = true) {
  const { hasFeature } = useLicense();
  const licensed = hasFeature(Feature.ANOMALY_DETECTION);
  const queryClient = useQueryClient();
  const { showUpgradePrompt } = useUpgradePrompt();
  const { data, error } = usePolling<PlacementStatus>({
    fetcher: (signal) => placementApi.get(connectionId as string, signal),
    interval: POLL_INTERVAL_MS,
    enabled: enabled && licensed && !!connectionId,
    queryKey: placementQueryKey(connectionId),
  });
  const {
    mutate,
    reset,
    isPending,
    error: modeError,
  } = useMutation<PlacementStatus, Error, { mode: PlacementMode; confirmName?: string }>({
    mutationFn: ({ mode, confirmName }) =>
      confirmName === undefined
        ? placementApi.setMode(connectionId as string, mode)
        : placementApi.setMode(connectionId as string, mode, confirmName),
    onSuccess: async (status) => {
      await queryClient.cancelQueries({ queryKey: placementQueryKey(connectionId) });
      queryClient.setQueryData(placementQueryKey(connectionId), status);
      await queryClient.invalidateQueries({ queryKey: ['open-hot-shards', connectionId] });
    },
    onError: (err) => {
      if (err instanceof PaymentRequiredError) showUpgradePrompt(err);
    },
  });

  const { mutateAsync: savePolicyAt, reset: resetPolicy } = useMutation<
    PlacementPolicySaved,
    Error,
    { settings: PlacementSettings; version: number }
  >({
    mutationFn: ({ settings, version }) =>
      placementApi.setPolicy(connectionId as string, settings, version),
    onSuccess: async (status) => {
      await queryClient.cancelQueries({ queryKey: placementQueryKey(connectionId) });
      queryClient.setQueryData<PlacementStatus>(placementQueryKey(connectionId), status);
      await queryClient.invalidateQueries({ queryKey: ['open-hot-shards', connectionId] });
    },
    onError: async (err) => {
      if (err instanceof ApiError && err.status === 409) {
        await queryClient.invalidateQueries({ queryKey: placementQueryKey(connectionId) });
      }
    },
  });

  useEffect(() => reset, [connectionId, reset]);
  useEffect(() => resetPolicy, [connectionId, resetPolicy]);

  return {
    licensed,
    status: enabled && licensed && connectionId ? (data ?? undefined) : undefined,
    error,
    setMode: (mode: PlacementMode, confirmName?: string) => {
      if (connectionId) mutate({ mode, confirmName });
    },
    saving: isPending,
    modeError,
    savePolicy: (settings: PlacementSettings, version: number) =>
      savePolicyAt({ settings, version }),
  };
}

async function listEveryAction(
  connectionId: string,
  params: PlacementActionListParams,
  signal?: AbortSignal,
): Promise<PlacementActionViewPage> {
  const items: PlacementActionView[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    if (cursor) seen.add(cursor);
    const read: PlacementActionViewPage = await placementApi.listActions(
      connectionId,
      { ...params, ...(cursor ? { cursor } : {}) },
      signal,
    );
    items.push(...read.items);
    cursor = read.nextCursor;
  } while (cursor && !seen.has(cursor));
  return { items, nextCursor: cursor };
}

export const listOpenActions = (connectionId: string, signal?: AbortSignal) =>
  listEveryAction(connectionId, { states: [...PLACEMENT_OPEN_STATES] }, signal);

export const listFinishedActions = (connectionId: string, from: number, signal?: AbortSignal) =>
  listEveryAction(connectionId, { states: [...PLACEMENT_FINISHED_STATES], from }, signal);

export function usePlacementActions(connectionId: string | undefined, enabled = true) {
  const queryClient = useQueryClient();
  const active = enabled && !!connectionId;
  const { data, error } = usePolling<PlacementActionViewPage>({
    fetcher: (signal) => listOpenActions(connectionId as string, signal),
    interval: POLL_INTERVAL_MS,
    enabled: active,
    queryKey: placementActionsQueryKey(connectionId),
  });
  const { data: finished } = usePolling<PlacementActionPage>({
    fetcher: (signal) =>
      listFinishedActions(connectionId as string, Date.now() - FINISHED_SPAN_MS, signal),
    interval: POLL_INTERVAL_MS,
    enabled: active,
    queryKey: placementFinishedQueryKey(connectionId),
  });

  const settled = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: placementActionsQueryKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: placementFinishedQueryKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: placementQueryKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: ['slot-rebalance-runs', connectionId] }),
    ]);
  };
  const refreshOn =
    (statuses: readonly number[]) =>
    async (err: Error): Promise<void> => {
      if (err instanceof ApiError && statuses.includes(err.status)) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: placementActionsQueryKey(connectionId) }),
          queryClient.invalidateQueries({ queryKey: placementFinishedQueryKey(connectionId) }),
        ]);
      }
    };
  const outdated = refreshOn([409, 404]);

  const { mutateAsync: approve } = useMutation<RebalanceRun, Error, PlacementAction>({
    mutationFn: (action) =>
      placementApi.approveAction(connectionId as string, action.id, confirmedMovesOf(action)),
    onSuccess: settled,
    onError: refreshOn([409, 404, 403]),
  });
  const { mutateAsync: reject } = useMutation<PlacementAction, Error, PlacementAction>({
    mutationFn: (action) => placementApi.rejectAction(connectionId as string, action.id),
    onSuccess: settled,
    onError: outdated,
  });
  const { mutateAsync: cancel } = useMutation<RebalanceRun, Error, PlacementAction>({
    mutationFn: (action) => placementApi.cancelAction(connectionId as string, action.id),
    onSuccess: settled,
    onError: outdated,
  });

  const { mutateAsync: rollBack } = useMutation<RebalanceRun, Error, PlacementAction>({
    mutationFn: (action) => placementApi.rollbackAction(connectionId as string, action.id),
    onSuccess: settled,
    onError: outdated,
  });

  return {
    actions: active ? (data?.items ?? null) : null,
    finished: active ? (finished?.items ?? null) : null,
    error,
    approve,
    reject,
    cancel,
    rollBack,
  };
}

export function usePlacementNodes(connectionId: string): {
  nodes: DiscoveredNode[] | null;
  loading: boolean;
} {
  const { data, isPending } = useQuery({
    queryKey: placementNodesQueryKey(connectionId),
    queryFn: ({ signal }) => placementApi.clusterNodes(connectionId, signal),
  });
  return { nodes: data ?? null, loading: isPending };
}

export function usePlacementPause(connectionId: string | undefined) {
  const queryClient = useQueryClient();
  const { mutateAsync, isPending, error, reset } = useMutation<PlacementStatus, Error, boolean>({
    mutationFn: (paused) =>
      paused
        ? placementApi.pause(connectionId as string)
        : placementApi.resume(connectionId as string),
    onSuccess: async (status) => {
      await queryClient.cancelQueries({ queryKey: placementQueryKey(connectionId) });
      queryClient.setQueryData(placementQueryKey(connectionId), status);
    },
  });

  useEffect(() => reset, [connectionId, reset]);

  return {
    pause: () => mutateAsync(true),
    resume: () => mutateAsync(false),
    pending: isPending,
    error,
  };
}
