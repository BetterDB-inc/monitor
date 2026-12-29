import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  defaultPlacementSettings,
  type Action,
  type ActionState,
  type PlacementAction,
} from '@betterdb/shared';
import { SqliteAdapter } from '../sqlite.adapter';
import { MemoryAdapter } from '../memory.adapter';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';
import {
  ActionCursorInvalid,
  ActionLockTaken,
  ACTION_UNREADABLE_GRACE_MS,
  actionColumns,
  actionModeFromRow,
  actionRowCursor,
  actionsFromRows,
  unreadableActionsToEnd,
  lostActionStart,
} from '../action-rows';

describe('actionModeFromRow', () => {
  const row = {
    kind: 'config_set',
    mode: 'auto',
    updated_at: 10,
    auto_opt_in_at: 10,
    auto_opt_in_user: 'u1',
    auto_opt_in_email: null,
    auto_opt_in_host: '10.0.0.1',
    auto_opt_in_port: 6379,
  };

  it('reads the address an opt-in was made for', () => {
    expect(actionModeFromRow(row).autoOptIn).toEqual({
      userId: 'u1',
      email: null,
      at: 10,
      host: '10.0.0.1',
      port: 6379,
    });
  });

  it('reads an opt-in stored without its address as none', () => {
    expect(
      actionModeFromRow({ ...row, auto_opt_in_host: null, auto_opt_in_port: null }).autoOptIn,
    ).toBeNull();
  });
});

describe('actionsFromRows', () => {
  const rowOf = (value: Action): Record<string, unknown> => {
    const { columns, params } = actionColumns(value);
    return Object.fromEntries(columns.map((column, index) => [column, params[index]]));
  };

  it('leaves out a row it cannot read and returns the others', () => {
    const good = rowOf(action('act:good'));
    const bad = { ...rowOf(action('act:bad')), payload: JSON.stringify({ unexpected: true }) };
    expect(actionsFromRows([good, bad, good]).map((each) => each.id)).toEqual([
      'act:good',
      'act:good',
    ]);
  });

  it('reads a config action stored before drift fixes as a hazard fix', () => {
    const { source: _source, ...older } = configPayload();
    const row = {
      ...rowOf(action('act:old', { kind: 'config_set' })),
      payload: JSON.stringify(older),
    };
    expect(actionsFromRows([row])[0].payload).toMatchObject({ source: 'hazard', hazardId: 'h' });
  });

  it('keeps the primary a snapshot retry on a replica was proposed for, by both its names', () => {
    const payload = {
      address: '10.0.0.6:6379',
      runId: 'f'.repeat(40),
      since: 1,
      lastSaveAt: 1,
      attempt: 1,
      primaryAddress: '10.0.0.3:6379',
      follows: 'primary.example:6379',
    };
    const row = rowOf(action('act:retry', { kind: 'bgsave_retry', payload }));
    expect(actionsFromRows([row])[0].payload).toEqual(payload);
  });

  it('pages from the raw row, so an unreadable last row does not break the cursor', () => {
    const bad = { ...rowOf(action('act:bad', { createdAt: 5_000 })), payload: '{}' };
    expect(actionRowCursor(bad)).toBe(
      actionRowCursor(rowOf(action('act:bad', { createdAt: 5_000 }))),
    );
  });
});

