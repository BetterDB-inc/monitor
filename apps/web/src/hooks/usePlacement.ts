import { useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Feature,
  PLACEMENT_OPEN_STATES,
  type PlacementAction,
  type PlacementActionView,
  type PlacementActionViewPage,
  type PlacementMode,
  type PlacementPolicySaved,
  type PlacementSettings,
  type PlacementStatus,
} from '@betterdb/shared';
import { ApiError } from '../api/client';
import { metricsApi } from '../api/metrics';
import { placementApi, type PlacementConfirmedMove } from '../api/placement';
import type { RebalancePlan, RebalanceRun } from '../types/anomaly';
import type { DiscoveredNode } from '../types/cluster';
import { useLicense } from './useLicense';
import { usePolling } from './usePolling';

const POLL_INTERVAL_MS = 15_000;
const NODES_POLL_INTERVAL_MS = 30_000;

export const placementQueryKey = (connectionId: string | undefined) => ['placement', connectionId];

export const placementActionsQueryKey = (connectionId: string | undefined) => [
  'placement-actions',
  connectionId,
];

export const placementNodesQueryKey = (connectionId: string | undefined) => [
  'placement-nodes',
  connectionId,
];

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
  } = useMutation<PlacementStatus, Error, PlacementMode>({
    mutationFn: (mode) => placementApi.setMode(connectionId as string, mode),
    onSuccess: async (status) => {
      await queryClient.cancelQueries({ queryKey: placementQueryKey(connectionId) });
      queryClient.setQueryData(placementQueryKey(connectionId), status);
      await queryClient.invalidateQueries({ queryKey: ['open-hot-shards', connectionId] });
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
    setMode: (mode: PlacementMode) => {
      if (connectionId) mutate(mode);
    },
    saving: isPending,
    modeError,
    savePolicy: (settings: PlacementSettings, version: number) =>
      savePolicyAt({ settings, version }),
  };
}

export async function listOpenActions(
  connectionId: string,
  signal?: AbortSignal,
): Promise<PlacementActionViewPage> {
  const items: PlacementActionView[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    if (cursor) seen.add(cursor);
    const read: PlacementActionViewPage = await placementApi.listActions(
      connectionId,
      { states: [...PLACEMENT_OPEN_STATES], ...(cursor ? { cursor } : {}) },
      signal,
    );
    items.push(...read.items);
    cursor = read.nextCursor;
  } while (cursor && !seen.has(cursor));
  return { items, nextCursor: cursor };
}

export function usePlacementActions(connectionId: string | undefined, enabled = true) {
  const queryClient = useQueryClient();
  const active = enabled && !!connectionId;
  const { data, error } = usePolling<PlacementActionViewPage>({
    fetcher: (signal) => listOpenActions(connectionId as string, signal),
    interval: POLL_INTERVAL_MS,
    enabled: active,
    queryKey: placementActionsQueryKey(connectionId),
  });
  const { data: nodes } = usePolling<DiscoveredNode[]>({
    fetcher: (signal) => metricsApi.discoverClusterNodes(signal),
    interval: NODES_POLL_INTERVAL_MS,
    enabled: active,
    queryKey: placementNodesQueryKey(connectionId),
  });

  const settled = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: placementActionsQueryKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: placementQueryKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: ['slot-rebalance-runs', connectionId] }),
    ]);
  };
  const refreshOn =
    (statuses: readonly number[]) =>
    async (err: Error): Promise<void> => {
      if (err instanceof ApiError && statuses.includes(err.status)) {
        await queryClient.invalidateQueries({ queryKey: placementActionsQueryKey(connectionId) });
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

  return {
    actions: active ? (data?.items ?? null) : null,
    error,
    nodes: active ? (nodes ?? null) : null,
    approve,
    reject,
    cancel,
  };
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
