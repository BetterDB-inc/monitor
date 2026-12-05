import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  type DatabaseConnectionConfig,
  type PlacementSettings,
} from '@betterdb/shared';
import { SqliteAdapter } from '../sqlite.adapter';
import { PostgresAdapter } from '../postgres.adapter';
import { adapters } from './anomaly-storage-adapters';
import { MemoryAdapter } from '../memory.adapter';
import { loadBetterSqlite3 } from '../better-sqlite3-driver';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-policy-'));
  tempDirs.push(dir);
  return path.join(dir, 'db.sqlite');
}

function connection(id: string): DatabaseConnectionConfig {
  return { id, name: id, host: '10.0.0.1', port: 7001, isDefault: false, createdAt: 1 };
}

function stored(
  connectionId: string,
  mode: string,
  updatedAt: number,
  settings = DEFAULT_PLACEMENT_SETTINGS,
  version = 0,
) {
  return { connectionId, mode, settings, version, updatedAt };
}

const tighter: PlacementSettings = {
  ...DEFAULT_PLACEMENT_SETTINGS,
  sustainMinutes: 45,
  excludedSlots: [7],
};

function member(id: string, seedId: string): DatabaseConnectionConfig {
  return {
    ...connection(id),
    membership: { seedId, nodeId: `node-${id}`, origin: 'auto', source: 'cluster', role: 'primary' },
  };
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  [
    'memory',
    async () => {
      const storage = new MemoryAdapter();
      await storage.initialize();
      return storage as StoragePort;
    },
  ],
  [
    'sqlite',
    async () => {
      const storage = new SqliteAdapter({ filepath: tempDbPath() });
      await storage.initialize();
      return storage as StoragePort;
    },
  ],
  [
    'libsql',
    async () => {
      const storage = new SqliteAdapter({ url: `file:${tempDbPath()}` });
      await storage.initialize();
      return storage as StoragePort;
    },
  ],
])('%s adapter placement policy storage', (_name, make) => {
  let storage: StoragePort;

  beforeEach(async () => {
    storage = await make();
  });
  afterEach(async () => storage.close());

  it('returns null for a connection with no policy', async () => {
    expect(await storage.getPlacementPolicy('conn-a')).toBeNull();
  });

  it('lists every stored policy by connection', async () => {
    expect(await storage.listPlacementPolicies()).toEqual([]);
    await storage.savePlacementMode({ connectionId: 'conn-b', mode: 'observe', updatedAt: 1_500 });
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'recommend' },
      0,
    );

    expect(await storage.listPlacementPolicies()).toEqual([
      stored('conn-a', 'recommend', 3_000, tighter, 1),
      stored('conn-b', 'observe', 1_500),
    ]);
  });

  it('saves and replaces the mode per connection', async () => {
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'recommend',
      updatedAt: 1_000,
    });
    await storage.savePlacementMode({ connectionId: 'conn-b', mode: 'observe', updatedAt: 1_500 });
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'observe', updatedAt: 2_000 });
    expect(await storage.getPlacementPolicy('conn-a')).toEqual(stored('conn-a', 'observe', 2_000));
    expect(await storage.getPlacementPolicy('conn-b')).toEqual(stored('conn-b', 'observe', 1_500));
  });

  it('returns the mode each save replaced, and none for a new policy', async () => {
    expect(
      await storage.savePlacementMode({
        connectionId: 'conn-a',
        mode: 'approve',
        updatedAt: 1_000,
      }),
    ).toEqual({ policy: stored('conn-a', 'approve', 1_000), replacedMode: null });
    expect(
      await storage.savePlacementMode({
        connectionId: 'conn-a',
        mode: 'recommend',
        updatedAt: 2_000,
      }),
    ).toEqual({ policy: stored('conn-a', 'recommend', 2_000), replacedMode: 'approve' });
  });

  it('saves settings only while the Auto opt-in the save names is still stored', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });
    const write = (autoOptInAt: number | null) => ({
      connectionId: 'conn-a',
      settings: tighter,
      updatedAt: 3_000,
      modeIfNew: 'recommend' as const,
      autoOptInAt,
    });

    expect(await storage.savePlacementSettings(write(null), 0)).toBeNull();
    expect(await storage.savePlacementSettings(write(1_000), 0)).toBeNull();
    expect((await storage.getPlacementPolicy('conn-a'))?.version).toBe(0);
    expect((await storage.savePlacementSettings(write(2_000), 0))?.version).toBe(1);

    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'approve',
      updatedAt: 4_000,
      autoOptIn: null,
    });
    expect(await storage.savePlacementSettings(write(2_000), 1)).toBeNull();
    expect((await storage.savePlacementSettings(write(null), 1))?.version).toBe(2);
    expect(await storage.savePlacementSettings(write(null), 0)).toBeNull();
  });

  it('saves settings at the version it read and moves the version on', async () => {
    expect(
      await storage.savePlacementSettings(
        { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'recommend' },
        0,
      ),
    ).toEqual(stored('conn-a', 'recommend', 3_000, tighter, 1));
    expect(await storage.getPlacementPolicy('conn-a')).toEqual(
      stored('conn-a', 'recommend', 3_000, tighter, 1),
    );
  });

  it('refuses settings saved at a version that is no longer stored', async () => {
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'recommend' },
      0,
    );
    expect(
      await storage.savePlacementSettings(
        {
          connectionId: 'conn-a',
          settings: DEFAULT_PLACEMENT_SETTINGS,
          updatedAt: 4_000,
          modeIfNew: 'recommend',
        },
        0,
      ),
    ).toBeNull();
    expect(
      await storage.savePlacementSettings(
        { connectionId: 'conn-b', settings: tighter, updatedAt: 4_000, modeIfNew: 'recommend' },
        2,
      ),
    ).toBeNull();
    expect(await storage.getPlacementPolicy('conn-a')).toEqual(
      stored('conn-a', 'recommend', 3_000, tighter, 1),
    );
    expect(await storage.getPlacementPolicy('conn-b')).toBeNull();
  });

  it('keeps the settings and version when only the mode changes', async () => {
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'observe', updatedAt: 1_000 });
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'recommend' },
      0,
    );
    expect(
      await storage.savePlacementMode({
        connectionId: 'conn-a',
        mode: 'recommend',
        updatedAt: 5_000,
      }),
    ).toEqual({
      policy: stored('conn-a', 'recommend', 5_000, tighter, 1),
      replacedMode: 'observe',
    });
    expect(await storage.getPlacementPolicy('conn-a')).toEqual(
      stored('conn-a', 'recommend', 5_000, tighter, 1),
    );
  });

  it('keeps the stored mode when settings are saved on an existing row', async () => {
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'observe', updatedAt: 1_000 });
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'recommend' },
      0,
    );
    expect((await storage.getPlacementPolicy('conn-a'))?.mode).toBe('observe');
  });

  it('stores a pause on the policy row and keeps the mode, settings and version', async () => {
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'approve' },
      0,
    );

    expect(
      await storage.savePlacementPause({
        connectionId: 'conn-a',
        pausedAt: 4_000,
        updatedAt: 4_000,
        modeIfNew: 'recommend',
      }),
    ).toEqual({
      policy: { ...stored('conn-a', 'approve', 4_000, tighter, 1), pausedAt: 4_000 },
      replacedPausedAt: null,
    });
    expect(await storage.getPlacementPolicy('conn-a')).toEqual({
      ...stored('conn-a', 'approve', 4_000, tighter, 1),
      pausedAt: 4_000,
    });

    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'recommend',
      updatedAt: 5_000,
    });
    expect((await storage.getPlacementPolicy('conn-a'))?.pausedAt).toBe(4_000);

    await storage.savePlacementPause({
      connectionId: 'conn-a',
      pausedAt: null,
      updatedAt: 6_000,
      modeIfNew: 'recommend',
    });
    expect(await storage.getPlacementPolicy('conn-a')).toEqual(
      stored('conn-a', 'recommend', 6_000, tighter, 1),
    );
  });

  it('round-trips the Auto opt-in and clears it with null', async () => {
    const optIn = {
      userId: 'u1',
      email: 'u1@example.com',
      at: 2_000,
      policyVersion: 0,
      host: '10.0.0.1',
      port: 7001,
    };

    expect(
      await storage.savePlacementMode({
        connectionId: 'conn-a',
        mode: 'auto',
        updatedAt: 2_000,
        autoOptIn: optIn,
      }),
    ).toEqual({
      policy: { ...stored('conn-a', 'auto', 2_000), autoOptIn: optIn },
      replacedMode: null,
    });
    expect((await storage.getPlacementPolicy('conn-a'))?.autoOptIn).toEqual(optIn);

    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'approve',
      updatedAt: 3_000,
      autoOptIn: null,
    });
    expect(await storage.getPlacementPolicy('conn-a')).toEqual(stored('conn-a', 'approve', 3_000));
  });

  it('refuses an Auto opt-in read at a policy version that is no longer stored', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 1_000, modeIfNew: 'approve' },
      0,
    );

    expect(
      await storage.savePlacementMode({
        connectionId: 'conn-a',
        mode: 'auto',
        updatedAt: 2_000,
        autoOptIn: optIn,
      }),
    ).toBeNull();
    expect(
      await storage.savePlacementMode({
        connectionId: 'conn-b',
        mode: 'auto',
        updatedAt: 2_000,
        autoOptIn: { ...optIn, policyVersion: 1 },
      }),
    ).toBeNull();

    expect(await storage.getPlacementPolicy('conn-a')).toEqual(
      stored('conn-a', 'approve', 1_000, tighter, 1),
    );
    expect(await storage.getPlacementPolicy('conn-b')).toBeNull();
    expect(
      (
        await storage.savePlacementMode({
          connectionId: 'conn-a',
          mode: 'auto',
          updatedAt: 3_000,
          autoOptIn: { ...optIn, policyVersion: 1 },
        })
      )?.policy.autoOptIn,
    ).toEqual({ ...optIn, policyVersion: 1 });
  });

  it('keeps the Auto opt-in across settings and pause saves and a mode write without it', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });

    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'recommend' },
      0,
    );
    await storage.savePlacementPause({
      connectionId: 'conn-a',
      pausedAt: 4_000,
      updatedAt: 4_000,
      modeIfNew: 'recommend',
    });
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'auto', updatedAt: 5_000 });

    expect((await storage.getPlacementPolicy('conn-a'))?.autoOptIn).toEqual(optIn);
    expect((await storage.listPlacementPolicies())[0].autoOptIn).toEqual(optIn);
  });

  it('drops Auto to Approve once, and only for the opt-in it read', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    const drop = { reason: 'circuit_breaker' as const, detail: 'Two bad moves.', at: 3_000 };
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });

    expect(
      await storage.dropPlacementAuto({ connectionId: 'conn-a', optInAt: 1_999, drop, updatedAt: 3_000 }),
    ).toBeNull();
    expect(
      await storage.dropPlacementAuto({ connectionId: 'conn-a', optInAt: 2_000, drop, updatedAt: 3_000 }),
    ).toEqual({ ...stored('conn-a', 'approve', 3_000), autoDrop: drop });
    expect(
      await storage.dropPlacementAuto({ connectionId: 'conn-a', optInAt: 2_000, drop, updatedAt: 4_000 }),
    ).toBeNull();
    expect(
      await storage.dropPlacementAuto({ connectionId: 'conn-b', optInAt: 2_000, drop, updatedAt: 4_000 }),
    ).toBeNull();
    expect(await storage.getPlacementPolicy('conn-a')).toEqual({
      ...stored('conn-a', 'approve', 3_000),
      autoDrop: drop,
    });
  });

  it('drops Auto only at the settings version the drop names', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    const drop = { reason: 'policy_loosened' as const, detail: 'Looser.', at: 4_000 };
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });
    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 3_000, modeIfNew: 'auto' },
      0,
    );

    expect(
      await storage.dropPlacementAuto({
        connectionId: 'conn-a',
        optInAt: 2_000,
        version: 0,
        drop,
        updatedAt: 4_000,
      }),
    ).toBeNull();
    expect(await storage.getPlacementPolicy('conn-a')).toMatchObject({ mode: 'auto', version: 1 });
    expect(
      await storage.dropPlacementAuto({
        connectionId: 'conn-a',
        optInAt: 2_000,
        version: 1,
        drop,
        updatedAt: 4_000,
      }),
    ).toMatchObject({ mode: 'approve', version: 1, autoDrop: drop });
  });

  it('keeps the last drop across settings and pause saves, and clears it when a mode is picked', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    const drop = { reason: 'unsupported' as const, detail: 'Moved.', at: 3_000 };
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });
    await storage.dropPlacementAuto({ connectionId: 'conn-a', optInAt: 2_000, drop, updatedAt: 3_000 });

    await storage.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 4_000, modeIfNew: 'recommend' },
      0,
    );
    await storage.savePlacementPause({
      connectionId: 'conn-a',
      pausedAt: 5_000,
      updatedAt: 5_000,
      modeIfNew: 'recommend',
    });
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'approve', updatedAt: 6_000 });
    expect((await storage.getPlacementPolicy('conn-a'))?.autoDrop).toEqual(drop);
    expect((await storage.listPlacementPolicies())[0].autoDrop).toEqual(drop);

    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'recommend',
      updatedAt: 7_000,
      autoOptIn: null,
    });
    expect((await storage.getPlacementPolicy('conn-a'))?.autoDrop).toBeUndefined();
  });

  it('pauses Auto only while the stored mode is Auto and nothing paused it yet', async () => {
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    await storage.savePlacementMode({ connectionId: 'conn-a', mode: 'approve', updatedAt: 1_000 });

    expect(
      await storage.pausePlacementAuto({ connectionId: 'conn-a', pausedAt: 1_500, updatedAt: 1_500 }),
    ).toBeNull();
    expect(
      await storage.pausePlacementAuto({ connectionId: 'conn-b', pausedAt: 1_500, updatedAt: 1_500 }),
    ).toBeNull();
    expect(await storage.getPlacementPolicy('conn-b')).toBeNull();

    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });
    expect(
      await storage.pausePlacementAuto({ connectionId: 'conn-a', pausedAt: 3_000, updatedAt: 3_000 }),
    ).toEqual({ ...stored('conn-a', 'auto', 3_000), pausedAt: 3_000, autoOptIn: optIn });
    expect(
      await storage.pausePlacementAuto({ connectionId: 'conn-a', pausedAt: 4_000, updatedAt: 4_000 }),
    ).toBeNull();
    expect((await storage.getPlacementPolicy('conn-a'))?.pausedAt).toBe(3_000);
  });

  it('keeps the first pause time and names the pause each save replaced', async () => {
    const pause = (pausedAt: number | null, at: number) =>
      storage.savePlacementPause({
        connectionId: 'conn-p',
        pausedAt,
        updatedAt: at,
        modeIfNew: 'approve',
      });

    expect((await pause(1_000, 1_000)).replacedPausedAt).toBeNull();
    expect(await pause(2_000, 2_000)).toMatchObject({
      policy: { pausedAt: 1_000 },
      replacedPausedAt: 1_000,
    });
    const resumed = await pause(null, 3_000);
    expect(resumed.replacedPausedAt).toBe(1_000);
    expect(resumed.policy.pausedAt).toBeUndefined();
  });

  it('creates a paused row with the given mode when none is stored', async () => {
    expect(
      await storage.savePlacementPause({
        connectionId: 'conn-b',
        pausedAt: 2_000,
        updatedAt: 2_000,
        modeIfNew: 'recommend',
      }),
    ).toEqual({
      policy: { ...stored('conn-b', 'recommend', 2_000), pausedAt: 2_000 },
      replacedPausedAt: null,
    });
  });

  it('drops the policy with its connection', async () => {
    await storage.saveConnection(connection('conn-a'));
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'recommend',
      updatedAt: 1_000,
    });
    await storage.deleteConnection('conn-a');
    expect(await storage.getPlacementPolicy('conn-a')).toBeNull();
  });
});

