import { stripApiPrefix } from '../auth/guards/public-paths';

export interface ActivityTarget {
  type: string;
  id: string;
}

export const ACTION_MAP: Readonly<Record<string, string>> = {
  'POST /connections': 'connection.create',
  'DELETE /connections/:id': 'connection.delete',
  'POST /connections/:id/default': 'connection.set_default',
  'POST /connections/:id/reconnect': 'connection.reconnect',
  'POST /connections/:id/nodes/:nodeId/connect': 'connection.connect_node',
  'POST /bulk-delete/execute': 'bulk_delete.run',
  'POST /anomaly/hot-shards/:shardId/rebalance': 'slot_rebalance.run',
  'POST /anomaly/slot-rebalance/cancel': 'slot_rebalance.cancel',
  'PUT /anomaly/placement/mode': 'placement.mode',
  'PUT /anomaly/placement/policy': 'placement.policy',
  'POST /anomaly/placement/actions/:id/approve': 'placement.action.approve',
  'POST /anomaly/placement/actions/:id/reject': 'placement.action.reject',
  'POST /anomaly/placement/actions/:id/cancel': 'placement.action.cancel',
  'POST /anomaly/placement/actions/:id/rollback': 'placement.action.rollback',
  'POST /anomaly/placement/pause': 'placement.paused',
  'POST /anomaly/placement/resume': 'placement.resumed',
  'POST /mcp/instance/:id/placement/actions/:actionId/approve': 'placement.action.approve',
  'POST /mcp/instance/:id/placement/actions/:actionId/reject': 'placement.action.reject',
  'POST /mcp/instance/:id/placement/actions/:actionId/cancel': 'placement.action.cancel',
  'POST /mcp/instance/:id/placement/actions/:actionId/rollback': 'placement.action.rollback',
  'PUT /actions/kinds/:kind/mode': 'action.mode',
  'POST /actions/:id/approve': 'action.approve',
  'POST /actions/:id/reject': 'action.reject',
  'POST /actions/:id/revert': 'action.revert',
  'POST /actions/:id/ignore': 'action.ignore.add',
  'DELETE /actions/ignores/:kind/:key': 'action.ignore.remove',
  'POST /workspace/invite': 'member.invite',
  'DELETE /workspace/invitations/:id': 'invitation.revoke',
  'DELETE /workspace/members/:userId': 'member.remove',
  'PATCH /workspace/members/:userId/role': 'member.role',
  'POST /workspace/ownership/transfer': 'ownership.transfer',
  'POST /maintenance-windows': 'maintenance_window.create',
  'PATCH /maintenance-windows/:id': 'maintenance_window.update',
  'POST /maintenance-windows/:id/end': 'maintenance_window.end',
  'DELETE /maintenance-windows/:id': 'maintenance_window.delete',
};

const RECORDED = new WeakSet<object>();

export function markActivityRecorded(request: object): void {
  RECORDED.add(request);
}

export function activityRecorded(request: object): boolean {
  return RECORDED.has(request);
}

type TargetSource = 'response' | 'param' | 'body';

interface TargetRule {
  type: string;
  source: TargetSource;
  key: string | readonly string[];
}

const TARGET_RULES: Readonly<Record<string, TargetRule>> = {
  'connection.create': { type: 'connection', source: 'response', key: 'id' },
  'connection.delete': { type: 'connection', source: 'param', key: 'id' },
  'connection.set_default': { type: 'connection', source: 'param', key: 'id' },
  'connection.reconnect': { type: 'connection', source: 'param', key: 'id' },
  'connection.connect_node': { type: 'connection', source: 'response', key: 'id' },
  'bulk_delete.run': { type: 'bulk_delete', source: 'response', key: 'jobId' },
  'slot_rebalance.run': { type: 'shard', source: 'param', key: 'shardId' },
  'slot_rebalance.cancel': { type: 'shard', source: 'body', key: 'sourceShardId' },
  'placement.mode': { type: 'connection', source: 'response', key: 'connectionId' },
  'placement.policy': { type: 'connection', source: 'response', key: 'connectionId' },
  'placement.action.approve': {
    type: 'placement_action',
    source: 'param',
    key: ['actionId', 'id'],
  },
  'placement.action.reject': { type: 'placement_action', source: 'param', key: ['actionId', 'id'] },
  'placement.action.cancel': { type: 'placement_action', source: 'param', key: ['actionId', 'id'] },
  'placement.action.rollback': {
    type: 'placement_action',
    source: 'param',
    key: ['actionId', 'id'],
  },
  'placement.paused': { type: 'connection', source: 'response', key: 'connectionId' },
  'placement.resumed': { type: 'connection', source: 'response', key: 'connectionId' },
  'action.mode': { type: 'action_kind', source: 'param', key: 'kind' },
  'action.approve': { type: 'action', source: 'param', key: 'id' },
  'action.reject': { type: 'action', source: 'param', key: 'id' },
  'action.revert': { type: 'action', source: 'param', key: 'id' },
  'action.ignore.add': { type: 'action', source: 'param', key: 'id' },
  'action.ignore.remove': { type: 'action_ignore', source: 'param', key: 'key' },
  'member.invite': { type: 'invitation', source: 'response', key: 'id' },
  'invitation.revoke': { type: 'invitation', source: 'param', key: 'id' },
  'member.remove': { type: 'member', source: 'param', key: 'userId' },
  'member.role': { type: 'member', source: 'param', key: 'userId' },
  'ownership.transfer': { type: 'member', source: 'body', key: 'userId' },
  'maintenance_window.create': { type: 'maintenance_window', source: 'response', key: 'id' },
  'maintenance_window.update': { type: 'maintenance_window', source: 'param', key: 'id' },
  'maintenance_window.end': { type: 'maintenance_window', source: 'param', key: 'id' },
  'maintenance_window.delete': { type: 'maintenance_window', source: 'param', key: 'id' },
};

export function actionFor(method: string, pattern: string): string {
  const key = `${method.toUpperCase()} ${stripApiPrefix(pattern)}`;
  const mapped = ACTION_MAP[key];
  if (mapped !== undefined) {
    return mapped;
  }
  return key;
}

function readString(source: unknown, key: string | readonly string[]): string | null {
  if (typeof source !== 'object' || source === null) {
    return null;
  }
  for (const each of typeof key === 'string' ? [key] : key) {
    const value = (source as Record<string, unknown>)[each];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return null;
}

export function targetFor(
  action: string,
  params: Record<string, string>,
  body: unknown,
  response: unknown,
): ActivityTarget | null {
  const rule = TARGET_RULES[action];
  if (rule === undefined) {
    return null;
  }
  let id: string | null = null;
  if (rule.source === 'response') {
    id = readString(response, rule.key);
  }
  if (rule.source === 'param') {
    id = readString(params, rule.key);
  }
  if (rule.source === 'body') {
    id = readString(body, rule.key);
  }
  if (id === null) {
    return null;
  }
  return { type: rule.type, id };
}
