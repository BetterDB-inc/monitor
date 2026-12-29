import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementActionState,
  type PlacementStep,
} from '@betterdb/shared';
import { Client } from 'pg';
import { SqliteAdapter } from '../sqlite.adapter';
import { loadBetterSqlite3 } from '../better-sqlite3-driver';
import { MemoryAdapter } from '../memory.adapter';
import { PostgresAdapter } from '../postgres.adapter';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';
import { PlacementCursorInvalid } from '../placement-action-rows';
import { encodeKeysetCursor, INVALID_CURSOR_MESSAGE } from '../../../common/utils/keyset-cursor';

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-actions-'));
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
    try {
      await storage.initialize();
    } catch (error) {
      await storage.close().catch(() => undefined);
      throw error;
    }
    return { storage, cleanup: () => storage.close() };
  };

async function statementsOf(storage: StoragePort): Promise<() => string[]> {
  if (storage instanceof SqliteAdapter) {
    const db = (storage as unknown as { db: { prepare: (sql: string) => unknown } }).db;
    const prepare = jest.spyOn(db, 'prepare');
    return () => prepare.mock.calls.map(([sql]) => String(sql));
  }
  if (storage instanceof PostgresAdapter) {
    await (storage as unknown as { indexBuild: Promise<void> | null }).indexBuild;
    const query = jest.spyOn(Client.prototype, 'query');
    return () => query.mock.calls.map(([sql]) => String(sql));
  }
  return () => [];
}

async function failStatement(storage: StoragePort, match: string, code: string): Promise<boolean> {
  const failure = Object.assign(new Error(code), { code });
  if (storage instanceof SqliteAdapter) {
    const db = (storage as unknown as { db: { prepare: (sql: string) => unknown } }).db;
    const prepare = db.prepare.bind(db);
    jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes(match)) throw failure;
      return prepare(sql);
    });
    return true;
  }
  if (storage instanceof PostgresAdapter) {
    await (storage as unknown as { indexBuild: Promise<void> | null }).indexBuild;
    const query = Client.prototype.query;
    jest.spyOn(Client.prototype, 'query').mockImplementation(function (
      this: Client,
      ...args: unknown[]
    ) {
      if (String(args[0]).includes(match)) return Promise.reject(failure);
      return (query as (...each: unknown[]) => unknown).apply(this, args);
    } as never);
    return true;
  }
  return false;
}

async function holdAfterInsert(
  storage: StoragePort,
  actionId: string,
): Promise<{ inserted: Promise<void>; release: () => void } | null> {
  if (!(storage instanceof PostgresAdapter)) return null;
  await (storage as unknown as { indexBuild: Promise<void> | null }).indexBuild;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const inserted = new Promise<void>((resolve) => (reached = resolve));
  const query = Client.prototype.query;
  jest.spyOn(Client.prototype, 'query').mockImplementation(async function (
    this: Client,
    ...args: unknown[]
  ) {
    const result = await (query as (...each: unknown[]) => Promise<unknown>).apply(this, args);
    const params = Array.isArray(args[1]) ? args[1] : [];
    if (String(args[0]).includes('INSERT INTO placement_actions') && params.includes(actionId)) {
      reached();
      await released;
    }
    return result;
  } as never);
  return { inserted, release };
}

async function holdAfterUpdate(
  storage: StoragePort,
  actionId: string,
): Promise<{ updated: Promise<void>; release: () => void } | null> {
  if (!(storage instanceof PostgresAdapter)) return null;
  await (storage as unknown as { indexBuild: Promise<void> | null }).indexBuild;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const updated = new Promise<void>((resolve) => (reached = resolve));
  const query = Client.prototype.query;
  jest.spyOn(Client.prototype, 'query').mockImplementation(async function (
    this: Client,
    ...args: unknown[]
  ) {
    const result = await (query as (...each: unknown[]) => Promise<unknown>).apply(this, args);
    const params = Array.isArray(args[1]) ? args[1] : [];
    if (String(args[0]).includes('UPDATE placement_actions SET') && params.includes(actionId)) {
      reached();
      await released;
    }
    return result;
  } as never);
  return { updated, release };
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
  if (storage instanceof PostgresAdapter) {
    const pool = (
      storage as unknown as { pool: { query: (sql: string, args: unknown[]) => Promise<unknown> } }
    ).pool;
    await pool.query(
      'INSERT INTO placement_locks (node_id, action_id, acquired_at) VALUES ($1, $2, 1)',
      [nodeId, actionId],
    );
    return;
  }
  (storage as unknown as { placementLocks: Map<string, unknown> }).placementLocks.set(nodeId, {
    actionId,
    acquiredAt: 1,
  });
}

function action(id: string, overrides: Partial<PlacementAction> = {}): PlacementAction {
  return {
    id,
    connectionId: 'conn-a',
    clusterNodes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'],
    kind: 'spread',
    state: 'proposed',
    modeAtCreation: 'approve',
    plan: { moves: [{ from: 'n1', to: 'n2', ranges: [[0, 9]] }] },
    settingsSnapshot: defaultPlacementSettings(),
    policyVersion: 3,
    gateDecisions: [
      { at: 1_000, stepIndex: null, result: { allowed: true, blockers: [], warnings: [] } },
    ],
    approvedBy: null,
    proposedBy: 'monitor-1',
    loadBefore: { n1: 0.9 },
    loadProjected: null,
    loadMeasured: null,
    verdict: null,
    sourceShardId: 'n1',
    rollbackOf: null,
    rolledBackBy: null,
    createdAt: 1_000,
    approvedAt: null,
    startedAt: null,
    endedAt: null,
    verifiedAt: null,
    anomalyEventIds: [],
    message: null,
    ...overrides,
  };
}

