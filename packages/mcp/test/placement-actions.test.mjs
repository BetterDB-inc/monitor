import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPlacementTool } from '../dist/placement-actions.js';

class HttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function apiReturning(outcome) {
  const calls = [];
  const api = {
    request: async (method, path, body) => {
      calls.push({ method, path, body });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    unavailable: async (instanceId) => ({
      content: [{ type: 'text', text: `unavailable on ${instanceId}` }],
    }),
  };
  return { api, calls };
}

const moves = [{ targetShardId: 'b', ranges: [[0, 99]] }];

test('lists placement actions with the states joined and the paging passed on', async () => {
  const page = { items: [{ id: 'p1', state: 'proposed' }], nextCursor: null };
  const { api, calls } = apiReturning(page);
  const result = await runPlacementTool(api, {
    tool: 'list_placement_actions',
    instanceId: 'seed',
    state: ['proposed', 'running'],
    from: 1000,
    limit: 20,
  });
  assert.deepEqual(calls, [
    {
      method: 'GET',
      path: '/mcp/instance/seed/placement/actions?state=proposed%2Crunning&from=1000&limit=20',
      body: undefined,
    },
  ]);
  assert.deepEqual(JSON.parse(result.content[0].text), page);
  assert.equal(result.isError, undefined);
});

test('approves with exactly the moves given', async () => {
  const { api, calls } = apiReturning({ id: 'p1', state: 'running' });
  await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
    moves,
  });
  assert.deepEqual(calls, [
    { method: 'POST', path: '/mcp/instance/seed/placement/actions/p1/approve', body: { moves } },
  ]);
});

test('rejects and cancels without a body', async () => {
  const { api, calls } = apiReturning({ id: 'p1' });
  await runPlacementTool(api, {
    tool: 'reject_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
  });
  await runPlacementTool(api, {
    tool: 'cancel_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
  });
  assert.deepEqual(
    calls.map(({ method, path, body }) => [method, path, body]),
    [
      ['POST', '/mcp/instance/seed/placement/actions/p1/reject', undefined],
      ['POST', '/mcp/instance/seed/placement/actions/p1/cancel', undefined],
    ],
  );
});

test('rolls back without a body', async () => {
  const { api, calls } = apiReturning({ id: 'r1', state: 'running' });
  await runPlacementTool(api, {
    tool: 'rollback_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
  });
  assert.deepEqual(calls, [
    { method: 'POST', path: '/mcp/instance/seed/placement/actions/p1/rollback', body: undefined },
  ]);
});

for (const [reason, said] of [
  ['ranges_moved', /p1 cannot be rolled back: some of its slots moved again since/],
  ['too_old', /p1 cannot be rolled back: it ended more than 24 hours ago/],
  ['state', /p1 cannot be rolled back: only a move that succeeded, did not help, or whose rollback failed or was blocked/],
]) {
  test(`explains a rollback refused with ${reason}`, async () => {
    const { api } = apiReturning(new HttpError('Request failed with status 409', 409, { reason }));
    const result = await runPlacementTool(api, {
      tool: 'rollback_placement_action',
      instanceId: 'seed',
      actionId: 'p1',
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, said);
  });
}

test('tells the agent to read the action again when the plan changed', async () => {
  const { api } = apiReturning(
    new HttpError('Request failed with status 409', 409, { reason: 'plan_changed' }),
  );
  const result = await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
    moves,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /plan changed.*list_placement_actions/);
});

test('says why a proposal ended when the server names the reason', async () => {
  const { api } = apiReturning(
    new HttpError('Request failed with status 409', 409, {
      reason: 'slots_moved',
      message: 'The hot shard no longer owns these slots, so this proposal ended.',
    }),
  );
  const result = await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
    moves,
  });
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0].text,
    'The hot shard no longer owns these slots, so this proposal ended.',
  );
});

test('names the state of an action that is no longer proposed', async () => {
  const { api } = apiReturning(
    new HttpError('Request failed with status 409', 409, {
      reason: 'not_proposed',
      state: 'expired',
    }),
  );
  const result = await runPlacementTool(api, {
    tool: 'reject_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /p1 is expired, not proposed/);
});

test('says why a proposal ended when its approval lost a node', async () => {
  const message = 'Another placement action holds a node of this plan, so this proposal ended.';
  const { api } = apiReturning(
    new HttpError('Request failed with status 409', 409, {
      reason: 'not_proposed',
      state: 'expired',
      message,
    }),
  );
  const result = await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
    moves,
  });
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0].text,
    `Placement action p1 is expired, not proposed, so it cannot be approved or rejected. ${message}`,
  );
});

test('lists the blockers of a move the gate holds back', async () => {
  const { api } = apiReturning(
    new HttpError('Request failed with status 403', 403, {
      blockedBy: 'gate',
      blockers: [
        { kind: 'outside_window', scope: 'cluster', detail: 'Outside the maintenance window.' },
      ],
    }),
  );
  const result = await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
    moves,
  });
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0].text,
    'Blocked by gate: nothing was moved.\n- outside_window: Outside the maintenance window.',
  );
});

test('says a member cannot approve', async () => {
  const { api } = apiReturning(
    new HttpError('Forbidden resource', 403, { message: 'Forbidden resource' }),
  );
  const result = await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
    moves,
  });
  assert.match(result.content[0].text, /need an admin/);
});

test('passes on the reply of a server that refused the migration', async () => {
  const { api } = apiReturning(
    new HttpError('ERR unknown command', 502, { message: 'ERR unknown command' }),
  );
  const result = await runPlacementTool(api, {
    tool: 'cancel_placement_action',
    instanceId: 'seed',
    actionId: 'p1',
  });
  assert.equal(
    result.content[0].text,
    'The server refused the slot migration: ERR unknown command',
  );
});

test('reports an unknown action, and an instance or monitor without the route', async () => {
  const missing = apiReturning(new HttpError('No placement action p9 on this cluster', 404));
  const result = await runPlacementTool(missing.api, {
    tool: 'reject_placement_action',
    instanceId: 'seed',
    actionId: 'p9',
  });
  assert.deepEqual(result, {
    content: [{ type: 'text', text: 'No placement action p9 on this cluster' }],
    isError: true,
  });
  const old = apiReturning(new HttpError('Cannot GET /mcp/instance/seed/placement/actions', 404));
  const unavailable = await runPlacementTool(old.api, {
    tool: 'list_placement_actions',
    instanceId: 'seed',
  });
  assert.equal(unavailable.content[0].text, 'unavailable on seed');
});

test('reports an unknown action whose 404 names the error label first', async () => {
  const { api } = apiReturning(
    new HttpError('Not Found', 404, {
      statusCode: 404,
      error: 'Not Found',
      message: 'No placement action p9 on this cluster',
    }),
  );
  const result = await runPlacementTool(api, {
    tool: 'approve_placement_action',
    instanceId: 'seed',
    actionId: 'p9',
    moves,
  });
  assert.deepEqual(result, {
    content: [{ type: 'text', text: 'No placement action p9 on this cluster' }],
    isError: true,
  });
});

test('explains a license error', async () => {
  const { api } = apiReturning({
    __licenseError: true,
    requiredTier: 'Pro',
    currentTier: 'community',
    upgradeUrl: 'https://betterdb.com/pricing',
  });
  const result = await runPlacementTool(api, {
    tool: 'list_placement_actions',
    instanceId: 'seed',
  });
  assert.equal(
    result.content[0].text,
    'This feature requires a Pro license (current tier: community). Upgrade at https://betterdb.com/pricing',
  );
});
