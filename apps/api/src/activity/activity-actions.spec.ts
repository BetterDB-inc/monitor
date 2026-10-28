import { actionFor, targetFor } from './activity-actions';

describe('actionFor', () => {
  it('maps known routes to short names', () => {
    expect(actionFor('POST', '/connections')).toBe('connection.create');
    expect(actionFor('DELETE', '/connections/:id')).toBe('connection.delete');
    expect(actionFor('POST', '/bulk-delete/execute')).toBe('bulk_delete.run');
    expect(actionFor('POST', '/workspace/invite')).toBe('member.invite');
    expect(actionFor('PATCH', '/workspace/members/:userId/role')).toBe('member.role');
  });

  it('names the slot rebalance run and cancel', () => {
    expect(actionFor('POST', '/api/anomaly/hot-shards/:shardId/rebalance')).toBe(
      'slot_rebalance.run',
    );
    expect(actionFor('POST', '/anomaly/slot-rebalance/cancel')).toBe('slot_rebalance.cancel');
    expect(targetFor('slot_rebalance.run', { shardId: 'n1' }, {}, undefined)).toEqual({
      type: 'shard',
      id: 'n1',
    });
    expect(targetFor('slot_rebalance.cancel', {}, { sourceShardId: 'n1' }, undefined)).toEqual({
      type: 'shard',
      id: 'n1',
    });
  });

  it('names the generic action routes with the kind or the action as the target', () => {
    expect(actionFor('PUT', '/api/actions/kinds/:kind/mode')).toBe('action.mode');
    expect(actionFor('POST', '/actions/:id/approve')).toBe('action.approve');
    expect(actionFor('POST', '/actions/:id/reject')).toBe('action.reject');
    expect(actionFor('POST', '/actions/:id/revert')).toBe('action.revert');
    expect(targetFor('action.mode', { kind: 'config_set' }, { mode: 'approve' }, null)).toEqual({
      type: 'action_kind',
      id: 'config_set',
    });
    for (const name of ['action.approve', 'action.reject', 'action.revert']) {
      expect(targetFor(name, { id: 'act:1' }, {}, null)).toEqual({ type: 'action', id: 'act:1' });
    }
  });

  it('names stopping and resuming proposals, with the action or the parameter as the target', () => {
    expect(actionFor('POST', '/api/actions/:id/ignore')).toBe('action.ignore.add');
    expect(actionFor('DELETE', '/actions/ignores/:kind/:key')).toBe('action.ignore.remove');
    expect(targetFor('action.ignore.add', { id: 'act:1' }, {}, null)).toEqual({
      type: 'action',
      id: 'act:1',
    });
    expect(
      targetFor('action.ignore.remove', { kind: 'config_set', key: 'loglevel' }, {}, null),
    ).toEqual({ type: 'action_ignore', id: 'loglevel' });
  });

  it('names a placement mode change with the cluster as the target', () => {
    expect(actionFor('PUT', '/api/anomaly/placement/mode')).toBe('placement.mode');
    expect(
      targetFor('placement.mode', {}, { mode: 'recommend' }, { connectionId: 'seed' }),
    ).toEqual({
      type: 'connection',
      id: 'seed',
    });
  });

  it('names a placement policy save with the cluster as the target', () => {
    expect(actionFor('PUT', '/api/anomaly/placement/policy')).toBe('placement.policy');
    expect(targetFor('placement.policy', {}, { version: 2 }, { connectionId: 'seed' })).toEqual({
      type: 'connection',
      id: 'seed',
    });
  });

  it('names a placement action request by the action, not the instance, on MCP routes', () => {
    expect(actionFor('POST', '/api/mcp/instance/:id/placement/actions/:actionId/cancel')).toBe(
      'placement.action.cancel',
    );
    expect(targetFor('placement.action.cancel', { id: 'seed', actionId: 'p1' }, {}, null)).toEqual({
      type: 'placement_action',
      id: 'p1',
    });
    expect(targetFor('placement.action.cancel', { id: 'p2' }, {}, null)).toEqual({
      type: 'placement_action',
      id: 'p2',
    });
  });

  it('names a placement rollback by the action it rolls back', () => {
    expect(actionFor('POST', '/api/anomaly/placement/actions/:id/rollback')).toBe(
      'placement.action.rollback',
    );
    expect(actionFor('POST', '/api/mcp/instance/:id/placement/actions/:actionId/rollback')).toBe(
      'placement.action.rollback',
    );
    expect(
      targetFor('placement.action.rollback', { id: 'seed', actionId: 'p1' }, {}, null),
    ).toEqual({ type: 'placement_action', id: 'p1' });
  });

  it('names maintenance window changes, which silence paging and must be attributable', () => {
    expect(actionFor('POST', '/maintenance-windows')).toBe('maintenance_window.create');
    expect(actionFor('PATCH', '/maintenance-windows/:id')).toBe('maintenance_window.update');
    expect(actionFor('POST', '/api/maintenance-windows/:id/end')).toBe('maintenance_window.end');
    expect(actionFor('DELETE', '/maintenance-windows/:id')).toBe('maintenance_window.delete');
    expect(targetFor('maintenance_window.create', {}, {}, { id: 'mw-1' })).toEqual({
      type: 'maintenance_window',
      id: 'mw-1',
    });
    expect(targetFor('maintenance_window.end', { id: 'mw-1' }, {}, undefined)).toEqual({
      type: 'maintenance_window',
      id: 'mw-1',
    });
  });

  it('strips the api prefix and upper-cases the method', () => {
    expect(actionFor('post', '/api/connections')).toBe('connection.create');
  });

  it('keeps unmapped routes as METHOD pattern', () => {
    expect(actionFor('POST', '/api/connections/test')).toBe('POST /connections/test');
  });
});

describe('targetFor', () => {
  it('reads created ids from the response body', () => {
    expect(targetFor('connection.create', {}, {}, { id: 'c1' })).toEqual({
      type: 'connection',
      id: 'c1',
    });
    expect(targetFor('bulk_delete.run', {}, {}, { jobId: 'j1', status: 'queued' })).toEqual({
      type: 'bulk_delete',
      id: 'j1',
    });
    expect(targetFor('member.invite', {}, {}, { id: 'i1', email: 'x@y' })).toEqual({
      type: 'invitation',
      id: 'i1',
    });
  });

  it('reads ids from route params', () => {
    expect(targetFor('connection.delete', { id: 'c1' }, {}, undefined)).toEqual({
      type: 'connection',
      id: 'c1',
    });
    expect(targetFor('member.remove', { userId: 'u2' }, {}, undefined)).toEqual({
      type: 'member',
      id: 'u2',
    });
    expect(targetFor('invitation.revoke', { id: 'i1' }, {}, undefined)).toEqual({
      type: 'invitation',
      id: 'i1',
    });
  });

  it('reads the new owner from the request body', () => {
    expect(targetFor('ownership.transfer', {}, { userId: 'u3' }, undefined)).toEqual({
      type: 'member',
      id: 'u3',
    });
  });

  it('returns null when nothing identifies a target', () => {
    expect(targetFor('connection.create', {}, {}, undefined)).toBeNull();
    expect(targetFor('POST /connections/test', {}, {}, { ok: true })).toBeNull();
  });
});