describe.each([
  ['sqlite', () => new SqliteAdapter({ filepath: tempDbPath() })],
  ['libsql', () => new SqliteAdapter({ url: `file:${tempDbPath()}` })],
])('%s adapter placement settings save', (_name, make) => {
  it('returns the row each save wrote without reading it back', async () => {
    const storage = make();
    await storage.initialize();
    const readBack = jest.spyOn(
      storage as unknown as { readPlacementPolicy(connectionId: string): unknown },
      'readPlacementPolicy',
    );
    const write = { connectionId: 'conn-a', updatedAt: 3_000, modeIfNew: 'recommend' as const };
    expect(await storage.savePlacementSettings({ ...write, settings: tighter }, 0)).toEqual(
      stored('conn-a', 'recommend', 3_000, tighter, 1),
    );
    expect(
      await storage.savePlacementSettings({ ...write, settings: DEFAULT_PLACEMENT_SETTINGS }, 1),
    ).toEqual(stored('conn-a', 'recommend', 3_000, DEFAULT_PLACEMENT_SETTINGS, 2));
    expect(readBack).not.toHaveBeenCalled();
    await storage.close();
  });
});

describe('sqlite placement saves that read before they write', () => {
  const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };

  const writeBetween = async (save: (storage: SqliteAdapter) => Promise<unknown>) => {
    const filepath = tempDbPath();
    const storage = new SqliteAdapter({ filepath });
    await storage.initialize();
    await storage.savePlacementMode({
      connectionId: 'conn-a',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });
    const Database = await loadBetterSqlite3();
    const other = new Database(filepath);
    other.pragma('busy_timeout = 0');
    const read = (storage as unknown as { readPlacementPolicy(id: string): unknown })
      .readPlacementPolicy;
    let otherWrite: unknown = null;
    jest
      .spyOn(storage as unknown as { readPlacementPolicy(id: string): unknown }, 'readPlacementPolicy')
      .mockImplementationOnce(function (this: unknown, id: string) {
        const policy = read.call(this, id);
        try {
          other.prepare('UPDATE placement_policies SET updated_at = 9 WHERE connection_id = ?').run(id);
        } catch (err) {
          otherWrite = err;
        }
        return policy;
      });
    const saved = await save(storage).then(
      () => 'saved',
      (err: unknown) => err,
    );
    other.close();
    await storage.close();
    return { saved, otherWrite };
  };

  it('holds the write lock from the read in a pause save', async () => {
    const { saved, otherWrite } = await writeBetween((storage) =>
      storage.savePlacementPause({
        connectionId: 'conn-a',
        pausedAt: 4_000,
        updatedAt: 4_000,
        modeIfNew: 'recommend',
      }),
    );

    expect(saved).toBe('saved');
    expect(otherWrite).toMatchObject({ code: 'SQLITE_BUSY' });
  });

  it('holds the write lock from the read in a settings save checked against the opt-in', async () => {
    const { saved, otherWrite } = await writeBetween((storage) =>
      storage.savePlacementSettings(
        {
          connectionId: 'conn-a',
          settings: tighter,
          updatedAt: 4_000,
          modeIfNew: 'recommend',
          autoOptInAt: optIn.at,
        },
        0,
      ),
    );

    expect(saved).toBe('saved');
    expect(otherWrite).toMatchObject({ code: 'SQLITE_BUSY' });
  });
});