describe.each([
  ['sqlite', () => new SqliteAdapter({ filepath: tempDbPath() })],
  ['libsql', () => new SqliteAdapter({ url: `file:${tempDbPath()}` })],
])('an action whose stored data cannot be read (%s)', (_name, make) => {
  it('is ended and gives its node locks back, so nothing stays held behind it', async () => {
    const storage = make();
    await storage.initialize();
    try {
      await storage.createActionIfNoneOpen(action('act:broken'));
      await storage.transitionAction('act:broken', ['proposed'], { state: 'approved' });
      await storage.transitionAction('act:broken', ['approved'], {
        state: 'running',
        startedAt: 1,
      });
      expect(await storage.getNodeLockHolders(['n1'])).toEqual({ n1: 'act:broken' });
      const raw = (
        storage as unknown as {
          db: {
            prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown };
          };
        }
      ).db;
      raw
        .prepare('UPDATE actions SET payload = ? WHERE id = ?')
        .run('{"unexpected":true}', 'act:broken');

      const listed = await storage.listActions(null, { states: ['approved', 'running'] });
      expect(listed.items).toEqual([]);
      // Another API version may be running it: it is left alone at first.
      expect(await storage.getNodeLockHolders(['n1'])).toEqual({ n1: 'act:broken' });
      const later = Date.now() + ACTION_UNREADABLE_GRACE_MS + 1;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
      await storage.listActions(null, { states: ['approved', 'running'] });
      clock.mockRestore();
      expect(await storage.getNodeLockHolders(['n1'])).toEqual({});
      expect(
        raw.prepare('SELECT state, message FROM actions WHERE id = ?').get('act:broken'),
      ).toMatchObject({
        state: 'failed',
        message: 'The stored data of this action could not be read, so it was ended.',
      });
      expect(await storage.createActionIfNoneOpen(action('act:next'))).not.toBeNull();
    } finally {
      await storage.close();
    }
  });
});

describe('the grace of an unreadable running action', () => {
  it('counts from when it was first seen running, not from when it was first unreadable', () => {
    const { columns, params } = actionColumns(action('act:grace', { expiresAt: 10 ** 15 }));
    const row = {
      ...Object.fromEntries(columns.map((column, index) => [column, params[index]])),
      payload: '{"unexpected":true}',
    };
    expect(unreadableActionsToEnd([{ ...row, state: 'proposed' }], 1_000)).toEqual([]);
    const later = 1_000 + ACTION_UNREADABLE_GRACE_MS * 2;
    expect(unreadableActionsToEnd([{ ...row, state: 'running' }], later)).toEqual([]);
    expect(
      unreadableActionsToEnd([{ ...row, state: 'running' }], later + ACTION_UNREADABLE_GRACE_MS),
    ).toEqual([{ id: 'act:grace', end: 'failed' }]);
  });
});

describe('a stored action with a node list that is not a list', () => {
  it('is not read, so nothing can lock on the characters of a string', () => {
    const { columns, params } = actionColumns(action('act:odd'));
    const row = Object.fromEntries(columns.map((column, index) => [column, params[index]]));
    expect(actionsFromRows([{ ...row, node_ids: JSON.stringify('n1') }])).toEqual([]);
    expect(actionsFromRows([row])).toHaveLength(1);
  });
});

describe('an approved action', () => {
  it('can be rejected, which is how an admin cancels it before it runs', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    await storage.createActionIfNoneOpen(action('act:c'));
    await storage.transitionAction('act:c', ['proposed'], { state: 'approved', approvedAt: 1 });
    expect(
      (await storage.transitionAction('act:c', ['approved'], { state: 'rejected' }))?.state,
    ).toBe('rejected');
  });
});

describe('lostActionStart', () => {
  const busy = Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });

  it('treats a busy start as lost, but not a busy write to a running action', () => {
    expect(lostActionStart(busy, 'running', ['approved'])).toBe(true);
    expect(lostActionStart(busy, 'running', ['running'])).toBe(false);
    expect(lostActionStart(new ActionLockTaken(), 'running', ['approved'])).toBe(true);
    expect(lostActionStart(busy, 'failed', ['running'])).toBe(false);
  });
});

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actions-'));
  tempDirs.push(dir);
  return path.join(dir, 'db.sqlite');
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const inProcess =
  (make: () => StoragePort): AdapterFactory =>
  async () => {
    const storage = make();
    await storage.initialize();
    return { storage, cleanup: () => storage.close() };
  };

