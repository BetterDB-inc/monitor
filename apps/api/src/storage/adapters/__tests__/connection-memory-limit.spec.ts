import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';
import { loadBetterSqlite3 } from '../better-sqlite3-driver';
import { SqliteAdapter } from '../sqlite.adapter';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';

const LIMIT = 768 * 1024 * 1024;
// Above 32 bits, so a column narrower than a 64-bit integer would not hold it.
const LARGE = 256 * 1024 ** 3;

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

describe.each<[string, AdapterFactory]>(adapters)(
  'connection memory limit — %s',
  (_name, makeAdapter) => {
    let storage: StoragePort;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ storage, cleanup } = await makeAdapter());
    });

    afterEach(async () => {
      await cleanup();
    });

    it('round-trips the limit as a number through getConnection and getConnections', async () => {
      await storage.saveConnection(config({ memoryLimitBytes: LIMIT }));

      expect((await storage.getConnection('seed'))?.memoryLimitBytes).toBe(LIMIT);
      expect((await storage.getConnections())[0].memoryLimitBytes).toBe(LIMIT);
    });

    it('holds a limit above 32 bits', async () => {
      await storage.saveConnection(config({ memoryLimitBytes: LARGE }));

      expect((await storage.getConnection('seed'))?.memoryLimitBytes).toBe(LARGE);
    });

    it('reads a connection without a limit with the field absent', async () => {
      await storage.saveConnection(config());

      expect((await storage.getConnection('seed'))?.memoryLimitBytes).toBeUndefined();
      expect((await storage.getConnections())[0].memoryLimitBytes).toBeUndefined();
    });

    it('sets, replaces and clears the limit through updateConnection', async () => {
      await storage.saveConnection(config());

      await storage.updateConnection('seed', { memoryLimitBytes: LIMIT });
      expect((await storage.getConnection('seed'))?.memoryLimitBytes).toBe(LIMIT);

      await storage.updateConnection('seed', { memoryLimitBytes: LARGE });
      expect((await storage.getConnection('seed'))?.memoryLimitBytes).toBe(LARGE);

      await storage.updateConnection('seed', { memoryLimitBytes: undefined });
      expect((await storage.getConnection('seed'))?.memoryLimitBytes).toBeUndefined();
    });

    it('keeps the limit when another field is updated', async () => {
      await storage.saveConnection(config({ memoryLimitBytes: LIMIT }));

      await storage.updateConnection('seed', { name: 'Renamed' });

      expect(await storage.getConnection('seed')).toMatchObject({
        name: 'Renamed',
        memoryLimitBytes: LIMIT,
      });
    });

    it('keeps the limit when the connection is saved again with it', async () => {
      await storage.saveConnection(config({ memoryLimitBytes: LIMIT }));

      await storage.saveConnection(config({ name: 'Renamed', memoryLimitBytes: LIMIT }));

      expect(await storage.getConnection('seed')).toMatchObject({
        name: 'Renamed',
        memoryLimitBytes: LIMIT,
      });
    });
  },
);

describe('connection memory limit — existing SQLite database', () => {
  const tempDirs: string[] = [];

  function tempDbPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-memory-limit-'));
    tempDirs.push(dir);
    return path.join(dir, 'test.db');
  }

  afterAll(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads a connection saved before the column existed with no limit, then stores one', async () => {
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

    expect((await adapter.getConnection('old'))?.memoryLimitBytes).toBeUndefined();
    expect((await adapter.getConnections())[0].memoryLimitBytes).toBeUndefined();

    await adapter.updateConnection('old', { memoryLimitBytes: LIMIT });
    expect((await adapter.getConnection('old'))?.memoryLimitBytes).toBe(LIMIT);
    await adapter.close();
  });

  it.each([
    ['zero', 0],
    ['a negative number', -1],
    ['text', 'lots'],
  ])('reads a stored value that is %s as no limit', async (_label, stored) => {
    const filepath = tempDbPath();
    const adapter = new SqliteAdapter({ filepath });
    await adapter.initialize();
    await adapter.saveConnection(config({ memoryLimitBytes: LIMIT }));
    await adapter.close();

    const Database = await loadBetterSqlite3();
    const raw = new Database(filepath);
    raw.prepare('UPDATE connections SET memory_limit_bytes = ? WHERE id = ?').run(stored, 'seed');
    raw.close();

    const reopened = new SqliteAdapter({ filepath });
    await reopened.initialize();
    expect((await reopened.getConnection('seed'))?.memoryLimitBytes).toBeUndefined();
    expect(await reopened.getConnection('seed')).toMatchObject({ id: 'seed', host: '10.0.0.1' });
    await reopened.close();
  });
});
