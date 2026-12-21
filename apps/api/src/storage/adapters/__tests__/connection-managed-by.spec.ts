import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ConnectionManagedBy, DatabaseConnectionConfig } from '@betterdb/shared';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';
import { loadBetterSqlite3 } from '../better-sqlite3-driver';
import { SqliteAdapter } from '../sqlite.adapter';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';

const managedBy: ConnectionManagedBy = { kind: 'hyperspike', namespace: 'valkey', name: 'cache', refreshSeconds: 60 };

function config(overrides: Partial<DatabaseConnectionConfig> = {}): DatabaseConnectionConfig {
  return {
    id: 'seed',
    name: 'Cluster',
    host: '10.0.0.1',
    port: 7001,
    isDefault: false,
    createdAt: 1,
    ...overrides,
  };
}

describe.each<[string, AdapterFactory]>(adapters)('connection managed by — %s', (_name, makeAdapter) => {
  let storage: StoragePort;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ storage, cleanup } = await makeAdapter());
  });

  afterEach(async () => {
    await cleanup();
  });

  it('round-trips the setting through getConnection and getConnections', async () => {
    await storage.saveConnection(config({ managedBy }));

    expect((await storage.getConnection('seed'))?.managedBy).toEqual(managedBy);
    expect((await storage.getConnections())[0].managedBy).toEqual(managedBy);
  });

  it('reads a connection without a setting with the field absent', async () => {
    await storage.saveConnection(config());

    expect((await storage.getConnection('seed'))?.managedBy).toBeUndefined();
    expect((await storage.getConnections())[0].managedBy).toBeUndefined();
  });

  it('sets, replaces and clears the setting through updateConnection', async () => {
    await storage.saveConnection(config());

    await storage.updateConnection('seed', { managedBy });
    expect((await storage.getConnection('seed'))?.managedBy).toEqual(managedBy);

    await storage.updateConnection('seed', {
      managedBy: { kind: 'hyperspike', namespace: 'cache-ns', name: 'other' },
    });
    expect((await storage.getConnection('seed'))?.managedBy).toEqual({
      kind: 'hyperspike',
      namespace: 'cache-ns',
      name: 'other',
    });

    await storage.updateConnection('seed', { managedBy: undefined });
    expect((await storage.getConnection('seed'))?.managedBy).toBeUndefined();
  });

  it('keeps the setting when another field is updated', async () => {
    await storage.saveConnection(config({ managedBy }));

    await storage.updateConnection('seed', { name: 'Renamed' });

    expect(await storage.getConnection('seed')).toMatchObject({ name: 'Renamed', managedBy });
  });

  it('keeps the setting when the connection is saved again with it', async () => {
    await storage.saveConnection(config({ managedBy }));

    await storage.saveConnection(config({ name: 'Renamed', managedBy }));

    expect(await storage.getConnection('seed')).toMatchObject({ name: 'Renamed', managedBy });
  });
});

describe('connection managed by — existing SQLite database', () => {
  const tempDirs: string[] = [];

  function tempDbPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-managed-by-'));
    tempDirs.push(dir);
    return path.join(dir, 'test.db');
  }

  afterAll(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads a connection saved before the column existed as not managed, then stores a setting', async () => {
    const filepath = tempDbPath();
    const Database = await loadBetterSqlite3();
    const legacy = new Database(filepath);
    legacy.exec(`CREATE TABLE connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
      username TEXT, password TEXT, password_encrypted INTEGER DEFAULT 0, db_index INTEGER DEFAULT 0,
      tls INTEGER DEFAULT 0, ssh_tunnel TEXT, connection_type TEXT, is_default INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER)`);
    legacy
      .prepare('INSERT INTO connections (id, name, host, port, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('old', 'Old', 'h', 6379, 1);
    legacy.close();

    const adapter = new SqliteAdapter({ filepath });
    await adapter.initialize();

    expect((await adapter.getConnection('old'))?.managedBy).toBeUndefined();
    expect((await adapter.getConnections())[0].managedBy).toBeUndefined();

    await adapter.updateConnection('old', { managedBy });
    expect((await adapter.getConnection('old'))?.managedBy).toEqual(managedBy);
    await adapter.close();
  });

  it.each([
    ['an empty string', ''],
    ['malformed JSON', '{"kind": '],
    ['a JSON array', '["hyperspike"]'],
    ['another operator', '{"kind":"opstree","namespace":"valkey","name":"cache"}'],
    ['a name that is not a Kubernetes name', '{"kind":"hyperspike","namespace":"valkey","name":"../x"}'],
  ])('reads a stored value that is %s as not managed', async (_label, stored) => {
    const filepath = tempDbPath();
    const adapter = new SqliteAdapter({ filepath });
    await adapter.initialize();
    await adapter.saveConnection(config({ managedBy }));
    await adapter.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.prepare('UPDATE connections SET managed_by = ? WHERE id = ?').run(stored, 'seed');
    raw.close();

    const reopened = new SqliteAdapter({ filepath });
    await reopened.initialize();
    expect((await reopened.getConnection('seed'))?.managedBy).toBeUndefined();
    expect(await reopened.getConnection('seed')).toMatchObject({ id: 'seed', host: '10.0.0.1' });
    await reopened.close();
  });
});