function action(id: string, overrides: Partial<Action> = {}): Action {
  return {
    id,
    connectionId: 'conn-a',
    kind: 'migration_cancel',
    state: 'proposed',
    modeAtCreation: 'approve',
    findingKey: `stuck:${id}`,
    title: 'Cancel the stuck slot migration on 10.0.0.1:6379',
    reason: 'It has not moved for 12 minutes.',
    nodeIds: ['n1'],
    commands: [{ nodeId: 'n1', address: '10.0.0.1:6379', command: 'CLUSTER CANCELSLOTMIGRATIONS' }],
    payload: {
      sourceNodeId: 'n1',
      sourceAddress: '10.0.0.1:6379',
      jobNames: ['job-1'],
      slotRanges: [[0, 99]],
    },
    gateDecisions: [],
    proposedBy: 'system',
    approvedBy: null,
    rejectedReason: null,
    result: null,
    revertOf: null,
    revertedBy: null,
    createdAt: 1_000,
    approvedAt: null,
    startedAt: null,
    endedAt: null,
    expiresAt: 999_999,
    message: null,
    ...overrides,
  };
}

function placement(id: string, clusterNodes: string[]): PlacementAction {
  return {
    id,
    connectionId: 'conn-a',
    clusterNodes,
    kind: 'spread',
    state: 'approved',
    modeAtCreation: 'approve',
    plan: null,
    settingsSnapshot: defaultPlacementSettings(),
    policyVersion: 1,
    gateDecisions: [],
    approvedBy: null,
    proposedBy: 'monitor-1',
    loadBefore: null,
    loadProjected: null,
    loadMeasured: null,
    verdict: null,
    sourceShardId: clusterNodes[0],
    rollbackOf: null,
    rolledBackBy: null,
    createdAt: 1_000,
    approvedAt: 1_000,
    startedAt: null,
    endedAt: null,
    verifiedAt: null,
    anomalyEventIds: [],
    message: null,
  };
}

