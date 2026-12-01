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
  'POST /workspace/invite': 'member.invite',
  'DELETE /workspace/invitations/:id': 'invitation.revoke',
  'DELETE /workspace/members/:userId': 'member.remove',
  'PATCH /workspace/members/:userId/role': 'member.role',
  'POST /workspace/ownership/transfer': 'ownership.transfer',
};

const SELF_RECORDED: ReadonlySet<string> = new Set([
  'POST /anomaly/placement/actions/:id/approve',
  'POST /anomaly/placement/actions/:id/reject',
  'POST /anomaly/placement/actions/:id/cancel',
  'POST /anomaly/placement/pause',
  'POST /anomaly/placement/resume',
  'POST /mcp/instance/:id/placement/actions/:actionId/approve',
  'POST /mcp/instance/:id/placement/actions/:actionId/reject',
  'POST /mcp/instance/:id/placement/actions/:actionId/cancel',
]);

export function recordsItself(method: string, pattern: string): boolean {
  return SELF_RECORDED.has(`${method.toUpperCase()} ${stripApiPrefix(pattern)}`);
}

type TargetSource = 'response' | 'param' | 'body';

interface TargetRule {
  type: string;
  source: TargetSource;
  key: string;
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
  'member.invite': { type: 'invitation', source: 'response', key: 'id' },
  'invitation.revoke': { type: 'invitation', source: 'param', key: 'id' },
  'member.remove': { type: 'member', source: 'param', key: 'userId' },
  'member.role': { type: 'member', source: 'param', key: 'userId' },
  'ownership.transfer': { type: 'member', source: 'body', key: 'userId' },
};

export function actionFor(method: string, pattern: string): string {
  const key = `${method.toUpperCase()} ${stripApiPrefix(pattern)}`;
  const mapped = ACTION_MAP[key];
  if (mapped !== undefined) {
    return mapped;
  }
  return key;
}

function readString(source: unknown, key: string): string | null {
  if (typeof source !== 'object' || source === null) {
    return null;
  }
  const value = (source as Record<string, unknown>)[key];
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  return value;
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