function step(
  actionId: string,
  index: number,
  overrides: Partial<PlacementStep> = {},
): PlacementStep {
  return {
    actionId,
    index,
    state: 'planned',
    sourceNodeId: 'n1',
    targetNodeId: `n${index + 2}`,
    targetShardId: `shard-${index + 2}`,
    targetAddr: `10.0.0.${index + 2}:7000`,
    ranges: [[index * 10, index * 10 + 9]],
    jobsBefore: null,
    job: null,
    cancelRequestedAt: null,
    cancelAcceptedAt: null,
    cancelMaybeSentAt: null,
    failedBeforeCancel: null,
    bytesEstimated: 1536.75,
    keysMoved: 0,
    slotsMoved: 0,
    slotCpuBefore: 12.5,
    sendingAt: null,
    claimOrder: null,
    startedAt: null,
    endedAt: null,
    ...overrides,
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
])('%s placement actions storage', (_name, make) => {
  let storage: StoragePort;
  let cleanup: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    cleanup = undefined;
    ({ storage, cleanup } = await make());
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    const current = cleanup;
    cleanup = undefined;
    await current?.();
  });

  it('stores an action with its steps and reads them back in step order', async () => {
    const stored = action('a1', {
      approvedBy: {
        source: 'ui',
        userId: 'u1',
        email: 'ops@example.com',
        via: 'session',
        tokenId: null,
      },
    });
    const steps = [step('a1', 1), step('a1', 0, { jobsBefore: ['j0'] })];
    expect(await storage.createPlacementAction(stored, steps)).toEqual(stored);

    const read = await storage.getPlacementAction('a1');
    expect(read?.action).toEqual(stored);
    expect(read?.steps).toEqual([steps[1], steps[0]]);
    expect(await storage.getPlacementAction('missing')).toBeNull();
  });

  it('keeps the monitor that proposed an action through its approval', async () => {
    await storage.createPlacementAction(action('a1'), []);

    const approved = await storage.transitionPlacementAction('a1', ['proposed'], {
      state: 'approved',
      loadBefore: { pings: [], monitorId: 'monitor-2' },
    });

    expect(approved).toMatchObject({ proposedBy: 'monitor-1' });
    expect((await storage.getPlacementAction('a1'))?.action.proposedBy).toBe('monitor-1');
  });

  it('moves an action only from a state it is in', async () => {
    await storage.createPlacementAction(action('a1'), []);

    expect(
      await storage.transitionPlacementAction('a1', ['approved'], {
        state: 'running',
        startedAt: 5,
      }),
    ).toBeNull();
    expect((await storage.getPlacementAction('a1'))?.action).toEqual(action('a1'));

    const moved = await storage.transitionPlacementAction('a1', ['proposed', 'approved'], {
      state: 'approved',
      approvedAt: 7,
      gateDecisions: [],
    });
    expect(moved).toEqual({ ...action('a1'), state: 'approved', approvedAt: 7, gateDecisions: [] });
    expect((await storage.getPlacementAction('a1'))?.action).toEqual(moved);
    expect(
      await storage.transitionPlacementAction('missing', ['proposed'], { state: 'approved' }),
    ).toBeNull();
  });

  it('writes an action only while its gate decisions and event ids are as long as expected', async () => {
    await storage.createPlacementAction(action('a1'), []);
    const decision = {
      at: 1,
      stepIndex: 0,
      result: { allowed: true, blockers: [], warnings: [] },
    };

    expect(
      await storage.transitionPlacementAction(
        'a1',
        ['proposed'],
        { state: 'proposed', gateDecisions: [decision, decision] },
        { gateDecisions: 0 },
      ),
    ).toBeNull();
    expect(
      await storage.transitionPlacementAction(
        'a1',
        ['proposed'],
        { state: 'proposed', anomalyEventIds: ['e1', 'e2'] },
        { anomalyEventIds: 1 },
      ),
    ).toBeNull();
    expect((await storage.getPlacementAction('a1'))?.action).toEqual(action('a1'));

    const written = await storage.transitionPlacementAction(
      'a1',
      ['proposed'],
      { state: 'proposed', gateDecisions: [decision], anomalyEventIds: ['e1'] },
      { gateDecisions: 1, anomalyEventIds: 0 },
    );
    expect(written).toMatchObject({ gateDecisions: [decision], anomalyEventIds: ['e1'] });
  });

  it('writes an action only while its steps are in the expected states', async () => {
    await storage.createPlacementAction(action('a1', { state: 'approved' }), [
      step('a1', 0, { state: 'done' }),
      step('a1', 1, { state: 'running' }),
    ]);
    await storage.updatePlacementStep('a1', 1, ['running'], { state: 'done' });
    expect(
      await storage.transitionPlacementAction(
        'a1',
        ['approved'],
        { state: 'failed' },
        { stepStates: ['0:done', '1:running'] },
      ),
    ).toBeNull();
    expect(
      await storage.transitionPlacementAction(
        'a1',
        ['approved'],
        { state: 'failed' },
        { stepStates: ['0:done'] },
      ),
    ).toBeNull();
    expect(
      await storage.transitionPlacementAction(
        'a1',
        ['approved'],
        { state: 'failed' },
        { stepStates: ['1:done', '0:done'] },
      ),
    ).toMatchObject({ state: 'failed' });
  });

  it('writes an action only while it still links the expected rollback', async () => {
    await storage.createPlacementAction(
      action('a1', { state: 'rollback_blocked', rolledBackBy: 'r2' }),
      [],
    );

    expect(
      await storage.transitionPlacementAction(
        'a1',
        ['rollback_blocked'],
        { state: 'rollback_failed' },
        { rolledBackBy: 'r1' },
      ),
    ).toBeNull();
    expect((await storage.getPlacementAction('a1'))?.action.state).toBe('rollback_blocked');

    const written = await storage.transitionPlacementAction(
      'a1',
      ['rollback_blocked'],
      { state: 'rollback_failed' },
      { rolledBackBy: 'r2' },
    );
    expect(written).toMatchObject({ state: 'rollback_failed', rolledBackBy: 'r2' });
  });

  it('links a first rollback only while the action still links none', async () => {
    await storage.createPlacementAction(action('a1', { state: 'succeeded' }), []);
    const link = (rolledBackBy: string) =>
      storage.transitionPlacementAction(
        'a1',
        ['succeeded'],
        { state: 'succeeded', rolledBackBy },
        { rolledBackBy: null },
      );

    expect(await link('r1')).toMatchObject({ rolledBackBy: 'r1' });
    expect(await link('r2')).toBeNull();
    expect((await storage.getPlacementAction('a1'))?.action.rolledBackBy).toBe('r1');
  });

  const rollbackOfA1 = (id: string) =>
    action(id, { kind: 'rollback', state: 'approved', rollbackOf: 'a1', proposedBy: null });

  it('stores a rollback and links it from its move in one step', async () => {
    await storage.createPlacementAction(action('a1', { state: 'succeeded', endedAt: 5 }), []);

    const created = await storage.createPlacementRollback(rollbackOfA1('r1'), [step('r1', 0)], {
      from: ['succeeded'],
      rolledBackBy: null,
    });

    expect(created).toMatchObject({
      rollback: { id: 'r1', kind: 'rollback', rollbackOf: 'a1', state: 'approved' },
      original: { id: 'a1', state: 'succeeded', rolledBackBy: 'r1', endedAt: 5 },
    });
    expect(await storage.getPlacementAction('r1')).toMatchObject({
      action: { id: 'r1', state: 'approved' },
      steps: [step('r1', 0)],
    });
    expect((await storage.getPlacementAction('a1'))?.action.rolledBackBy).toBe('r1');
  });

  it('stores no rollback while its move links another one or has moved on', async () => {
    await storage.createPlacementAction(
      action('a1', { state: 'rollback_failed', rolledBackBy: 'r1', endedAt: 5 }),
      [],
    );

    expect(
      await storage.createPlacementRollback(rollbackOfA1('r2'), [], {
        from: ['rollback_failed'],
        rolledBackBy: null,
      }),
    ).toBeNull();
    expect(
      await storage.createPlacementRollback(rollbackOfA1('r3'), [], {
        from: ['succeeded'],
        rolledBackBy: 'r1',
      }),
    ).toBeNull();
    expect(await storage.getPlacementAction('r2')).toBeNull();
    expect(await storage.getPlacementAction('r3')).toBeNull();
    expect((await storage.getPlacementAction('a1'))?.action.rolledBackBy).toBe('r1');

    expect(
      await storage.createPlacementRollback(rollbackOfA1('r4'), [], {
        from: ['rollback_failed', 'rollback_blocked'],
        rolledBackBy: 'r1',
      }),
    ).toMatchObject({ original: { state: 'rollback_failed', rolledBackBy: 'r4' } });
  });

  it('links no move when its rollback cannot be stored', async () => {
    await storage.createPlacementAction(action('a1', { state: 'succeeded', endedAt: 5 }), []);
    await storage.createPlacementAction(rollbackOfA1('r1'), []);

    await expect(
      storage.createPlacementRollback(rollbackOfA1('r1'), [], {
        from: ['succeeded'],
        rolledBackBy: null,
      }),
    ).rejects.toThrow();

    expect((await storage.getPlacementAction('a1'))?.action.rolledBackBy).toBeNull();
  });

  it('stores one of two rollbacks of one move made together', async () => {
    await storage.createPlacementAction(action('a1', { state: 'succeeded', endedAt: 5 }), []);

    const results = await Promise.all(
      ['r1', 'r2'].map((id) =>
        storage.createPlacementRollback(rollbackOfA1(id), [], {
          from: ['succeeded'],
          rolledBackBy: null,
        }),
      ),
    );

    const stored = results.filter((each) => each !== null);
    expect(stored).toHaveLength(1);
    expect((await storage.getPlacementAction('a1'))?.action.rolledBackBy).toBe(
      stored[0]?.rollback.id,
    );
    expect(
      (await storage.listOpenPlacementActions()).filter((each) => each.kind === 'rollback'),
    ).toHaveLength(1);
  });

  const approved = (id: string, clusterNodes: string[]) =>
    storage.createPlacementAction(action(id, { state: 'approved', clusterNodes }), []);
  const start = (id: string) =>
    storage.transitionPlacementAction(id, ['approved'], { state: 'running', startedAt: 5 });
  const stateOf = async (id: string) => (await storage.getPlacementAction(id))?.action.state;

  it('locks the nodes of an action as it starts, refusing nodes another action holds and writing none', async () => {
    await approved('a1', ['n1', 'n3']);
    await approved('a2', ['n3', 'n2']);
    await approved('a3', ['n2']);

    expect(await start('a1')).toMatchObject({ state: 'running', startedAt: 5 });
    expect(await start('a2')).toBeNull();
    expect(await stateOf('a2')).toBe('approved');
    expect(await start('a3')).toMatchObject({ state: 'running' });
  });

  it('locks nothing for an action that is not approved', async () => {
    await storage.createPlacementAction(
      action('a1', { state: 'rejected', clusterNodes: ['n1'] }),
      [],
    );
    await approved('a2', ['n1']);

    expect(await start('a1')).toBeNull();
    expect(await start('a2')).toMatchObject({ state: 'running' });
  });

  it('starts exactly one of two actions racing for the same nodes in opposite order', async () => {
    await approved('a1', ['n1', 'n2', 'n3']);
    await approved('a2', ['n3', 'n2', 'n1']);

    const results = await Promise.all([start('a1'), start('a2')]);

    expect(results.filter((each) => each !== null)).toHaveLength(1);
    expect([await stateOf('a1'), await stateOf('a2')].sort()).toEqual(['approved', 'running']);
  });

  it('keeps the lock of a running action that is moved to running again', async () => {
    await approved('a1', ['n1']);
    await approved('a2', ['n1']);
    await start('a1');

    expect(
      await storage.transitionPlacementAction('a1', ['running'], {
        state: 'running',
        message: 'x',
      }),
    ).toMatchObject({ state: 'running', message: 'x' });
    expect(await start('a2')).toBeNull();
  });

  it('frees the lock when the action ends, and keeps it while the action is open', async () => {
    await approved('a1', ['n1', 'n2']);
    await approved('a2', ['n1']);
    await start('a1');

    await storage.transitionPlacementAction('a1', ['running'], { state: 'verifying' });
    expect(await start('a2')).toBeNull();

    await storage.transitionPlacementAction('a1', ['verifying'], { state: 'aborted', endedAt: 9 });
    expect(await start('a2')).toMatchObject({ state: 'running' });
  });

  it.each(['verifying', 'rolling_back', 'aborted_pending'] as const)(
    'refuses to move an action that holds no lock into %s, writing nothing',
    async (state) => {
      await approved('a1', ['n1']);
      await approved('a2', ['n1']);

      await expect(
        storage.transitionPlacementAction('a1', ['approved', 'running'], { state }),
      ).rejects.toThrow(`Placement action a1 cannot move from approved to ${state}`);
      expect(await stateOf('a1')).toBe('approved');
      expect(await start('a2')).toMatchObject({ state: 'running' });
    },
  );

  it.each(['proposed', 'approved'] as const)(
    'refuses to move a started action back to %s, keeping it running with its lock',
    async (state) => {
      await approved('a1', ['n1']);
      await approved('a2', ['n1']);
      await start('a1');

      await expect(
        storage.transitionPlacementAction('a1', ['approved', 'running'], { state }),
      ).rejects.toThrow(`Placement action a1 cannot move from running to ${state}`);
      expect(await stateOf('a1')).toBe('running');
      expect(await start('a2')).toBeNull();
    },
  );

  it('keeps the lock when a transition is refused', async () => {
    await approved('a1', ['n1']);
    await approved('a2', ['n1']);
    await start('a1');

    expect(
      await storage.transitionPlacementAction('a1', ['approved'], { state: 'failed' }),
    ).toBeNull();
    expect(await start('a2')).toBeNull();
  });

  const waitOnAbort = async (id: string, clusterNodes: string[]) => {
    await approved(id, clusterNodes);
    await start(id);
    await storage.transitionPlacementAction(id, ['running'], {
      state: 'aborted_pending',
      endedAt: 1,
    });
  };

  it('keeps the locks of an action waiting on an abort until it is aborted', async () => {
    await waitOnAbort('a1', ['n1']);
    await approved('a2', ['n1']);

    expect(await storage.freeOrphanedPlacementLocks()).toBe(0);
    expect(await start('a2')).toBeNull();

    await storage.transitionPlacementAction('a1', ['aborted_pending'], {
      state: 'aborted',
      endedAt: 9,
    });
    expect(await start('a2')).toMatchObject({ state: 'running' });
  });

  it('lists an action waiting on an abort as open', async () => {
    await waitOnAbort('a1', ['n1']);

    expect((await storage.listOpenPlacementActions()).map((each) => each.id)).toEqual(['a1']);
  });

  it('creates a proposal only while its connection and source have no open action', async () => {
    const steps = [step('p1', 0)];
    expect(await storage.createPlacementActionIfNoneOpen(action('p1'), steps)).toEqual(
      action('p1'),
    );
    expect((await storage.getPlacementAction('p1'))?.steps).toEqual(steps);

    expect(await storage.createPlacementActionIfNoneOpen(action('p2'), [step('p2', 0)])).toBeNull();
    expect(await storage.getPlacementAction('p2')).toBeNull();
    expect(
      await storage.createPlacementActionIfNoneOpen(action('p3', { sourceShardId: 'n2' }), []),
    ).toMatchObject({ id: 'p3' });
    expect(
      await storage.createPlacementActionIfNoneOpen(action('p4', { connectionId: 'conn-b' }), []),
    ).toMatchObject({ id: 'p4' });

    await storage.transitionPlacementAction('p1', ['proposed'], { state: 'rejected' });
    expect(await storage.createPlacementActionIfNoneOpen(action('p5'), [])).toMatchObject({
      id: 'p5',
    });
  });

  it('refuses a proposal while an approved, running, verifying or aborting action has its source', async () => {
    await approved('a1', ['n1']);
    expect(await storage.createPlacementActionIfNoneOpen(action('p1'), [])).toBeNull();
    await start('a1');
    expect(await storage.createPlacementActionIfNoneOpen(action('p1'), [])).toBeNull();
    await storage.transitionPlacementAction('a1', ['running'], { state: 'verifying' });
    expect(await storage.createPlacementActionIfNoneOpen(action('p1'), [])).toBeNull();
    await waitOnAbort('a2', ['n9']);
    await storage.transitionPlacementAction('a1', ['verifying'], { state: 'succeeded' });
    expect(await storage.createPlacementActionIfNoneOpen(action('p1'), [])).toBeNull();
    await storage.transitionPlacementAction('a2', ['aborted_pending'], { state: 'aborted' });
    expect(await storage.createPlacementActionIfNoneOpen(action('p1'), [])).toMatchObject({
      id: 'p1',
    });
  });

  it('creates one of two proposals for one source made together', async () => {
    const results = await Promise.all([
      storage.createPlacementActionIfNoneOpen(action('p1'), [step('p1', 0)]),
      storage.createPlacementActionIfNoneOpen(action('p2'), [step('p2', 0)]),
    ]);

    expect(results.filter((each) => each !== null)).toHaveLength(1);
    expect((await storage.listOpenPlacementActions()).map((each) => each.id)).toHaveLength(1);
  });

  const auto = (id: string, overrides: Partial<PlacementAction> = {}) =>
    action(id, { state: 'approved', modeAtCreation: 'auto', ...overrides });
  const ALONE = { aloneOnConnection: true };

  it('creates one of two Auto actions made together for one cluster, on nodes they do not share', async () => {
    const results = await Promise.all([
      storage.createPlacementActionIfNoneOpen(
        auto('a1', { sourceShardId: 'n1', clusterNodes: ['n1', 'n2'] }),
        [step('a1', 0)],
        ALONE,
      ),
      storage.createPlacementActionIfNoneOpen(
        auto('a2', { sourceShardId: 'n5', clusterNodes: ['n5', 'n6'] }),
        [step('a2', 0, { sourceNodeId: 'n5', targetNodeId: 'n6' })],
        ALONE,
      ),
    ]);

    expect(results.filter((each) => each !== null)).toHaveLength(1);
    expect((await storage.listOpenPlacementActions()).map((each) => each.id)).toHaveLength(1);
  });

  it('refuses an Auto action while another Auto action of its connection is open', async () => {
    expect(
      await storage.createPlacementActionIfNoneOpen(auto('a1', { sourceShardId: 'n1' }), [], ALONE),
    ).toMatchObject({ id: 'a1' });
    expect(
      await storage.createPlacementActionIfNoneOpen(auto('a2', { sourceShardId: 'n5' }), [], ALONE),
    ).toBeNull();
    expect(await storage.getPlacementAction('a2')).toBeNull();
    expect(
      await storage.createPlacementActionIfNoneOpen(
        auto('a3', { connectionId: 'conn-b' }),
        [],
        ALONE,
      ),
    ).toMatchObject({ id: 'a3' });
  });

  it('refuses an Auto action made while a proposal of its connection is being approved', async () => {
    await storage.createPlacementActionIfNoneOpen(action('p1', { sourceShardId: 'n7' }), []);
    const held = await holdAfterUpdate(storage, 'p1');
    const approving = storage.transitionPlacementAction('p1', ['proposed'], { state: 'approved' });
    await held?.updated;
    const automatic = storage.createPlacementActionIfNoneOpen(
      auto('a1', { sourceShardId: 'n1' }),
      [],
      ALONE,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    held?.release();

    expect(await approving).toMatchObject({ id: 'p1', state: 'approved' });
    expect(await automatic).toBeNull();
    jest.restoreAllMocks();
    expect(await storage.getPlacementAction('a1')).toBeNull();
  });

  it('refuses to approve a proposal while an Auto action of its connection is open', async () => {
    await storage.createPlacementActionIfNoneOpen(action('p1', { sourceShardId: 'n7' }), []);
    await storage.createPlacementActionIfNoneOpen(auto('a1', { sourceShardId: 'n1' }), [], ALONE);
    await storage.createPlacementActionIfNoneOpen(
      action('p2', { connectionId: 'conn-b', sourceShardId: 'n7' }),
      [],
    );
    await storage.createPlacementActionIfNoneOpen(
      action('p3', { sourceShardId: 'n8' }),
      [],
    );

    expect(
      await storage.transitionPlacementAction('p1', ['proposed'], { state: 'approved' }),
    ).toBeNull();
    expect((await storage.getPlacementAction('p1'))?.action.state).toBe('proposed');
    expect(
      await storage.transitionPlacementAction('p2', ['proposed'], { state: 'approved' }),
    ).toMatchObject({ state: 'approved' });
    expect(
      await storage.transitionPlacementAction('p3', ['proposed'], { state: 'rejected' }),
    ).toMatchObject({ state: 'rejected' });
  });

  it('refuses an Auto action while a rollback of its connection is open', async () => {
    await storage.createPlacementAction(
      action('r1', { kind: 'rollback', state: 'approved', sourceShardId: 'n8', rollbackOf: 'x' }),
      [],
    );

    expect(
      await storage.createPlacementActionIfNoneOpen(auto('a1', { sourceShardId: 'n1' }), [], ALONE),
    ).toBeNull();
  });

  it('refuses an Auto action made while an Approve action on another source is still being created', async () => {
    const held = await holdAfterInsert(storage, 'm1');
    const manual = storage.createPlacementActionIfNoneOpen(
      action('m1', { state: 'approved', sourceShardId: 'n7' }),
      [],
    );
    await held?.inserted;
    const automatic = storage.createPlacementActionIfNoneOpen(
      auto('a1', { sourceShardId: 'n1' }),
      [],
      ALONE,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    held?.release();

    expect(await manual).toMatchObject({ id: 'm1' });
    expect(await automatic).toBeNull();
    jest.restoreAllMocks();
    expect(await storage.getPlacementAction('a1')).toBeNull();
  });

  it('refuses an Auto action made while a rollback linked from its move is still being created', async () => {
    await storage.createPlacementAction(
      action('m0', { state: 'succeeded', sourceShardId: 'n7', endedAt: 5 }),
      [],
    );
    const held = await holdAfterInsert(storage, 'r1');
    const rollback = storage.createPlacementRollback(
      action('r1', {
        kind: 'rollback',
        state: 'approved',
        sourceShardId: 'n8',
        rollbackOf: 'm0',
        proposedBy: null,
      }),
      [],
      { from: ['succeeded'], rolledBackBy: null },
    );
    await held?.inserted;
    const automatic = storage.createPlacementActionIfNoneOpen(
      auto('a1', { sourceShardId: 'n1' }),
      [],
      ALONE,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    held?.release();

    expect(await rollback).toMatchObject({ rollback: { id: 'r1' } });
    expect(await automatic).toBeNull();
    jest.restoreAllMocks();
    expect(await storage.getPlacementAction('a1')).toBeNull();
  });

  it('refuses an Auto action made while a rollback on another source is still being created', async () => {
    const held = await holdAfterInsert(storage, 'r1');
    const rollback = storage.createPlacementAction(
      action('r1', { kind: 'rollback', state: 'approved', sourceShardId: 'n7' }),
      [],
    );
    await held?.inserted;
    const automatic = storage.createPlacementActionIfNoneOpen(
      auto('a1', { sourceShardId: 'n1' }),
      [],
      ALONE,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    held?.release();

    expect(await rollback).toMatchObject({ id: 'r1' });
    expect(await automatic).toBeNull();
    jest.restoreAllMocks();
    expect(await storage.getPlacementAction('a1')).toBeNull();
  });

  it('refuses an Auto action while an approved Approve action of its connection is open', async () => {
    await storage.createPlacementAction(
      action('p1', { state: 'approved', sourceShardId: 'n7' }),
      [],
    );

    expect(
      await storage.createPlacementActionIfNoneOpen(auto('a1', { sourceShardId: 'n1' }), [], ALONE),
    ).toBeNull();
  });

  it('creates an Auto action beside a proposal of its connection on another source', async () => {
    await storage.createPlacementAction(action('p1', { sourceShardId: 'n7' }), []);

    expect(
      await storage.createPlacementActionIfNoneOpen(auto('a1', { sourceShardId: 'n1' }), [], ALONE),
    ).toMatchObject({ id: 'a1' });
  });

  it('never prunes an action waiting on an abort', async () => {
    await waitOnAbort('a1', ['n1']);

    expect(await storage.prunePlacementActions(Number.MAX_SAFE_INTEGER)).toBe(0);
    expect(await stateOf('a1')).toBe('aborted_pending');
  });

  it('frees the locks of ended and missing actions only', async () => {
    await approved('open', ['n1']);
    await start('open');
    await storage.createPlacementAction(action('ended', { state: 'failed', endedAt: 5 }), []);
    await plantLock(storage, 'n2', 'ended');
    await plantLock(storage, 'n3', 'gone');
    await plantLock(storage, 'n4', 'gone');

    expect(await storage.freeOrphanedPlacementLocks()).toBe(3);
    await approved('next', ['n2', 'n3', 'n4']);
    await approved('blocked', ['n1']);
    expect(await start('next')).toMatchObject({ state: 'running' });
    expect(await start('blocked')).toBeNull();
  });

  it('leaves the locks of generic actions alone, and generic cleanup leaves its locks alone', async () => {
    await approved('open', ['n1']);
    await start('open');
    await plantLock(storage, 'n2', 'act:generic');

    expect(await storage.freeOrphanedPlacementLocks()).toBe(0);
    expect(await storage.getNodeLockHolders(['n1', 'n2'])).toEqual({ n1: 'open', n2: 'act:generic' });
    expect(await storage.freeOrphanedActionLocks()).toBe(1);
    expect(await storage.getNodeLockHolders(['n1', 'n2'])).toEqual({ n1: 'open' });
  });

  it.each(['running', 'verifying', 'rolling_back', 'aborted_pending'] as const)(
    'refuses to create an action already %s, storing nothing',
    async (state) => {
      await expect(storage.createPlacementAction(action('a1', { state }), [])).rejects.toThrow(
        /a1/,
      );
      expect(await storage.getPlacementAction('a1')).toBeNull();
    },
  );

  it('refuses to start an action with no nodes to lock, so it never runs unlocked', async () => {
    await approved('a1', []);
    await approved('a2', []);

    expect(await start('a1')).toBeNull();
    expect(await stateOf('a1')).toBe('approved');
    expect(await start('a2')).toBeNull();
  });

  it('answers a start that loses the lock race to the database with null, keeping it approved', async () => {
    await approved('a1', ['n1']);
    const busy = storage instanceof PostgresAdapter ? '40P01' : 'SQLITE_BUSY';
    if (!(await failStatement(storage, 'INSERT INTO placement_locks', busy))) return;

    expect(await start('a1')).toBeNull();
    jest.restoreAllMocks();
    expect(await stateOf('a1')).toBe('approved');
  });

  it('throws when the database fails any move other than a start', async () => {
    await approved('a1', ['n1']);
    await start('a1');
    const busy = storage instanceof PostgresAdapter ? '40P01' : 'SQLITE_BUSY';
    if (!(await failStatement(storage, 'placement_locks', busy))) return;

    await expect(
      storage.transitionPlacementAction('a1', ['running'], { state: 'failed', endedAt: 9 }),
    ).rejects.toMatchObject({ code: busy });
    jest.restoreAllMocks();
    expect(await stateOf('a1')).toBe('running');
  });

  const rollingBack = async (id: string, clusterNodes: string[]) => {
    await approved(id, clusterNodes);
    await start(id);
    await storage.transitionPlacementAction(id, ['running'], { state: 'verifying' });
    await storage.transitionPlacementAction(id, ['verifying'], { state: 'rolling_back' });
  };
  const rollback = (id: string, of: string, clusterNodes: string[]) =>
    storage.createPlacementAction(
      action(id, { kind: 'rollback', state: 'approved', rollbackOf: of, clusterNodes }),
      [],
    );

  it('hands the locks of the action being rolled back to its rollback as it starts', async () => {
    await rollingBack('x', ['n1', 'n2']);
    await rollback('r', 'x', ['n2', 'n1', 'n3']);
    await approved('other', ['n1']);

    expect(await start('r')).toMatchObject({ state: 'running' });
    expect(await stateOf('x')).toBe('rolling_back');
    expect(await start('other')).toBeNull();
    expect(await storage.freeOrphanedPlacementLocks()).toBe(0);
  });

  it.each(['running', 'verifying'] as const)(
    'gives a rollback none of the locks of the action it rolls back while that is still %s',
    async (state) => {
      await approved('x', ['n1', 'n2']);
      await start('x');
      if (state === 'verifying') {
        await storage.transitionPlacementAction('x', ['running'], { state: 'verifying' });
      }
      await rollback('r', 'x', ['n1', 'n2']);

      expect(await start('r')).toBeNull();
      expect(await stateOf('r')).toBe('approved');
      await approved('other', ['n2']);
      expect(await start('other')).toBeNull();

      await storage.transitionPlacementAction('x', [state], { state: 'failed', endedAt: 9 });
      expect(await start('r')).toMatchObject({ state: 'running' });
    },
  );

  it('keeps the locks of a rollback when the action it rolls back ends', async () => {
    await rollingBack('x', ['n1', 'n2']);
    await rollback('r', 'x', ['n1', 'n2']);
    await start('r');
    await approved('other', ['n2']);

    await storage.transitionPlacementAction('x', ['rolling_back'], {
      state: 'rolled_back',
      endedAt: 9,
    });
    expect(await start('other')).toBeNull();

    await storage.transitionPlacementAction('r', ['running'], { state: 'succeeded', endedAt: 10 });
    expect(await start('other')).toMatchObject({ state: 'running' });
  });

  it('hands the locks back to the action being rolled back when its rollback ends first', async () => {
    await rollingBack('x', ['n1', 'n2']);
    await rollback('r', 'x', ['n2', 'n1', 'n3']);
    await start('r');
    await approved('onX', ['n1']);
    await approved('onR', ['n3']);

    await storage.transitionPlacementAction('r', ['running'], { state: 'succeeded', endedAt: 9 });

    expect(await start('onX')).toBeNull();
    expect(await start('onR')).toMatchObject({ state: 'running' });
    expect(await storage.freeOrphanedPlacementLocks()).toBe(0);
    await storage.transitionPlacementAction('x', ['rolling_back'], {
      state: 'rolled_back',
      endedAt: 10,
    });
    expect(await start('onX')).toMatchObject({ state: 'running' });
  });

  it('hands the locks back to the action being rolled back when it waits on an abort as its rollback ends', async () => {
    await rollingBack('x', ['n1', 'n2']);
    await rollback('r', 'x', ['n1', 'n2']);
    await start('r');
    await storage.transitionPlacementAction('x', ['rolling_back'], { state: 'aborted_pending' });
    await approved('other', ['n1']);

    await storage.transitionPlacementAction('r', ['running'], { state: 'succeeded', endedAt: 9 });

    expect(await start('other')).toBeNull();
    await storage.transitionPlacementAction('x', ['aborted_pending'], {
      state: 'aborted',
      endedAt: 10,
    });
    expect(await start('other')).toMatchObject({ state: 'running' });
  });

  it('hands the locks of an action being rolled back to its rollback only', async () => {
    await rollingBack('x', ['n1']);
    await storage.createPlacementAction(
      action('spread', { state: 'approved', rollbackOf: 'x', clusterNodes: ['n1'] }),
      [],
    );

    expect(await start('spread')).toBeNull();
    expect(await stateOf('spread')).toBe('approved');
    await rollback('r', 'x', ['n1']);
    expect(await start('r')).toMatchObject({ state: 'running' });
  });

  it('takes no locks of another action for a rollback of a different one', async () => {
    await rollingBack('x', ['n1']);
    await approved('y', ['n2']);
    await start('y');
    await rollback('r', 'x', ['n1', 'n2']);

    expect(await start('r')).toBeNull();
    expect(await stateOf('r')).toBe('approved');
    await approved('other', ['n1']);
    expect(await start('other')).toBeNull();
    await storage.transitionPlacementAction('x', ['rolling_back'], {
      state: 'rolled_back',
      endedAt: 9,
    });
    expect(await start('other')).toMatchObject({ state: 'running' });
  });

  it('refuses a step of another action, storing nothing', async () => {
    await expect(
      storage.createPlacementAction(action('a1'), [step('a1', 0), step('a2', 1)]),
    ).rejects.toThrow('Placement step 1 belongs to action a2, not a1');

    expect(await storage.getPlacementAction('a1')).toBeNull();
    expect(await storage.getPlacementAction('a2')).toBeNull();
  });

  it.each([
    ['from', { sourceNodeId: 'n9' }],
    ['to', { targetNodeId: 'n9' }],
  ])('refuses a step %s a node the action does not lock, storing nothing', async (_label, ends) => {
    await expect(
      storage.createPlacementAction(action('a1', { clusterNodes: ['n1', 'n2', 'n3'] }), [
        step('a1', 0),
        step('a1', 1, ends),
      ]),
    ).rejects.toThrow(
      'Placement step 1 of action a1 moves through n9, which the action does not lock',
    );

    expect(await storage.getPlacementAction('a1')).toBeNull();
  });

  it('refuses two steps with one index, storing nothing', async () => {
    await expect(
      storage.createPlacementAction(action('a1'), [step('a1', 0), step('a1', 0)]),
    ).rejects.toThrow('Placement action a1 has step 0 twice');

    expect(await storage.getPlacementAction('a1')).toBeNull();
  });

  it('updates a step from a state it is in, or without a check', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0), step('a1', 1)]);

    expect(
      await storage.updatePlacementStep('a1', 0, ['sending'], { state: 'running' }),
    ).toBeNull();
    const sending = await storage.updatePlacementStep('a1', 0, ['planned'], {
      state: 'sending',
      sendingAt: 10,
      jobsBefore: ['old-job'],
    });
    expect(sending).toEqual({
      ...step('a1', 0),
      state: 'sending',
      sendingAt: 10,
      jobsBefore: ['old-job'],
    });

    const cancelled = await storage.updatePlacementStep('a1', 0, null, {
      cancelRequestedAt: 11,
      job: { jobName: 'job-1', state: 'running', phase: 'copy' },
    });
    expect(cancelled).toMatchObject({
      state: 'sending',
      cancelRequestedAt: 11,
      job: { jobName: 'job-1', state: 'running', phase: 'copy' },
    });
    expect((await storage.getPlacementAction('a1'))?.steps).toEqual([cancelled, step('a1', 1)]);
    expect(await storage.updatePlacementStep('a1', 5, null, { keysMoved: 1 })).toBeNull();
  });

  it('stores the export buffer fields of a step job and reads them back equal', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0, { state: 'running' })]);
    const job = {
      jobName: 'job-1',
      state: 'failed',
      phase: 'snapshotting',
      message: 'Connection lost to target.',
      exportPeakBytes: 123_456_789,
      exportDisconnectsBefore: 4,
      exportDisconnectsAfter: 5,
      exportFailureSeenAt: 1_700_000_001_000,
      snapshotStartAfter: 1_699_999_958_000,
      snapshotStartedAt: 1_699_999_958_000,
      snapshotEndedAt: 1_700_000_000_000,
      snapshotMs: 42_000,
      exportOverrun: {
        evidence: 'counter' as const,
        hardBytes: 268_435_456,
        peakBytes: null,
      },
    };

    await storage.updatePlacementStep('a1', 0, ['running'], { state: 'failed', job });

    expect((await storage.getPlacementAction('a1'))?.steps[0].job).toEqual(job);
  });

  it('stores an untimed snapshot and an unconfirmed overrun of a step job', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0, { state: 'running' })]);
    const job = {
      jobName: 'job-1',
      state: 'failed',
      snapshotUntimed: true as const,
      exportOverrun: {
        evidence: 'unconfirmed' as const,
        hardBytes: 268_435_456,
        softBytes: 67_108_864,
        softSeconds: 60,
        peakBytes: 1_048_576,
      },
    };

    await storage.updatePlacementStep('a1', 0, ['running'], { state: 'failed', job });

    expect((await storage.getPlacementAction('a1'))?.steps[0].job).toEqual(job);
  });

  it('stores when a cancel of a step may have been sent', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0, { state: 'running' })]);

    expect(
      await storage.updatePlacementStep('a1', 0, ['running'], { cancelMaybeSentAt: 12 }),
    ).toMatchObject({ cancelMaybeSentAt: 12, cancelAcceptedAt: null });
    expect((await storage.getPlacementAction('a1'))?.steps[0].cancelMaybeSentAt).toBe(12);
  });

  it('claims a planned step once, ordering each claim after the claims written before it', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0), step('a1', 1)]);
    await storage.createPlacementAction(action('b1'), [step('b1', 0)]);

    const first = await storage.claimPlacementStep('a1', 0, { jobsBefore: ['old'], sendingAt: 10 });
    expect(first).toEqual({
      ...step('a1', 0),
      state: 'sending',
      sendingAt: 10,
      jobsBefore: ['old'],
      claimOrder: expect.any(Number),
    });
    expect(
      await storage.claimPlacementStep('a1', 0, { jobsBefore: null, sendingAt: 11 }),
    ).toBeNull();
    const second = await storage.claimPlacementStep('b1', 0, { jobsBefore: null, sendingAt: 5 });
    const third = await storage.claimPlacementStep('a1', 1, { jobsBefore: null, sendingAt: 5 });

    expect(second?.claimOrder).toBeGreaterThan(first?.claimOrder ?? Infinity);
    expect(third?.claimOrder).toBeGreaterThan(second?.claimOrder ?? Infinity);
    const since = await storage.placementStepsSince('conn-a', 0);
    expect(since.find((each) => each.actionId === 'b1')?.claimOrder).toBe(second?.claimOrder);
  });

  it('claims an Auto step only while its connection is not stored in another mode', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0), step('a1', 1)]);
    const auto = { jobsBefore: null, sendingAt: 10, requireAuto: true };
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'auto', updatedAt: 1 });

    const first = await storage.claimPlacementStep('a1', 0, auto);
    expect(first).toMatchObject({ state: 'sending', sendingAt: 10 });
    expect(first).not.toHaveProperty('requireAuto');
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'approve', updatedAt: 2 });

    expect(await storage.claimPlacementStep('a1', 1, auto)).toBeNull();
    expect(
      await storage.claimPlacementStep('a1', 1, { jobsBefore: null, sendingAt: 11 }),
    ).toMatchObject({ state: 'sending', sendingAt: 11 });
  });

  it('updates a claimed step only while it holds the claim it was read with', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0)]);
    const first = await storage.claimPlacementStep('a1', 0, { jobsBefore: null, sendingAt: 10 });
    await storage.updatePlacementStep('a1', 0, ['sending'], { state: 'planned', sendingAt: null });
    const again = await storage.claimPlacementStep('a1', 0, { jobsBefore: null, sendingAt: 20 });
    expect(again?.claimOrder).toBeGreaterThan(first?.claimOrder ?? Infinity);

    expect(
      await storage.updatePlacementStep(
        'a1',
        0,
        ['sending'],
        { state: 'failed' },
        { claimOrder: first?.claimOrder ?? null, sendingAt: 10 },
      ),
    ).toBeNull();
    expect(
      await storage.updatePlacementStep(
        'a1',
        0,
        ['sending'],
        { state: 'running' },
        { claimOrder: again?.claimOrder ?? null, sendingAt: 20 },
      ),
    ).toMatchObject({ state: 'running', claimOrder: again?.claimOrder });
    expect(
      await storage.updatePlacementStep(
        'a1',
        0,
        ['running'],
        { state: 'done' },
        { claimOrder: null, sendingAt: 20 },
      ),
    ).toBeNull();
  });

  it('gives claims made together distinct orders', async () => {
    await storage.createPlacementAction(
      action('a1'),
      [0, 1, 2, 3, 4].map((index) => step('a1', index)),
    );

    const claims = await Promise.all(
      [0, 1, 2, 3, 4].map((index) =>
        storage.claimPlacementStep('a1', index, { jobsBefore: null, sendingAt: 10 }),
      ),
    );

    expect(new Set(claims.map((each) => each?.claimOrder)).size).toBe(5);
  });

  it('lists the open actions of every connection', async () => {
    const states: PlacementActionState[] = [
      'proposed',
      'approved',
      'succeeded',
      'approved',
      'rejected',
    ];
    for (const [index, state] of states.entries()) {
      await storage.createPlacementAction(
        action(`a${index}`, { state, connectionId: index % 2 ? 'conn-b' : 'conn-a' }),
        [],
      );
    }
    await storage.transitionPlacementAction('a3', ['approved'], { state: 'running' });
    const open = await storage.listOpenPlacementActions();
    expect(open.map((each) => each.id).sort()).toEqual(['a0', 'a1', 'a3']);
  });

  it('lists the open actions oldest first', async () => {
    for (const [id, createdAt] of [
      ['late', 300],
      ['early', 100],
      ['mid', 200],
    ] as const) {
      await storage.createPlacementAction(action(id, { createdAt }), []);
    }
    const open = await storage.listOpenPlacementActions();
    expect(open.map((each) => each.id)).toEqual(['early', 'mid', 'late']);
  });

  it('pages the actions of one connection, newest first', async () => {
    for (let index = 0; index < 5; index++) {
      await storage.createPlacementAction(
        action(`a${index}`, { createdAt: 100 + index, state: index === 2 ? 'failed' : 'proposed' }),
        [],
      );
    }
    await storage.createPlacementAction(
      action('other', { connectionId: 'conn-b', createdAt: 200 }),
      [],
    );

    const first = await storage.listPlacementActions('conn-a', { limit: 2 });
    expect(first.items.map((each) => each.id)).toEqual(['a4', 'a3']);
    expect(first.nextCursor).not.toBeNull();
    const second = await storage.listPlacementActions('conn-a', {
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((each) => each.id)).toEqual(['a2', 'a1']);
    const last = await storage.listPlacementActions('conn-a', {
      limit: 2,
      cursor: second.nextCursor!,
    });
    expect(last).toEqual({ items: [expect.objectContaining({ id: 'a0' })], nextCursor: null });

    const filtered = await storage.listPlacementActions('conn-a', {
      states: ['proposed'],
      from: 101,
      to: 103,
    });
    expect(filtered.items.map((each) => each.id)).toEqual(['a3', 'a1']);
  });

  it('lists the actions verified since a time, whenever they were created', async () => {
    await storage.createPlacementAction(
      action('old', { state: 'ineffective', createdAt: 100, verifiedAt: 500 }),
      [],
    );
    await storage.createPlacementAction(
      action('early', { state: 'ineffective', createdAt: 300, verifiedAt: 350 }),
      [],
    );
    await storage.createPlacementAction(action('unverified', { createdAt: 400 }), []);

    const page = await storage.listPlacementActions('conn-a', { verifiedFrom: 400 });

    expect(page.items.map((each) => each.id)).toEqual(['old']);
  });

  it('lists the actions that ended since a time, whenever they were created', async () => {
    await storage.createPlacementAction(
      action('old', { state: 'succeeded', createdAt: 100, endedAt: 500 }),
      [],
    );
    await storage.createPlacementAction(
      action('early', { state: 'expired', createdAt: 300, endedAt: 350 }),
      [],
    );
    await storage.createPlacementAction(
      action('edge', { state: 'rolled_back', createdAt: 350, endedAt: 400 }),
      [],
    );
    await storage.createPlacementAction(action('open', { createdAt: 450 }), []);

    const page = await storage.listPlacementActions('conn-a', { endedFrom: 400 });

    expect(page.items.map((each) => each.id)).toEqual(['edge', 'old']);
  });

  it('lists the actions still open or ended since a time, whenever they were created', async () => {
    await storage.createPlacementAction(
      action('old', { state: 'succeeded', createdAt: 100, endedAt: 500 }),
      [],
    );
    await storage.createPlacementAction(
      action('ended', { state: 'failed', createdAt: 300, endedAt: 350 }),
      [],
    );
    await storage.createPlacementAction(action('open', { state: 'approved', createdAt: 200 }), []);

    const page = await storage.listPlacementActions('conn-a', { openOrEndedFrom: 400 });

    expect(page.items.map((each) => each.id)).toEqual(['open', 'old']);
  });

  it('lists only the actions that started when asked to', async () => {
    await storage.createPlacementAction(action('never', { state: 'expired', createdAt: 300 }), []);
    await storage.createPlacementAction(
      action('started', { state: 'expired', createdAt: 200, startedAt: 210 }),
      [],
    );
    await storage.createPlacementAction(
      action('failed', { state: 'failed', createdAt: 100, startedAt: 110 }),
      [],
    );

    const page = await storage.listPlacementActions('conn-a', { startedOnly: true });

    expect(page.items.map((each) => each.id)).toEqual(['started', 'failed']);
  });

  it.each([
    ['not base64url', 'zzz!'],
    ['without an id', Buffer.from('100:').toString('base64url')],
    ['with a time that is not a whole number', Buffer.from('x:a1').toString('base64url')],
  ])('refuses a cursor %s', async (_label, cursor) => {
    const listing = storage.listPlacementActions('conn-a', { cursor });

    await expect(listing).rejects.toBeInstanceOf(PlacementCursorInvalid);
    await expect(listing).rejects.toThrow(INVALID_CURSOR_MESSAGE);
  });

  it('pages with the cursor the activity log uses', async () => {
    for (const id of ['a0', 'a1']) {
      await storage.createPlacementAction(action(id, { createdAt: 100 }), []);
    }

    const first = await storage.listPlacementActions('conn-a', { limit: 1 });

    expect(first.nextCursor).toBe(encodeKeysetCursor(100, 'a1'));
    expect(
      (
        await storage.listPlacementActions('conn-a', { cursor: encodeKeysetCursor(100, 'a1') })
      ).items.map((each) => each.id),
    ).toEqual(['a0']);
  });

  it('pages actions created in the same millisecond without skipping one', async () => {
    for (const id of ['x', 'y', 'z']) {
      await storage.createPlacementAction(action(id, { createdAt: 100 }), []);
    }
    const first = await storage.listPlacementActions('conn-a', { limit: 2 });
    const second = await storage.listPlacementActions('conn-a', {
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect([...first.items, ...second.items].map((each) => each.id).sort()).toEqual([
      'x',
      'y',
      'z',
    ]);
  });

  it('reads the steps sent, still open or ended since a time, for one connection', async () => {
    await storage.createPlacementAction(action('a1'), [
      step('a1', 0, { state: 'sending', sendingAt: 500 }),
      step('a1', 1, { state: 'done', sendingAt: 100, endedAt: 600 }),
      step('a1', 2, { state: 'done', sendingAt: 100, endedAt: 300 }),
      step('a1', 3, { state: 'failed', sendingAt: 100, endedAt: 700 }),
      step('a1', 4),
      step('a1', 5, { state: 'running', sendingAt: 100 }),
      step('a1', 6, { state: 'cancelled', endedAt: 800 }),
    ]);
    await storage.createPlacementAction(action('b1', { connectionId: 'conn-b' }), [
      step('b1', 0, { state: 'sending', sendingAt: 900 }),
    ]);

    const since = await storage.placementStepsSince('conn-a', 400);
    expect(since.map((each) => each.index).sort()).toEqual([0, 1, 3, 5]);
    expect(since.find((each) => each.index === 5)).toEqual({
      ...step('a1', 5, { state: 'running', sendingAt: 100 }),
      sourceShardId: 'n1',
    });
  });

  it('reads the steps since a time in action and step order', async () => {
    await storage.createPlacementAction(action('z1'), [
      step('z1', 0, { state: 'sending', sendingAt: 500 }),
      step('z1', 1, { state: 'sending', sendingAt: 500 }),
    ]);
    await storage.createPlacementAction(action('a1'), [
      step('a1', 0, { state: 'sending', sendingAt: 500 }),
    ]);
    const since = await storage.placementStepsSince('conn-a', 400);
    expect(since.map((each) => `${each.actionId}:${each.index}`)).toEqual(['a1:0', 'z1:0', 'z1:1']);
  });

  it('counts the sent steps of ended actions in the hourly jobs, as replaced runs were', async () => {
    const hourAgo = 10_000;
    await storage.createPlacementAction(
      action('replaced', { state: 'failed', startedAt: hourAgo + 100, endedAt: hourAgo + 400 }),
      [
        step('replaced', 0, { state: 'done', sendingAt: hourAgo + 100, endedAt: hourAgo + 300 }),
        step('replaced', 1, { state: 'failed', sendingAt: hourAgo + 200, endedAt: hourAgo + 400 }),
        step('replaced', 2, { state: 'cancelled', endedAt: hourAgo + 400 }),
      ],
    );
    await storage.createPlacementAction(
      action('active', { state: 'approved', startedAt: hourAgo + 500 }),
      [step('active', 0, { state: 'running', sendingAt: hourAgo + 500 }), step('active', 1)],
    );
    await storage.createPlacementAction(
      action('older', { state: 'succeeded', startedAt: hourAgo - 900, endedAt: hourAgo - 100 }),
      [step('older', 0, { state: 'done', sendingAt: hourAgo - 900, endedAt: hourAgo - 100 })],
    );

    const steps = await storage.placementStepsSince('conn-a', hourAgo);
    const jobsUsed = steps.filter((each) => (each.sendingAt ?? -1) >= hourAgo).length;
    expect(jobsUsed).toBe(3);
    expect([...new Set(steps.flatMap((each) => [each.sourceShardId, each.targetShardId]))]).toEqual(
      ['n1', 'shard-2', 'shard-3'],
    );
  });

  it('answers a transition and a step update with the row it wrote', async () => {
    await storage.createPlacementAction(action('a1'), [step('a1', 0)]);

    const moved = await storage.transitionPlacementAction('a1', ['proposed'], {
      state: 'approved',
      approvedAt: 2_000,
    });
    expect(moved).toEqual(action('a1', { state: 'approved', approvedAt: 2_000 }));
    const sent = await storage.updatePlacementStep('a1', 0, ['planned'], {
      state: 'sending',
      sendingAt: 2_100,
    });
    expect(sent).toEqual(step('a1', 0, { state: 'sending', sendingAt: 2_100 }));
    expect(await storage.updatePlacementStep('a1', 0, null, {})).toEqual(sent);
  });

  it('answers a create, a transition and a step update from the write, with no read after it', async () => {
    const statements = await statementsOf(storage);
    const read = jest.spyOn(storage, 'getPlacementAction');

    await storage.createPlacementAction(action('a1'), [step('a1', 0)]);
    await storage.transitionPlacementAction('a1', ['proposed'], { state: 'approved' });
    await storage.updatePlacementStep('a1', 0, ['planned'], { state: 'sending', sendingAt: 1 });

    expect(read).not.toHaveBeenCalled();
    expect(
      statements().filter(
        (sql) => /^\s*SELECT\b/i.test(sql) && !sql.includes('pg_advisory_xact_lock'),
      ),
    ).toEqual([]);
    expect(statements().some((sql) => sql.includes('RETURNING'))).toBe(_name !== 'memory');
  });

  it('leaves a field alone when a patch sets it to undefined', async () => {
    await storage.createPlacementAction(action('a1', { message: 'kept' }), [
      step('a1', 0, { job: { state: 'running' } }),
    ]);

    const moved = await storage.transitionPlacementAction('a1', ['proposed'], {
      state: 'approved',
      message: undefined,
    });
    const updated = await storage.updatePlacementStep('a1', 0, null, {
      job: undefined,
      keysMoved: 4,
    });

    expect(moved?.message).toBe('kept');
    expect(updated).toMatchObject({ job: { state: 'running' }, keysMoved: 4 });
    expect((await storage.getPlacementAction('a1'))?.action.message).toBe('kept');
  });

  it('stamps the end of an action that moves into a terminal state without one', async () => {
    await storage.createPlacementAction(action('a1'), []);
    const before = Date.now();

    const ended = await storage.transitionPlacementAction('a1', ['proposed'], {
      state: 'rejected',
    });

    expect(ended?.endedAt).toBeGreaterThanOrEqual(before);
    expect(ended?.endedAt).toBeLessThanOrEqual(Date.now());
    expect((await storage.getPlacementAction('a1'))?.action.endedAt).toBe(ended?.endedAt);
    expect(await storage.prunePlacementActions(Date.now() + 1)).toBe(1);
  });

  it.each(['rejected', 'expired'] as const)(
    'stamps the end of an action created already %s, so it can be pruned',
    async (state) => {
      const before = Date.now();

      const created = await storage.createPlacementAction(action('a1', { state }), []);

      expect(created.endedAt).toBeGreaterThanOrEqual(before);
      expect(created.endedAt).toBeLessThanOrEqual(Date.now());
      expect((await storage.getPlacementAction('a1'))?.action.endedAt).toBe(created.endedAt);
      expect(await storage.prunePlacementActions(Date.now() + 1)).toBe(1);
    },
  );

  it('keeps the end an ended action is created with, and stamps none on an open one', async () => {
    expect(
      (await storage.createPlacementAction(action('a1', { state: 'failed', endedAt: 7 }), []))
        .endedAt,
    ).toBe(7);
    expect((await storage.createPlacementAction(action('a2'), [])).endedAt).toBeNull();
  });

  it('keeps the end a terminal move gives, and stamps none on an open move', async () => {
    await storage.createPlacementAction(action('a1'), []);

    expect(
      await storage.transitionPlacementAction('a1', ['proposed'], { state: 'approved' }),
    ).toMatchObject({ endedAt: null });
    expect(
      await storage.transitionPlacementAction('a1', ['approved'], { state: 'expired', endedAt: 7 }),
    ).toMatchObject({ endedAt: 7 });
  });

  it('keeps the first end of an ended action written again', async () => {
    await storage.createPlacementAction(action('a1', { state: 'approved' }), []);
    await storage.createPlacementAction(action('a2', { state: 'succeeded', endedAt: 7 }), []);
    await storage.transitionPlacementAction('a1', ['approved'], { state: 'failed' });
    const firstEnd = (await storage.getPlacementAction('a1'))?.action.endedAt;
    jest.spyOn(Date, 'now').mockReturnValue(firstEnd! + 60_000);

    expect(
      await storage.transitionPlacementAction('a1', ['failed'], { state: 'failed', message: 'x' }),
    ).toMatchObject({ endedAt: firstEnd, message: 'x' });
    expect(
      await storage.transitionPlacementAction('a2', ['succeeded'], {
        state: 'succeeded',
        rolledBackBy: 'r',
      }),
    ).toMatchObject({ endedAt: 7, rolledBackBy: 'r' });
    expect((await storage.getPlacementAction('a2'))?.action.endedAt).toBe(7);
    expect(
      await storage.transitionPlacementAction('a2', ['succeeded'], {
        state: 'succeeded',
        endedAt: 8,
      }),
    ).toMatchObject({ endedAt: 8 });
  });

  it('prunes ended actions with their steps, keeping open and recent ones', async () => {
    await storage.createPlacementAction(action('old', { state: 'succeeded', endedAt: 100 }), [
      step('old', 0, { state: 'done', sendingAt: 50, endedAt: 90 }),
    ]);
    await storage.createPlacementAction(action('open', { state: 'approved', createdAt: 10 }), [
      step('open', 0, { state: 'sending', sendingAt: 20 }),
    ]);
    await storage.createPlacementAction(action('recent', { state: 'failed', endedAt: 900 }), []);

    expect(await storage.prunePlacementActions(500)).toBe(1);
    expect(await storage.getPlacementAction('old')).toBeNull();
    expect(await storage.getPlacementAction('open')).not.toBeNull();
    expect(await storage.getPlacementAction('recent')).not.toBeNull();
    expect(await storage.placementStepsSince('conn-a', 0)).toEqual([
      expect.objectContaining({ actionId: 'open' }),
    ]);
    await storage.createPlacementAction(action('old'), []);
    expect((await storage.getPlacementAction('old'))?.steps).toEqual([]);
  });
});

type RawDatabase = { exec: (sql: string) => unknown; close: () => unknown };

const rawLibsql = async (file: string): Promise<RawDatabase> => {
  const imported = (await import('libsql')) as unknown as {
    default: new (file: string) => RawDatabase;
  };
  return new imported.default(file);
};

describe.each([
  [
    'sqlite',
    (file: string) => new SqliteAdapter({ filepath: file }),
    async (file: string): Promise<RawDatabase> => new (await loadBetterSqlite3())(file),
  ],
  ['libsql', (file: string) => new SqliteAdapter({ url: `file:${file}` }), rawLibsql],
])('%s placement proposal write lock', (_name, open, connect) => {
  afterEach(() => jest.restoreAllMocks());

  it('takes the write lock before it reads whether the source has an open action', async () => {
    const file = tempDbPath();
    const storage = open(file) as unknown as StoragePort;
    await storage.initialize();
    const other = await connect(file);
    other.exec('PRAGMA busy_timeout = 0');
    const db = (storage as unknown as { db: { prepare: (sql: string) => unknown } }).db;
    const prepare = db.prepare.bind(db);
    const otherCouldWrite: boolean[] = [];
    jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('SELECT 1 FROM placement_actions')) {
        try {
          other.exec('BEGIN IMMEDIATE');
          other.exec('ROLLBACK');
          otherCouldWrite.push(true);
        } catch {
          otherCouldWrite.push(false);
        }
      }
      return prepare(sql);
    });
    try {
      expect(await storage.createPlacementActionIfNoneOpen(action('p1'), [])).toMatchObject({
        id: 'p1',
      });
      expect(otherCouldWrite).toEqual([false]);
    } finally {
      other.close();
      await storage.close();
    }
  });
});

