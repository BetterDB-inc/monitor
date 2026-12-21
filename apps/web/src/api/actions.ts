import { fetchApi } from './client';
import type {
  Action,
  ActionIgnoreView,
  ActionKind,
  ActionKindStatus,
  ActionMode,
  ActionView,
  InboxPage,
  OperatorDriftView,
} from '@betterdb/shared';

export interface ApproveOptions {
  persist?: boolean;
  value?: string;
  patchAnyway?: boolean;
}

export interface InboxParams {
  open: boolean;
  kinds?: string[];
  cursor?: string;
  limit?: number;
}

function inboxQuery(params: InboxParams): string {
  const query = new URLSearchParams();
  query.set('open', String(params.open));
  if (params.kinds?.length) query.set('kind', params.kinds.join(','));
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  return `?${query.toString()}`;
}

const actionPath = (id: string) => `/actions/${encodeURIComponent(id)}`;

export const actionsApi = {
  kinds: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<ActionKindStatus[]>('/actions/kinds', {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  // Auto is confirmed with the connection's name and the address the admin was shown.
  setMode: (
    connectionId: string,
    kind: ActionKind,
    mode: ActionMode,
    confirm?: { name: string; address: string },
  ) =>
    fetchApi<ActionKindStatus>(`/actions/kinds/${encodeURIComponent(kind)}/mode`, {
      method: 'PUT',
      headers: { 'x-connection-id': connectionId },
      body: JSON.stringify(
        confirm === undefined
          ? { mode }
          : { mode, confirmName: confirm.name, confirmAddress: confirm.address },
      ),
    }),
  inbox: (connectionId: string, params: InboxParams, signal?: AbortSignal) =>
    fetchApi<InboxPage>(`/actions/inbox${inboxQuery(params)}`, {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  get: (connectionId: string, id: string, signal?: AbortSignal) =>
    fetchApi<ActionView>(actionPath(id), {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  approve: (connectionId: string, id: string, options: ApproveOptions = {}) =>
    fetchApi<Action>(`${actionPath(id)}/approve`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
      body: JSON.stringify(options),
    }),
  reject: (connectionId: string, id: string, reason?: string, ignore?: boolean) =>
    fetchApi<Action>(`${actionPath(id)}/reject`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
      body: JSON.stringify({ ...(reason ? { reason } : {}), ...(ignore ? { ignore: true } : {}) }),
    }),
  operatorDrift: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<OperatorDriftView>('/actions/operator-drift', {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  ignores: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<ActionIgnoreView[]>('/actions/ignores', {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),
  ignore: (connectionId: string, id: string) =>
    fetchApi<ActionIgnoreView>(`${actionPath(id)}/ignore`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
  removeIgnore: (connectionId: string, kind: string, key: string) =>
    fetchApi<{ removed: true }>(
      `/actions/ignores/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
      { method: 'DELETE', headers: { 'x-connection-id': connectionId } },
    ),
  revert: (connectionId: string, id: string) =>
    fetchApi<{ original: Action; revert: Action }>(`${actionPath(id)}/revert`, {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),
};