describe('sqlite placement policy upgrade', () => {
  it('puts connections that existed before the table on recommend', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.saveConnection(connection('old-a'));
    await first.saveConnection(connection('old-b'));
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.exec('DROP TABLE placement_policies');
    raw.close();

    const upgraded = new SqliteAdapter({ filepath });
    await upgraded.initialize();
    expect((await upgraded.getPlacementPolicy('old-a'))?.mode).toBe('recommend');
    expect((await upgraded.getPlacementPolicy('old-b'))?.mode).toBe('recommend');

    await upgraded.saveConnection(connection('new-c'));
    expect(await upgraded.getPlacementPolicy('new-c')).toBeNull();
    await upgraded.close();
  });

  it('leaves the nodes registered under a cluster without a policy', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.saveConnection(connection('seed'));
    await first.saveConnection(member('node-1', 'seed'));
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.exec('DROP TABLE placement_policies');
    raw.close();

    const upgraded = new SqliteAdapter({ filepath });
    await upgraded.initialize();
    expect((await upgraded.getPlacementPolicy('seed'))?.mode).toBe('recommend');
    expect(await upgraded.getPlacementPolicy('node-1')).toBeNull();
    await upgraded.close();
  });

  it('upgrades a connections table from before node membership', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.saveConnection(connection('old-a'));
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.exec('DROP TABLE placement_policies');
    raw.exec('ALTER TABLE connections DROP COLUMN membership');
    raw.close();

    const upgraded = new SqliteAdapter({ filepath });
    await upgraded.initialize();
    expect((await upgraded.getPlacementPolicy('old-a'))?.mode).toBe('recommend');
    await upgraded.close();
  });

  it('seeds again after a start that failed before the seed landed', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.saveConnection(connection('old-a'));
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.exec('DROP TABLE placement_policies');
    raw.close();

    const failing = new SqliteAdapter({ filepath });
    const prepare = jest
      .spyOn(failing as unknown as { ensureConnectionsSchema: () => void }, 'ensureConnectionsSchema')
      .mockImplementationOnce(() => {
        throw new Error('disk full');
      });
    await expect(failing.initialize()).rejects.toThrow('disk full');
    prepare.mockRestore();
    await failing.close();

    const upgraded = new SqliteAdapter({ filepath });
    await upgraded.initialize();
    expect((await upgraded.getPlacementPolicy('old-a'))?.mode).toBe('recommend');
    await upgraded.close();
  });

  it('reads a row stored before the policy columns with the default settings', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.exec('DROP TABLE placement_policies');
    raw.exec(
      'CREATE TABLE placement_policies (connection_id TEXT PRIMARY KEY, mode TEXT NOT NULL, updated_at INTEGER NOT NULL)',
    );
    raw.prepare("INSERT INTO placement_policies VALUES ('conn-a', 'observe', 9)").run();
    raw.close();

    const upgraded = new SqliteAdapter({ filepath });
    await upgraded.initialize();
    expect(await upgraded.getPlacementPolicy('conn-a')).toEqual(stored('conn-a', 'observe', 9));
    expect(
      await upgraded.savePlacementSettings(
        { connectionId: 'conn-a', settings: tighter, updatedAt: 10, modeIfNew: 'recommend' },
        0,
      ),
    ).toEqual(stored('conn-a', 'observe', 10, tighter, 1));
    expect(
      await upgraded.savePlacementPause({
        connectionId: 'conn-a',
        pausedAt: 11,
        updatedAt: 11,
        modeIfNew: 'recommend',
      }),
    ).toEqual({
      policy: { ...stored('conn-a', 'observe', 11, tighter, 1), pausedAt: 11 },
      replacedPausedAt: null,
    });
    await upgraded.close();
  });

  async function storedRaw(policy: string) {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 10, modeIfNew: 'recommend' },
      0,
    );
    await first.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw
      .prepare("UPDATE placement_policies SET policy = ? WHERE connection_id = 'conn-a'")
      .run(policy);
    raw.close();

    const again = new SqliteAdapter({ filepath });
    await again.initialize();
    const read = await again.getPlacementPolicy('conn-a');
    await again.close();
    return read;
  }

  it('reads stored settings that no longer validate with the problem, keeping the exclusions', async () => {
    expect(await storedRaw(JSON.stringify({ ...tighter, resolveRatio: 9 }))).toEqual({
      ...stored('conn-a', 'recommend', 10, tighter, 1),
      invalid: { problems: [expect.stringContaining('resolveRatio')], exclusionsReadable: true },
    });
  });

  it('says the exclusions cannot be read from a stored document that is not JSON', async () => {
    expect(await storedRaw('{"excludedSlots":[7')).toEqual({
      ...stored('conn-a', 'recommend', 10, DEFAULT_PLACEMENT_SETTINGS, 1),
      invalid: { problems: [expect.any(String)], exclusionsReadable: false },
    });
  });

  it('reads a row in Auto whose opt-in does not parse as Approve', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.savePlacementSettings(
      { connectionId: 'conn-a', settings: tighter, updatedAt: 10, modeIfNew: 'recommend' },
      0,
    );
    await first.close();
    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw
      .prepare(
        "UPDATE placement_policies SET mode = 'auto', auto_opt_in = '{\"at\":\"x\"}' WHERE connection_id = 'conn-a'",
      )
      .run();
    raw.close();

    const again = new SqliteAdapter({ filepath });
    await again.initialize();
    const read = await again.getPlacementPolicy('conn-a');
    await again.close();

    expect(read).toEqual(stored('conn-a', 'approve', 10, tighter, 1));
  });

  it('leaves a fresh database without policies', async () => {
    const storage = new SqliteAdapter({ filepath: tempDbPath() });
    await storage.initialize();
    await storage.saveConnection(connection('new-a'));
    expect(await storage.getPlacementPolicy('new-a')).toBeNull();
    await storage.close();
  });

  it('does not overwrite policies on a later start', async () => {
    const filepath = tempDbPath();
    const first = new SqliteAdapter({ filepath });
    await first.initialize();
    await first.saveConnection(connection('conn-a'));
    await first.savePlacementMode({ connectionId: 'conn-a', mode: 'observe', updatedAt: 5 });
    await first.close();

    const again = new SqliteAdapter({ filepath });
    await again.initialize();
    expect(await again.getPlacementPolicy('conn-a')).toEqual(stored('conn-a', 'observe', 5));
    await again.close();
  });
});

