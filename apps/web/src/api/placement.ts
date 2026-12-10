import { fetchApi } from './client';
import type {
  PlacementAction,
  PlacementActionListParams,
  PlacementActionView,
  PlacementActionViewPage,
  PlacementMode,
  PlacementPolicySaved,
  PlacementSettings,
  PlacementStatus,
  PlacementStep,
} from '@betterdb/shared';
import type { RebalanceMove, RebalancePlan, RebalanceRun } from '../types/anomaly';
import type { DiscoveredNode } from '../types/cluster';

export type PlacementConfirmedMove = Pick<RebalanceMove, 'targetShardId' | 'ranges'>;

function actionQuery(params: PlacementActionListParams): string {
  const query = new URLSearchParams();
  if (params.states?.length) query.set('state', params.states.join(','));
  if (params.from !== undefined) query.set('from', String(params.from));
  if (params.to !== undefined) query.set('to', String(params.to));
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  const text = query.toString();
  return text ? `?${text}` : '';
}

const actionPath = (actionId: string) =>
  `/anomaly/placement/actions/${encodeURIComponent(actionId)}`;

export const placementApi = {
  get: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<PlacementStatus>('/anomaly/placement', {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  setMode: (connectionId: string, mode: PlacementMode, confirmName?: string) =>
    fetchApi<PlacementStatus>('/anomaly/placement/mode', {
      method: 'PUT',
      headers: { 'x-connection-id': connectionId },
      body: JSON.stringify(confirmName === undefined ? { mode } : { mode, confirmName }),
    }),
  setPolicy: (connectionId: string, policy: PlacementSettings, version: number) =>
    fetchApi<PlacementPolicySaved>('/anomaly/placement/policy', {
      method: 'PUT',
      headers: { 'x-connection-id': connectionId },
      body: JSON.stringify({ policy, version }),
    }),
  listActions: (
    connectionId: string,
    params: PlacementActionListParams = {},
    signal?: AbortSignal,
  ) =>
    fetchApi<PlacementActionViewPage>(`/anomaly/placement/actions${actionQuery(params)}`, {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  getAction: (connectionId: string, actionId: string, signal?: AbortSignal) =>
    fetchApi<{ action: PlacementActionView; steps: PlacementStep[] }>(actionPath(actionId), {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  approveAction: (connectionId: string, actionId: string, moves: PlacementConfirmedMove[]) =>
    fetchApi<RebalanceRun>(`${actionPath(actionId)}/approve`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
      body: JSON.stringify({ moves }),
    }),
  rejectAction: (connectionId: string, actionId: string) =>
    fetchApi<PlacementAction>(`${actionPath(actionId)}/reject`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
  cancelAction: (connectionId: string, actionId: string) =>
    fetchApi<RebalanceRun>(`${actionPath(actionId)}/cancel`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
  previewRollback: (connectionId: string, actionId: string, signal?: AbortSignal) =>
    fetchApi<{ plan: RebalancePlan }>(`${actionPath(actionId)}/rollback`, {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  rollbackAction: (connectionId: string, actionId: string) =>
    fetchApi<RebalanceRun>(`${actionPath(actionId)}/rollback`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
  pause: (connectionId: string) =>
    fetchApi<PlacementStatus>('/anomaly/placement/pause', {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
  resume: (connectionId: string) =>
    fetchApi<PlacementStatus>('/anomaly/placement/resume', {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
  clusterNodes: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<DiscoveredNode[]>('/metrics/cluster/nodes/discover', {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
};
