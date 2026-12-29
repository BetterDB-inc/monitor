import Valkey, { Cluster } from 'iovalkey';
import { UnifiedDatabaseAdapter } from '../src/database/adapters/unified.adapter';

/**
 * Live multi-logical-database key analytics (BetterDB feedback): an instance
 * whose keys live outside the connected database (e.g. everything in db13,
 * nothing in db0) must still be discovered and scanned, with each result
 * tagged by its database index.
 *
 * Uses the shared betterdb-test-valkey container. The seeded databases are
 * high indexes no other e2e suite touches; db0 is deliberately left alone, so
 * assertions check inclusion rather than exact equality.
 */

const HOST = 'localhost';
const PORT = 6390;
const PASSWORD = 'devpassword';

const DB_A = 13;
const DB_B = 14;

describe('Key analytics across logical databases (E2E)', () => {
  let seeder: Valkey;

  beforeAll(async () => {
    seeder = new Valkey({ host: HOST, port: PORT, password: PASSWORD, db: DB_A });
    await seeder.flushdb();
    const pipelineA = seeder.pipeline();
    for (let i = 0; i < 25; i++) {
      pipelineA.set(`e2emulti:user:${i}`, `value-${i}`);
    }
    await pipelineA.exec();

    await seeder.select(DB_B);
    await seeder.flushdb();
    const pipelineB = seeder.pipeline();
    for (let i = 0; i < 10; i++) {
      pipelineB.set(`e2emulti:job:${i}`, `value-${i}`);
    }
    await pipelineB.exec();
    await seeder.select(DB_A);
  });

  afterAll(async () => {
    try {
      await seeder.flushdb();
      await seeder.select(DB_B);
      await seeder.flushdb();
    } finally {
      await seeder.quit();
    }
  });

  it('honors the configured dbIndex when connecting', async () => {
    const adapter = new UnifiedDatabaseAdapter({
      host: HOST,
      port: PORT,
      username: 'default',
      password: PASSWORD,
      dbIndex: DB_A,
    });
    try {
      await adapter.connect();
      // DBSIZE runs against the SELECTed database, not db0.
      expect(await adapter.getDbSize()).toBe(25);
    } finally {
      await adapter.disconnect();
    }
  });

  it('discovers and scans non-empty sibling databases from a db0 connection', async () => {
    const adapter = new UnifiedDatabaseAdapter({
      host: HOST,
      port: PORT,
      username: 'default',
      password: PASSWORD,
      // Connected to db0 — the seeded keys live in db13/db14 only.
      dbIndex: 0,
    });
    try {
      await adapter.connect();
      const results = await adapter.collectKeyAnalytics({
        sampleSize: 1000,
        scanBatchSize: 100,
        fullScan: true,
      });

      const byDb = new Map(results.map((result) => [result.db, result]));
      const dbA = byDb.get(DB_A);
      const dbB = byDb.get(DB_B);

      expect(dbA).toBeDefined();
      expect(dbA?.dbSize).toBe(25);
      expect(dbA?.patterns.some((p) => p.pattern.startsWith('e2emulti:user'))).toBe(true);

      expect(dbB).toBeDefined();
      expect(dbB?.dbSize).toBe(10);
      expect(dbB?.patterns.some((p) => p.pattern.startsWith('e2emulti:job'))).toBe(true);

      // The shared client must still sit on its configured database afterwards
      // (sibling scans go through short-lived clients, never SELECT).
      expect(await adapter.getDbSize()).not.toBe(25);
    } finally {
      await adapter.disconnect();
    }
  });

  it('leaves key idle times alone, so a later scan still sees how long a key went unread', async () => {
    const adapter = new UnifiedDatabaseAdapter({
      host: HOST,
      port: PORT,
      username: 'default',
      password: PASSWORD,
      dbIndex: DB_A,
    });
    try {
      await adapter.connect();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const options = { sampleSize: 1000, scanBatchSize: 100 };
      await adapter.collectKeyAnalytics(options);

      const second = await adapter.collectKeyAnalytics(options);

      const details = second.find((r) => r.db === DB_A)?.keyDetails ?? [];
      expect(details).toHaveLength(25);
      // A scan that touched the keys would leave them idle for 0 seconds here.
      expect(Math.min(...details.map((d) => d.idleSeconds ?? 0))).toBeGreaterThanOrEqual(2);
    } finally {
      await adapter.disconnect();
    }
  });
});

describe('Key analytics across cluster primaries (E2E)', () => {
  const CLUSTER_PORTS = [6401, 6402, 6403];
  const KEYS = 300;
  let cluster: Cluster;

  beforeAll(async () => {
    cluster = new Cluster(CLUSTER_PORTS.map((port) => ({ host: HOST, port })));
    await Promise.all(
      Array.from({ length: KEYS }, (_, i) => cluster.set(`e2ecluster:user:${i}`, `value-${i}`)),
    );
  });

  afterAll(async () => {
    try {
      await Promise.all(Array.from({ length: KEYS }, (_, i) => cluster.del(`e2ecluster:user:${i}`)));
    } finally {
      await cluster.quit();
    }
  });

  const seededKeys = (results: Awaited<ReturnType<UnifiedDatabaseAdapter['collectKeyAnalytics']>>) =>
    results
      .flatMap((r) => r.patterns)
      .filter((p) => p.pattern.startsWith('e2ecluster:'))
      .reduce((total, p) => total + p.count, 0);

  it('scans every primary from one node with wholeCluster, and only that node without it', async () => {
    const adapter = new UnifiedDatabaseAdapter({ host: HOST, port: CLUSTER_PORTS[0] });
    try {
      await adapter.connect();
      const options = { sampleSize: 10000, scanBatchSize: 1000 };

      const node = await adapter.collectKeyAnalytics(options);
      const whole = await adapter.collectKeyAnalytics({ ...options, wholeCluster: true });

      expect(node).toHaveLength(1);
      expect(seededKeys(node)).toBeLessThan(KEYS);
      expect(whole).toHaveLength(CLUSTER_PORTS.length);
      expect(seededKeys(whole)).toBe(KEYS);
    } finally {
      await adapter.disconnect();
    }
  });
});