const POSTGRES_DSN =
  process.env.ANOMALY_STORAGE_POSTGRES_TEST_DSN ??
  'postgres://betterdb:devpassword@localhost:5433/betterdb';
const postgresReachable = adapters.some(([name]) => name === 'PostgresAdapter');

(postgresReachable ? describe : describe.skip)('postgres placement policy upgrade', () => {
  const schema = `placement_${randomUUID().replace(/-/g, '')}`;
  const pool = new Pool({ connectionString: POSTGRES_DSN });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  });

  const open = async () => {
    const adapter = new PostgresAdapter({ connectionString: POSTGRES_DSN, schema });
    await adapter.initialize();
    return adapter;
  };

  it('reads a row in Auto whose opt-in does not parse as Approve', async () => {
    const adapter = await open();
    await adapter.savePlacementMode({ connectionId: 'conn-raw', mode: 'auto', updatedAt: 1 });
    await pool.query(
      `UPDATE ${schema}.placement_policies SET auto_opt_in = '{"at":"x"}' WHERE connection_id = 'conn-raw'`,
    );

    expect((await adapter.getPlacementPolicy('conn-raw'))?.mode).toBe('approve');
    await adapter.close();
  });

  it('saves settings only while the Auto opt-in the save names is still stored', async () => {
    const adapter = await open();
    const optIn = { userId: 'u1', email: null, at: 2_000, policyVersion: 0, host: 'h', port: 1 };
    await adapter.savePlacementMode({
      connectionId: 'guard-c',
      mode: 'auto',
      updatedAt: 2_000,
      autoOptIn: optIn,
    });
    const write = (autoOptInAt: number | null) => ({
      connectionId: 'guard-c',
      settings: tighter,
      updatedAt: 3_000,
      modeIfNew: 'recommend' as const,
      autoOptInAt,
    });
    expect(await adapter.savePlacementSettings(write(null), 0)).toBeNull();
    expect((await adapter.savePlacementSettings(write(2_000), 0))?.version).toBe(1);
    await adapter.savePlacementMode({
      connectionId: 'guard-c',
      mode: 'approve',
      updatedAt: 4_000,
      autoOptIn: null,
    });
    expect(await adapter.savePlacementSettings(write(2_000), 1)).toBeNull();
    expect((await adapter.savePlacementSettings(write(null), 1))?.version).toBe(2);
    expect(await adapter.savePlacementSettings(write(null), 0)).toBeNull();
    await adapter.close();
  });

  it('returns the mode each of two saves made at once replaced', async () => {
    const adapter = await open();
    expect(
      (await adapter.savePlacementMode({ connectionId: 'race-c', mode: 'recommend', updatedAt: 1 }))
        ?.replacedMode,
    ).toBeNull();
    const saves = await Promise.all(
      (['approve', 'auto'] as const).map((mode) =>
        adapter.savePlacementMode({ connectionId: 'race-c', mode, updatedAt: 2 }),
      ),
    );
    const first = saves.find((each) => each?.replacedMode === 'recommend');
    const second = saves.find((each) => each !== first);
    expect(first).toBeDefined();
    expect(second?.replacedMode).toBe(first?.policy.mode);
    expect((await adapter.getPlacementPolicy('race-c'))?.mode).toBe(second?.policy.mode);
    await adapter.close();
  });

  it('puts clusters that existed before the table on recommend, once', async () => {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS public.placement_policies (connection_id TEXT PRIMARY KEY, mode TEXT NOT NULL, updated_at BIGINT NOT NULL)',
    );
    const first = await open();
    await first.saveConnection(connection('old-seed'));
    await first.saveConnection(member('old-node', 'old-seed'));
    expect(await first.getPlacementPolicy('old-seed')).toBeNull();
    await first.close();

    await pool.query(`DROP TABLE ${schema}.placement_policies`);

    const upgraded = await open();
    expect((await upgraded.getPlacementPolicy('old-seed'))?.mode).toBe('recommend');
    expect(await upgraded.getPlacementPolicy('old-node')).toBeNull();
    await upgraded.saveConnection(connection('new-c'));
    await upgraded.savePlacementMode({ connectionId: 'old-seed', mode: 'observe', updatedAt: 7 });
    await upgraded.close();

    const again = await open();
    expect(
      await again.savePlacementSettings(
        { connectionId: 'old-seed', settings: tighter, updatedAt: 8, modeIfNew: 'recommend' },
        0,
      ),
    ).toEqual(stored('old-seed', 'observe', 8, tighter, 1));
    expect(
      await again.savePlacementSettings(
        {
          connectionId: 'old-seed',
          settings: DEFAULT_PLACEMENT_SETTINGS,
          updatedAt: 9,
          modeIfNew: 'recommend',
        },
        0,
      ),
    ).toBeNull();
    await again.savePlacementMode({ connectionId: 'old-seed', mode: 'observe', updatedAt: 7 });
    await again.savePlacementSettings(
      {
        connectionId: 'old-seed',
        settings: DEFAULT_PLACEMENT_SETTINGS,
        updatedAt: 7,
        modeIfNew: 'recommend',
      },
      1,
    );
    expect(await again.getPlacementPolicy('new-c')).toBeNull();
    expect(await again.getPlacementPolicy('old-seed')).toEqual(
      stored('old-seed', 'observe', 7, DEFAULT_PLACEMENT_SETTINGS, 2),
    );
    await again.close();
  });

  it('names a pause as new for only one of two pauses made at once', async () => {
    const adapter = await open();
    const pauses = await Promise.all(
      [1, 2, 3, 4].map((at) =>
        adapter.savePlacementPause({
          connectionId: 'paused-race',
          pausedAt: at,
          updatedAt: at,
          modeIfNew: 'auto',
        }),
      ),
    );

    expect(pauses.filter((saved) => saved.replacedPausedAt === null)).toHaveLength(1);
    expect(new Set(pauses.map((saved) => saved.policy.pausedAt)).size).toBe(1);
    await adapter.close();
  });

  it('pauses Auto for only one of two pauses made at once, and not after a mode change', async () => {
    const adapter = await open();
    const optIn = { userId: 'u1', email: null, at: 1, policyVersion: 0, host: 'h', port: 1 };
    await adapter.savePlacementMode({
      connectionId: 'auto-pause-race',
      mode: 'auto',
      updatedAt: 1,
      autoOptIn: optIn,
    });
    const pauses = await Promise.all(
      [2, 3, 4, 5].map((at) =>
        adapter.pausePlacementAuto({ connectionId: 'auto-pause-race', pausedAt: at, updatedAt: at }),
      ),
    );
    expect(pauses.filter((saved) => saved !== null)).toHaveLength(1);

    await adapter.savePlacementMode({ connectionId: 'auto-left', mode: 'approve', updatedAt: 1 });
    expect(
      await adapter.pausePlacementAuto({ connectionId: 'auto-left', pausedAt: 2, updatedAt: 2 }),
    ).toBeNull();
    expect((await adapter.getPlacementPolicy('auto-left'))?.pausedAt).toBeUndefined();
    await adapter.close();
  });

  it('stores a pause on the policy row and keeps it across mode saves', async () => {
    const adapter = await open();
    await adapter.savePlacementSettings(
      { connectionId: 'paused-c', settings: tighter, updatedAt: 3, modeIfNew: 'approve' },
      0,
    );
    expect(
      await adapter.savePlacementPause({
        connectionId: 'paused-c',
        pausedAt: 4,
        updatedAt: 4,
        modeIfNew: 'recommend',
      }),
    ).toEqual({
      policy: { ...stored('paused-c', 'approve', 4, tighter, 1), pausedAt: 4 },
      replacedPausedAt: null,
    });
    await adapter.savePlacementMode({ connectionId: 'paused-c', mode: 'recommend', updatedAt: 5 });
    expect((await adapter.getPlacementPolicy('paused-c'))?.pausedAt).toBe(4);
    await adapter.savePlacementPause({
      connectionId: 'paused-c',
      pausedAt: null,
      updatedAt: 6,
      modeIfNew: 'recommend',
    });
    expect(await adapter.getPlacementPolicy('paused-c')).toEqual(
      stored('paused-c', 'recommend', 6, tighter, 1),
    );
    await adapter.close();
  });

  it('refuses an Auto opt-in read at a policy version that is no longer stored', async () => {
    const adapter = await open();
    const optIn = { userId: 'u1', email: null, at: 2, policyVersion: 0, host: 'h', port: 1 };
    await adapter.savePlacementSettings(
      { connectionId: 'stale-c', settings: tighter, updatedAt: 1, modeIfNew: 'approve' },
      0,
    );

    expect(
      await adapter.savePlacementMode({
        connectionId: 'stale-c',
        mode: 'auto',
        updatedAt: 2,
        autoOptIn: optIn,
      }),
    ).toBeNull();
    expect(
      await adapter.savePlacementMode({
        connectionId: 'stale-new-c',
        mode: 'auto',
        updatedAt: 2,
        autoOptIn: { ...optIn, policyVersion: 1 },
      }),
    ).toBeNull();

    expect(await adapter.getPlacementPolicy('stale-c')).toEqual(
      stored('stale-c', 'approve', 1, tighter, 1),
    );
    expect(await adapter.getPlacementPolicy('stale-new-c')).toBeNull();
    await adapter.close();
  });

  it('stores the Auto opt-in, keeps it across saves that leave it out, and clears it', async () => {
    const adapter = await open();
    const optIn = { userId: 'u1', email: 'u1@x', at: 2, policyVersion: 0, host: 'h', port: 1 };
    await adapter.savePlacementMode({
      connectionId: 'auto-c',
      mode: 'auto',
      updatedAt: 2,
      autoOptIn: optIn,
    });
    await adapter.savePlacementPause({
      connectionId: 'auto-c',
      pausedAt: 3,
      updatedAt: 3,
      modeIfNew: 'recommend',
    });
    await adapter.savePlacementMode({ connectionId: 'auto-c', mode: 'auto', updatedAt: 4 });
    expect((await adapter.getPlacementPolicy('auto-c'))?.autoOptIn).toEqual(optIn);
    await adapter.savePlacementMode({
      connectionId: 'auto-c',
      mode: 'approve',
      updatedAt: 5,
      autoOptIn: null,
    });
    expect((await adapter.getPlacementPolicy('auto-c'))?.autoOptIn).toBeUndefined();
    await adapter.close();
  });

  it('drops Auto to Approve once for the opt-in it read, and clears the drop on a mode pick', async () => {
    const adapter = await open();
    const optIn = { userId: 'u1', email: null, at: 2, policyVersion: 0, host: 'h', port: 1 };
    const drop = { reason: 'unsupported' as const, detail: 'No licence.', at: 3 };
    await adapter.savePlacementMode({
      connectionId: 'drop-c',
      mode: 'auto',
      updatedAt: 2,
      autoOptIn: optIn,
    });
    expect(
      await adapter.dropPlacementAuto({ connectionId: 'drop-c', optInAt: 1, drop, updatedAt: 3 }),
    ).toBeNull();
    expect(
      await adapter.dropPlacementAuto({ connectionId: 'drop-c', optInAt: 2, drop, updatedAt: 3 }),
    ).toEqual({ ...stored('drop-c', 'approve', 3), autoDrop: drop });
    expect(
      await adapter.dropPlacementAuto({ connectionId: 'drop-c', optInAt: 2, drop, updatedAt: 4 }),
    ).toBeNull();
    await adapter.savePlacementPause({
      connectionId: 'drop-c',
      pausedAt: 5,
      updatedAt: 5,
      modeIfNew: 'recommend',
    });
    expect((await adapter.getPlacementPolicy('drop-c'))?.autoDrop).toEqual(drop);
    await adapter.savePlacementMode({
      connectionId: 'drop-c',
      mode: 'approve',
      updatedAt: 6,
      autoOptIn: null,
    });
    expect((await adapter.getPlacementPolicy('drop-c'))?.autoDrop).toBeUndefined();
    await adapter.close();
  });

  it('drops Auto only at the settings version the drop names', async () => {
    const adapter = await open();
    const optIn = { userId: 'u1', email: null, at: 2, policyVersion: 0, host: 'h', port: 1 };
    const drop = { reason: 'policy_loosened' as const, detail: 'Looser.', at: 4 };
    await adapter.savePlacementMode({
      connectionId: 'drop-v',
      mode: 'auto',
      updatedAt: 2,
      autoOptIn: optIn,
    });
    await adapter.savePlacementSettings(
      { connectionId: 'drop-v', settings: tighter, updatedAt: 3, modeIfNew: 'auto' },
      0,
    );

    expect(
      await adapter.dropPlacementAuto({
        connectionId: 'drop-v',
        optInAt: 2,
        version: 0,
        drop,
        updatedAt: 4,
      }),
    ).toBeNull();
    expect(
      await adapter.dropPlacementAuto({
        connectionId: 'drop-v',
        optInAt: 2,
        version: 1,
        drop,
        updatedAt: 4,
      }),
    ).toMatchObject({ mode: 'approve', version: 1, autoDrop: drop });
    await adapter.close();
  });
});