describe.each([
  ['memory', inProcess(() => new MemoryAdapter() as unknown as StoragePort)],
  [
    'sqlite',
    inProcess(() => new SqliteAdapter({ filepath: tempDbPath() }) as unknown as StoragePort),
  ],
  [
    'libsql',
    inProcess(() => new SqliteAdapter({ url: `file:${tempDbPath()}` }) as unknown as StoragePort),
  ],
  ...adapters.filter(([name]) => name === 'PostgresAdapter'),
])('%s actions storage', (_name, make) => {
  let storage: StoragePort;
  let cleanup: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    ({ storage, cleanup } = await make());
  });
  afterEach(async () => {
    const current = cleanup;
    cleanup = undefined;
    await current?.();
  });

  const approve = (id: string) =>
    storage.transitionAction(id, ['proposed'], { state: 'approved', approvedAt: 2_000 });
  const start = (id: string) =>
    storage.transitionAction(id, ['approved'], { state: 'running', startedAt: 3_000 });

  it('stores an action and reads it back', async () => {
    const stored = action('act:1');
    expect(await storage.createActionIfNoneOpen(stored)).toEqual(stored);
    expect(await storage.getAction('act:1')).toEqual(stored);
    expect(await storage.getAction('act:missing')).toBeNull();
  });

  it('refuses an id without the act: prefix or a state other than proposed', async () => {
    await expect(storage.createActionIfNoneOpen(action('a1'))).rejects.toThrow('act:');
    await expect(
      storage.createActionIfNoneOpen(action('act:1', { state: 'running' })),
    ).rejects.toThrow('proposed');
  });

  it('keeps one open action per finding, and allows a new one once it closes', async () => {
    expect(
      await storage.createActionIfNoneOpen(action('act:1', { findingKey: 'f' })),
    ).not.toBeNull();
    expect(await storage.createActionIfNoneOpen(action('act:2', { findingKey: 'f' }))).toBeNull();
    expect(
      await storage.createActionIfNoneOpen(
        action('act:3', { findingKey: 'f', kind: 'config_set', payload: configPayload() }),
      ),
    ).not.toBeNull();
    expect(
      await storage.createActionIfNoneOpen(
        action('act:4', { findingKey: 'f', connectionId: 'conn-b' }),
      ),
    ).not.toBeNull();

    await storage.transitionAction('act:1', ['proposed'], { state: 'rejected' });
    expect(
      await storage.createActionIfNoneOpen(action('act:5', { findingKey: 'f' })),
    ).not.toBeNull();
  });

  it('lets only one of two proposals made at once win', async () => {
    const results = await Promise.all(
      ['act:a', 'act:b', 'act:c'].map((id) =>
        storage.createActionIfNoneOpen(action(id, { findingKey: 'same' })),
      ),
    );
    expect(results.filter((each) => each !== null)).toHaveLength(1);
  });

  const legal: Array<[ActionState, ActionState]> = [
    ['proposed', 'approved'],
    ['proposed', 'rejected'],
    ['proposed', 'expired'],
    ['approved', 'running'],
    ['approved', 'blocked'],
    ['approved', 'expired'],
    ['running', 'succeeded'],
    ['running', 'failed'],
  ];

  it.each(legal)('moves %s to %s', async (from, to) => {
    await storage.createActionIfNoneOpen(action('act:1'));
    if (from !== 'proposed') await approve('act:1');
    if (from === 'running') await start('act:1');
    const moved = await storage.transitionAction('act:1', [from], { state: to });
    expect(moved?.state).toBe(to);
  });

  const illegal: Array<[ActionState, ActionState]> = [
    ['proposed', 'running'],
    ['proposed', 'succeeded'],
    ['approved', 'succeeded'],
    ['approved', 'proposed'],
    ['running', 'expired'],
    ['running', 'approved'],
    ['succeeded', 'failed'],
    ['rejected', 'approved'],
    ['expired', 'proposed'],
    ['blocked', 'running'],
  ];

  it.each(illegal)('refuses to move %s to %s', async (from, to) => {
    await expect(storage.transitionAction('act:1', [from], { state: to })).rejects.toThrow(
      `cannot move from ${from} to ${to}`,
    );
  });

  it('applies a move only from the state the action is in', async () => {
    await storage.createActionIfNoneOpen(action('act:1'));
    expect(
      await storage.transitionAction('act:1', ['approved'], { state: 'running', startedAt: 5 }),
    ).toBeNull();
    expect((await storage.getAction('act:1'))?.state).toBe('proposed');
    expect(
      await storage.transitionAction('act:missing', ['proposed'], { state: 'expired' }),
    ).toBeNull();
  });

  it('stamps the end of a terminal move and keeps the patch fields', async () => {
    await storage.createActionIfNoneOpen(action('act:1'));
    const ended = await storage.transitionAction('act:1', ['proposed'], {
      state: 'rejected',
      rejectedReason: 'not now',
      message: 'Rejected.',
    });
    expect(ended).toMatchObject({
      state: 'rejected',
      rejectedReason: 'not now',
      message: 'Rejected.',
    });
    expect(ended?.endedAt).toEqual(expect.any(Number));
  });

  it('stores a result and keeps the same state on a same-state write', async () => {
    await storage.createActionIfNoneOpen(action('act:1'));
    await approve('act:1');
    await start('act:1');
    const result = {
      nodes: [
        {
          nodeId: 'n1',
          address: '10.0.0.1:6379',
          status: 'done' as const,
          message: null,
          before: null,
          after: null,
          at: 4_000,
        },
      ],
      verified: false,
      warnings: [],
    };
    const noted = await storage.transitionAction('act:1', ['running'], {
      state: 'running',
      result,
    });
    expect(noted?.result).toEqual(result);
    expect(await storage.getNodeLockHolders(['n1'])).toEqual({ n1: 'act:1' });
  });

  it('takes the node locks when it starts and frees them when it ends', async () => {
    await storage.createActionIfNoneOpen(action('act:1', { nodeIds: ['n1', 'n2'] }));
    await approve('act:1');
    expect(await storage.getNodeLockHolders(['n1', 'n2'])).toEqual({});
    expect(await start('act:1')).toMatchObject({ state: 'running' });
    expect(await storage.getNodeLockHolders(['n1', 'n2', 'n3'])).toEqual({
      n1: 'act:1',
      n2: 'act:1',
    });

    await storage.createActionIfNoneOpen(action('act:2', { nodeIds: ['n2', 'n3'] }));
    await approve('act:2');
    expect(await start('act:2')).toBeNull();
    expect((await storage.getAction('act:2'))?.state).toBe('approved');
    expect(await storage.getNodeLockHolders(['n3'])).toEqual({});

    await storage.transitionAction('act:1', ['running'], { state: 'succeeded' });
    expect(await storage.getNodeLockHolders(['n1', 'n2'])).toEqual({});
    expect(await start('act:2')).toMatchObject({ state: 'running' });
  });

  it('does not start an action with no nodes', async () => {
    await storage.createActionIfNoneOpen(action('act:1', { nodeIds: [] }));
    await approve('act:1');
    expect(await start('act:1')).toBeNull();
  });

  it('blocks a generic action on a node a slot move holds, and the reverse', async () => {
    await storage.createPlacementAction(placement('p1', ['n1', 'n2']), []);
    expect(
      await storage.transitionPlacementAction('p1', ['approved'], {
        state: 'running',
        startedAt: 1,
      }),
    ).not.toBeNull();
    await storage.createActionIfNoneOpen(action('act:1', { nodeIds: ['n2'] }));
    await approve('act:1');
    expect(await start('act:1')).toBeNull();

    await storage.transitionPlacementAction('p1', ['running'], { state: 'failed' });
    expect(await start('act:1')).toMatchObject({ state: 'running' });

    await storage.createPlacementAction(placement('p2', ['n2', 'n3']), []);
    expect(
      await storage.transitionPlacementAction('p2', ['approved'], {
        state: 'running',
        startedAt: 1,
      }),
    ).toBeNull();
    expect(await storage.getNodeLockHolders(['n2', 'n3'])).toEqual({ n2: 'act:1' });
  });

  it('frees only generic locks whose action is not running, and placement frees only its own', async () => {
    await storage.createActionIfNoneOpen(action('act:1', { nodeIds: ['n1'] }));
    await approve('act:1');
    await start('act:1');
    await storage.createPlacementAction(placement('p1', ['n2']), []);
    await storage.transitionPlacementAction('p1', ['approved'], { state: 'running', startedAt: 1 });

    expect(await storage.freeOrphanedPlacementLocks()).toBe(0);
    expect(await storage.freeOrphanedActionLocks()).toBe(0);
    expect(await storage.getNodeLockHolders(['n1', 'n2'])).toEqual({ n1: 'act:1', n2: 'p1' });

    await plantLock(storage, 'n3', 'act:gone');
    expect(await storage.freeOrphanedPlacementLocks()).toBe(0);
    expect(await storage.freeOrphanedActionLocks()).toBe(1);
    expect(await storage.getNodeLockHolders(['n1', 'n2', 'n3'])).toEqual({ n1: 'act:1', n2: 'p1' });
  });

  it('pages newest first with a cursor, across connections when asked', async () => {
    for (let index = 0; index < 5; index++) {
      await storage.createActionIfNoneOpen(
        action(`act:${index}`, {
          createdAt: 1_000 + Math.floor(index / 2),
          connectionId: index === 4 ? 'conn-b' : 'conn-a',
        }),
      );
    }
    const first = await storage.listActions('conn-a', { limit: 2 });
    expect(first.items.map((each) => each.id)).toEqual(['act:3', 'act:2']);
    const second = await storage.listActions('conn-a', { limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((each) => each.id)).toEqual(['act:1', 'act:0']);
    expect(second.nextCursor).toBeNull();
    expect((await storage.listActions(null, {})).items).toHaveLength(5);
    await expect(storage.listActions('conn-a', { cursor: 'nope' })).rejects.toThrow(
      ActionCursorInvalid,
    );
  });

  it('filters by state, kind, finding and creation time', async () => {
    await storage.createActionIfNoneOpen(action('act:1', { createdAt: 10 }));
    await storage.createActionIfNoneOpen(
      action('act:2', {
        createdAt: 20,
        kind: 'config_set',
        payload: configPayload(),
        findingKey: 'config:x',
      }),
    );
    await storage.transitionAction('act:1', ['proposed'], { state: 'rejected' });

    const ids = async (params: Parameters<StoragePort['listActions']>[1]) =>
      (await storage.listActions('conn-a', params)).items.map((each) => each.id);
    expect(await ids({ states: ['rejected'] })).toEqual(['act:1']);
    expect(await ids({ kinds: ['config_set'] })).toEqual(['act:2']);
    expect(await ids({ findingKey: 'config:x' })).toEqual(['act:2']);
    expect(await ids({ createdFrom: 15 })).toEqual(['act:2']);
    expect(await ids({ states: [] })).toEqual([]);
    expect((await storage.listOpenActions()).map((each) => each.id)).toEqual(['act:2']);
  });

  it('prunes only ended actions older than the cut-off', async () => {
    await storage.createActionIfNoneOpen(action('act:1'));
    await storage.createActionIfNoneOpen(action('act:2'));
    await storage.transitionAction('act:1', ['proposed'], { state: 'expired', endedAt: 50 });
    expect(await storage.pruneActions(100)).toBe(1);
    expect(await storage.getAction('act:1')).toBeNull();
    expect(await storage.getAction('act:2')).not.toBeNull();
  });

  it('stores modes per connection and kind', async () => {
    await storage.saveActionMode('conn-a', 'config_set', 'approve', 5);
    await storage.saveActionMode('conn-a', 'config_set', 'observe', 6);
    await storage.saveActionMode('conn-b', 'migration_cancel', 'approve', 7);
    expect(await storage.getActionModes('conn-a')).toEqual([
      { kind: 'config_set', mode: 'observe', updatedAt: 6, autoOptIn: null, autoDrop: null },
    ]);
  });

  it('stores an Auto opt-in, and a drop only under that opt-in', async () => {
    const optIn = {
      userId: 'u1',
      email: 'ops@example.com',
      at: 10,
      host: '10.0.0.1',
      port: 6379,
    };
    await storage.saveActionMode('conn-a', 'config_set', 'auto', 10, optIn);
    expect(await storage.getActionModes('conn-a')).toEqual([
      { kind: 'config_set', mode: 'auto', updatedAt: 10, autoOptIn: optIn, autoDrop: null },
    ]);
    const drop = { reason: 'circuit_breaker' as const, detail: 'Two failed.', at: 20 };
    expect(await storage.dropActionAuto('conn-a', 'config_set', 9, drop)).toBe(false);
    expect(await storage.dropActionAuto('conn-a', 'config_set', 10, drop)).toBe(true);
    expect(await storage.dropActionAuto('conn-a', 'config_set', 10, drop)).toBe(false);
    expect(await storage.getActionModes('conn-a')).toEqual([
      { kind: 'config_set', mode: 'approve', updatedAt: 20, autoOptIn: null, autoDrop: drop },
    ]);
    // Picking a mode again clears the drop.
    await storage.saveActionMode('conn-a', 'config_set', 'approve', 30);
    expect((await storage.getActionModes('conn-a'))[0].autoDrop).toBeNull();
  });

  it('stores who started an action, and reads none for one stored before Auto', async () => {
    await storage.createActionIfNoneOpen(action('act:old'));
    expect(await storage.getAction('act:old')).not.toHaveProperty('startedBy');
    const approved = await storage.transitionAction('act:old', ['proposed'], {
      state: 'approved',
      startedBy: 'auto',
    });
    expect(approved?.startedBy).toBe('auto');
    expect((await storage.getAction('act:old'))?.startedBy).toBe('auto');
  });

  it('deletes the actions, modes and node locks of a deleted connection', async () => {
    await storage.saveConnection({
      id: 'conn-a',
      name: 'conn-a',
      host: '10.0.0.1',
      port: 7001,
      isDefault: false,
      createdAt: 1,
    });
    await storage.saveActionMode('conn-a', 'config_set', 'approve', 5);
    await storage.saveActionMode('conn-b', 'config_set', 'approve', 5);
    await storage.createActionIfNoneOpen(action('act:1', { nodeIds: ['n1'] }));
    await storage.createActionIfNoneOpen(
      action('act:2', { connectionId: 'conn-b', nodeIds: ['n2'] }),
    );
    await approve('act:1');
    await start('act:1');

    await storage.deleteConnection('conn-a');

    expect(await storage.getAction('act:1')).toBeNull();
    expect(await storage.getAction('act:2')).not.toBeNull();
    expect(await storage.getActionModes('conn-a')).toEqual([]);
    expect(await storage.getActionModes('conn-b')).toHaveLength(1);
    expect(await storage.getNodeLockHolders(['n1'])).toEqual({});
  });

  const ignore = (connectionId: string, key: string, createdAt = 1) => ({
    connectionId,
    kind: 'config_set' as const,
    key,
    createdAt,
    createdBy: key === 'loglevel' ? null : 'u1',
  });

  it('stores what is not proposed per connection, kind and key, once', async () => {
    expect(await storage.addActionIgnore(ignore('conn-a', 'loglevel', 2))).toBe(true);
    await storage.addActionIgnore(ignore('conn-a', 'acllog-max-len', 1));
    expect(await storage.addActionIgnore(ignore('conn-a', 'loglevel', 9))).toBe(false);
    expect(await storage.addActionIgnore(ignore('conn-b', 'loglevel'))).toBe(true);
    expect(await storage.listActionIgnores('conn-a')).toEqual([
      ignore('conn-a', 'acllog-max-len', 1),
      ignore('conn-a', 'loglevel', 2),
    ]);
    expect(await storage.listActionIgnores('conn-a', 'migration_cancel')).toEqual([]);
    expect(await storage.listActionIgnores('conn-a', 'config_set')).toHaveLength(2);
  });

  it('removes one, and says whether there was one', async () => {
    await storage.addActionIgnore(ignore('conn-a', 'loglevel'));
    await storage.addActionIgnore(ignore('conn-b', 'loglevel'));
    expect(await storage.removeActionIgnore('conn-a', 'config_set', 'loglevel')).toBe(true);
    expect(await storage.removeActionIgnore('conn-a', 'config_set', 'loglevel')).toBe(false);
    expect(await storage.listActionIgnores('conn-a')).toEqual([]);
    expect(await storage.listActionIgnores('conn-b')).toHaveLength(1);
  });

  it('deletes what is not proposed with its connection', async () => {
    await storage.saveConnection({
      id: 'conn-a',
      name: 'conn-a',
      host: '10.0.0.1',
      port: 7001,
      isDefault: false,
      createdAt: 1,
    });
    await storage.addActionIgnore(ignore('conn-a', 'loglevel'));
    await storage.addActionIgnore(ignore('conn-b', 'loglevel'));
    await storage.deleteConnection('conn-a');
    expect(await storage.listActionIgnores('conn-a')).toEqual([]);
    expect(await storage.listActionIgnores('conn-b')).toHaveLength(1);
  });
});

function configPayload() {
  return {
    source: 'hazard' as const,
    hazardId: 'h',
    parameter: 'p',
    target: 'yes',
    persist: false,
    nodes: [{ nodeId: 'n1', address: '10.0.0.1:6379', current: 'no' }],
  };
}

async function plantLock(storage: StoragePort, nodeId: string, actionId: string): Promise<void> {
  if (storage instanceof SqliteAdapter) {
    const db = (
      storage as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } };
      }
    ).db;
    db.prepare(
      'INSERT INTO placement_locks (node_id, action_id, acquired_at) VALUES (?, ?, 1)',
    ).run(nodeId, actionId);
    return;
  }
  if (storage instanceof MemoryAdapter) {
    (storage as unknown as { placementLocks: Map<string, unknown> }).placementLocks.set(nodeId, {
      actionId,
      acquiredAt: 1,
    });
    return;
  }
  const pool = (
    storage as unknown as { pool: { query: (sql: string, args: unknown[]) => Promise<unknown> } }
  ).pool;
  await pool.query(
    'INSERT INTO placement_locks (node_id, action_id, acquired_at) VALUES ($1, $2, 1)',
    [nodeId, actionId],
  );
}