describe.each([
  [
    'sqlite',
    (file: string) => new SqliteAdapter({ filepath: file }),
    async (file: string): Promise<RawDatabase> => new (await loadBetterSqlite3())(file),
  ],
  ['libsql', (file: string) => new SqliteAdapter({ url: `file:${file}` }), rawLibsql],
])('%s placement actions stored before proposals had an owner', (_name, open, connect) => {
  it('adds the owner column and reads the old rows without one', async () => {
    const file = tempDbPath();
    const first = open(file) as unknown as StoragePort;
    await first.initialize();
    await first.createPlacementAction(action('old'), []);
    await first.close();
    const raw = await connect(file);
    raw.exec('ALTER TABLE placement_actions DROP COLUMN proposed_by');
    raw.close();

    const storage = open(file) as unknown as StoragePort;
    await storage.initialize();
    try {
      expect((await storage.getPlacementAction('old'))?.action.proposedBy).toBeNull();
      await storage.createPlacementAction(action('new'), []);
      expect((await storage.getPlacementAction('new'))?.action.proposedBy).toBe('monitor-1');
    } finally {
      await storage.close();
    }
  });
});

describe('sqlite placement steps from before the guard cancel was stored', () => {
  it('adds the column and stores when a cancel may have been sent', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.createPlacementAction(action('a1'), [step('a1', 0, { state: 'running' })]);
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.exec('ALTER TABLE placement_steps DROP COLUMN cancel_maybe_sent_at');
    raw.close();

    const upgraded = new SqliteAdapter({ filepath });
    await upgraded.initialize();
    expect((await upgraded.getPlacementAction('a1'))?.steps[0].cancelMaybeSentAt).toBeNull();
    await upgraded.updatePlacementStep('a1', 0, null, { cancelMaybeSentAt: 12 });
    expect((await upgraded.getPlacementAction('a1'))?.steps[0].cancelMaybeSentAt).toBe(12);
    await upgraded.close();
  });
});
