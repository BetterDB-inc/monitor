import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import type { HotKeyEntry, KeyPatternSnapshot } from '@betterdb/shared';
import type { StoredClientSnapshot } from '../src/common/interfaces/storage-port.interface';
import { PostgresAdapter } from '../src/storage/adapters/postgres.adapter';
import { dropSchema } from './postgres-test-utils';

// Multi-row inserts against a live PostgreSQL: a collection with more rows than
// one statement's 65,535 bind parameters can carry (issue #934) is saved whole,
// and a failure in a later batch leaves none of it behind.

const DSN =
  process.env.BATCHED_INSERTS_POSTGRES_TEST_DSN ??
  'postgres://betterdb:devpassword@localhost:5433/betterdb';
const SCHEMA = `batched_inserts_e2e_${process.pid}_${Date.now()}`;
const CONN = 'conn-many-patterns';

function isReachable(connectionString: string): boolean {
  const { hostname, port } = new URL(connectionString);
  const probe = `
    const socket = require('net').createConnection({
      host: process.env.PROBE_HOST,
      port: Number(process.env.PROBE_PORT),
    });
    socket.setTimeout(1500);
    socket.on('connect', () => { socket.destroy(); process.exit(0); });
    socket.on('timeout', () => { socket.destroy(); process.exit(1); });
    socket.on('error', () => { process.exit(1); });
  `;
  try {
    execFileSync(process.execPath, ['-e', probe], {
      stdio: 'ignore',
      timeout: 3000,
      env: { ...process.env, PROBE_HOST: hostname, PROBE_PORT: port || '5432' },
    });
    return true;
  } catch {
    return false;
  }
}

const describePostgres = isReachable(DSN) ? describe : describe.skip;

function patternSnapshot(index: number, timestamp: number): KeyPatternSnapshot {
  return {
    id: randomUUID(),
    timestamp,
    pattern: `tenant:${index}:*`,
    keyCount: 10,
    sampledKeyCount: 10,
    keysWithTtl: 0,
    keysExpiringSoon: 0,
    totalMemoryBytes: 100,
    avgMemoryBytes: 10,
    maxMemoryBytes: 20,
  };
}

function clientSnapshot(index: number, capturedAt: number): StoredClientSnapshot {
  return {
    id: 0,
    clientId: String(index),
    addr: `10.0.${Math.floor(index / 250)}.${index % 250}:${40_000 + index}`,
    name: '',
    user: 'default',
    db: 0,
    cmd: 'get',
    age: 1,
    idle: 0,
    flags: 'N',
    sub: 0,
    psub: 0,
    qbuf: 0,
    qbufFree: 0,
    obl: 0,
    oll: 0,
    omem: 0,
    capturedAt,
    sourceHost: 'localhost',
    sourcePort: 6379,
    connectionId: CONN,
  };
}

function hotKey(index: number, capturedAt: number): HotKeyEntry {
  return {
    id: randomUUID(),
    keyName: `key:${index}`,
    connectionId: CONN,
    capturedAt,
    signalType: 'lfu',
    rank: index + 1,
    db: Math.floor(index / 150),
  };
}

describePostgres('batched multi-row inserts — postgres', () => {
  let pool: Pool;
  let adapter: PostgresAdapter;

  const count = async (table: string, where: string, params: unknown[]) => {
    const result = await pool.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.${table} WHERE ${where}`, params);
    return result.rows[0].n as number;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: DSN });
    adapter = new PostgresAdapter({ connectionString: DSN, schema: SCHEMA });
    await adapter.initialize();
  }, 60_000);

  afterAll(async () => {
    await adapter?.close();
    if (pool) {
      await dropSchema(pool, SCHEMA);
      await pool.end();
    }
  });

  it('saves a key pattern collection larger than one statement can carry (4,000 patterns)', async () => {
    const timestamp = 1_000;
    const snapshots = Array.from({ length: 4_000 }, (_, index) => patternSnapshot(index, timestamp));

    await expect(adapter.saveKeyPatternSnapshots(snapshots, CONN)).resolves.toBe(4_000);

    expect(await count('key_pattern_snapshots', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(
      4_000,
    );
    const stored = await pool.query(
      `SELECT pattern FROM ${SCHEMA}.key_pattern_snapshots WHERE connection_id = $1 AND timestamp = $2`,
      [CONN, timestamp],
    );
    expect(new Set(stored.rows.map((row) => row.pattern))).toEqual(
      new Set(snapshots.map((snapshot) => snapshot.pattern)),
    );
  }, 60_000);

  it('saves the 7,000-pattern collection from the report', async () => {
    const timestamp = 2_000;
    const snapshots = Array.from({ length: 7_000 }, (_, index) => patternSnapshot(index, timestamp));

    await expect(adapter.saveKeyPatternSnapshots(snapshots, CONN)).resolves.toBe(7_000);
    expect(await count('key_pattern_snapshots', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(
      7_000,
    );
  }, 60_000);

  it('rolls back the earlier batches when a later batch fails', async () => {
    const timestamp = 3_000;
    const snapshots = Array.from({ length: 4_000 }, (_, index) => patternSnapshot(index, timestamp));
    // Row 3,500 lands in the second batch and repeats the first row's primary key.
    snapshots[3_500] = { ...snapshots[3_500], id: snapshots[0].id };

    await expect(adapter.saveKeyPatternSnapshots(snapshots, CONN)).rejects.toMatchObject({ code: '23505' });

    expect(await count('key_pattern_snapshots', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(0);
  }, 60_000);

  it('saves a client list larger than one statement can carry (5,000 clients)', async () => {
    const capturedAt = 4_000;
    const clients = Array.from({ length: 5_000 }, (_, index) => clientSnapshot(index, capturedAt));

    await expect(adapter.saveClientSnapshot(clients, CONN)).resolves.toBe(5_000);
    expect(await count('client_snapshots', 'connection_id = $1 AND captured_at = $2', [CONN, capturedAt])).toBe(5_000);
  }, 60_000);

  it('saves hot keys for many logical databases in one collection (6,000 rows)', async () => {
    const capturedAt = 5_000;
    const entries = Array.from({ length: 6_000 }, (_, index) => hotKey(index, capturedAt));

    await expect(adapter.saveHotKeys(entries, CONN)).resolves.toBe(6_000);
    expect(await count('hot_key_stats', 'connection_id = $1 AND captured_at = $2', [CONN, capturedAt])).toBe(6_000);
  }, 60_000);
});
