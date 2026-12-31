import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import type {
  HotKeyEntry,
  KeyPatternSnapshot,
  StoredAiCacheSample,
  StoredOtelSpan,
  VectorIndexSnapshot,
} from '@betterdb/shared';
import type {
  StoredAnomalyEvent,
  StoredClientSnapshot,
} from '../src/common/interfaces/storage-port.interface';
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
// Tags the adapter's connections so a test can find and terminate them.
const APP_NAME = `batched_inserts_adapter_${process.pid}`;

function postgresRequired(): boolean {
  const flag = process.env.REQUIRE_POSTGRES_TESTS;
  if (flag === 'true') {
    return true;
  }
  if (flag === 'false') {
    return false;
  }
  return process.env.CI === 'true';
}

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

const reachable = isReachable(DSN);
const describePostgres = reachable ? describe : describe.skip;

if (reachable === false && postgresRequired() === true) {
  describe('batched multi-row inserts — postgres (live Postgres required)', () => {
    it('has a reachable PostgreSQL', () => {
      throw new Error(
        `PostgreSQL is required here (CI or REQUIRE_POSTGRES_TESTS=true) but ${new URL(DSN).host} is unreachable`,
      );
    });
  });
}

function adapterDsn(): string {
  const url = new URL(DSN);
  url.searchParams.set('application_name', APP_NAME);
  return url.toString();
}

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

function otelSpan(index: number, name: string): StoredOtelSpan {
  return {
    traceId: `trace-${Math.floor(index / 100)}`,
    spanId: `span-${index}`,
    parentSpanId: index % 100 === 0 ? null : `span-${index - (index % 100)}`,
    name,
    scopeName: '@betterdb/agent-cache',
    serviceName: 'chat-app',
    kind: 1,
    startTimeUnixNano: '1700000000000000000',
    endTimeUnixNano: '1700000000001000000',
    startTimeMs: 1_700_000_000_000 + index,
    durationNs: index * 1_000,
    statusCode: 0,
    statusMessage: null,
    attributes: '{}',
    ingestedAt: Date.now(),
  };
}

function vectorSnapshot(index: number, timestamp: number): VectorIndexSnapshot {
  return {
    id: randomUUID(),
    timestamp,
    connectionId: CONN,
    indexName: `idx-${index}`,
    numDocs: index,
    numRecords: 100_000 + index,
    numDeletedDocs: 0,
    indexingFailures: 0,
    indexingFailuresDelta: 0,
    percentIndexed: 1,
    indexingState: 'indexed',
    totalIndexingTime: 0,
    memorySizeMb: 1,
  };
}

function aiCacheSample(index: number, timestamp: number): Omit<StoredAiCacheSample, 'id' | 'connectionId'> {
  return {
    instanceField: `field-${index}`,
    instanceName: `cache-${index}`,
    kind: 'agent_cache',
    timestamp,
    hits: index,
    misses: 2 * index + 1,
    hitRate: null,
    costSavedMicros: 0,
    evictions: 0,
    items: null,
    indexBytes: null,
    threshold: null,
    extra: null,
  };
}

function anomalyEvent(index: number, timestamp: number): StoredAnomalyEvent {
  return {
    id: randomUUID(),
    timestamp,
    metricType: `metric-${index}`,
    anomalyType: 'spike',
    severity: 'warning',
    value: index,
    baseline: index + 0.5,
    stdDev: 0,
    zScore: 0,
    threshold: 3,
    message: `event ${index}`,
    resolved: false,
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
    adapter = new PostgresAdapter({ connectionString: adapterDsn(), schema: SCHEMA });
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

  it('upserts an OTel span collection larger than one statement can carry (4,400 spans)', async () => {
    const spans = Array.from({ length: 4_400 }, (_, index) => otelSpan(index, `first-${index}`));
    await expect(adapter.saveOtelSpans(spans)).resolves.toBe(4_400);

    // Re-saving the same (trace_id, span_id) keys updates them in place.
    const renamed = spans.map((span, index) => ({ ...span, name: `second-${index}` }));
    await expect(adapter.saveOtelSpans(renamed)).resolves.toBe(4_400);

    expect(await count('otel_spans', `span_id LIKE 'span-%'`, [])).toBe(4_400);
    const stored = await pool.query(
      `SELECT span_id, name, duration_ns FROM ${SCHEMA}.otel_spans WHERE span_id IN ('span-0', 'span-4399')
       ORDER BY duration_ns`,
    );
    expect(stored.rows).toEqual([
      { span_id: 'span-0', name: 'second-0', duration_ns: '0' },
      { span_id: 'span-4399', name: 'second-4399', duration_ns: String(4_399 * 1_000) },
    ]);
    expect(await count('otel_spans', `name LIKE 'first-%'`, [])).toBe(0);
  }, 60_000);

  it('saves vector index snapshots over the limit and skips the ones already stored (5,100 rows)', async () => {
    const timestamp = 6_000;
    const snapshots = Array.from({ length: 5_100 }, (_, index) => vectorSnapshot(index, timestamp));
    await expect(adapter.saveVectorIndexSnapshots(snapshots, CONN)).resolves.toBe(5_100);

    // ON CONFLICT (id) DO NOTHING: the 5,100 repeats insert nothing, the 2 new rows count.
    const extra = [vectorSnapshot(5_100, timestamp), vectorSnapshot(5_101, timestamp)];
    await expect(adapter.saveVectorIndexSnapshots([...snapshots, ...extra], CONN)).resolves.toBe(2);

    expect(await count('vector_index_snapshots', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(
      5_102,
    );
    const stored = await pool.query(
      `SELECT index_name, num_docs, num_records FROM ${SCHEMA}.vector_index_snapshots
       WHERE connection_id = $1 AND timestamp = $2 AND index_name IN ('idx-1', 'idx-5099') ORDER BY num_docs`,
      [CONN, timestamp],
    );
    expect(stored.rows.map((row) => [row.index_name, Number(row.num_docs), Number(row.num_records)])).toEqual([
      ['idx-1', 1, 100_001],
      ['idx-5099', 5_099, 105_099],
    ]);
  }, 60_000);

  it('saves AI cache samples over the limit (4,400 rows)', async () => {
    const timestamp = 7_000;
    const samples = Array.from({ length: 4_400 }, (_, index) => aiCacheSample(index, timestamp));
    await expect(adapter.saveAiCacheSamples(samples, CONN)).resolves.toBe(4_400);

    expect(await count('ai_cache_samples', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(4_400);
    const stored = await pool.query(
      `SELECT instance_name, hits, misses FROM ${SCHEMA}.ai_cache_samples
       WHERE connection_id = $1 AND timestamp = $2 AND instance_name IN ('cache-3', 'cache-4399') ORDER BY hits`,
      [CONN, timestamp],
    );
    expect(stored.rows.map((row) => [row.instance_name, Number(row.hits), Number(row.misses)])).toEqual([
      ['cache-3', 3, 7],
      ['cache-4399', 4_399, 8_799],
    ]);
  }, 60_000);

  it('saves anomaly events over the limit (2,000 rows)', async () => {
    const timestamp = 8_000;
    const events = Array.from({ length: 2_000 }, (_, index) => anomalyEvent(index, timestamp));
    await expect(adapter.saveAnomalyEvents(events, CONN)).resolves.toBe(2_000);

    expect(await count('anomaly_events', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(2_000);
    const stored = await pool.query(
      `SELECT metric_type, value, baseline FROM ${SCHEMA}.anomaly_events
       WHERE connection_id = $1 AND timestamp = $2 AND metric_type IN ('metric-2', 'metric-1999') ORDER BY value`,
      [CONN, timestamp],
    );
    expect(stored.rows.map((row) => [row.metric_type, Number(row.value), Number(row.baseline)])).toEqual([
      ['metric-2', 2, 2.5],
      ['metric-1999', 1_999, 1_999.5],
    ]);
  }, 60_000);

  describe('when the connection is lost', () => {
    let warn: jest.SpyInstance;
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);

    beforeEach(() => {
      uncaught.length = 0;
      process.on('uncaughtException', onUncaught);
      warn = jest.spyOn(console, 'warn');
    });
    afterEach(() => {
      process.removeListener('uncaughtException', onUncaught);
      warn.mockRestore();
    });

    const waitFor = async (check: () => Promise<boolean> | boolean, what: string) => {
      const deadline = Date.now() + 10_000;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    it('rejects a multi-batch save whose backend is terminated, without crashing, and keeps the pool usable', async () => {
      const timestamp = 9_000;
      const snapshots = Array.from({ length: 4_000 }, (_, index) => patternSnapshot(index, timestamp));

      // Hold a lock so the save's first batch waits on it, then kill that backend.
      const locker = await pool.connect();
      try {
        await locker.query('BEGIN');
        await locker.query(`LOCK TABLE ${SCHEMA}.key_pattern_snapshots IN ACCESS EXCLUSIVE MODE`);

        const save = adapter.saveKeyPatternSnapshots(snapshots, CONN);
        const outcome = save.then(
          () => null,
          (error: unknown) => error,
        );
        await waitFor(async () => {
          const waiting = await pool.query(
            `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
             WHERE application_name = $1 AND wait_event_type = 'Lock'`,
            [APP_NAME],
          );
          return waiting.rows.some((row) => row.terminated === true);
        }, 'the save to block on the lock');

        const error = await outcome;
        expect(error).toBeInstanceOf(Error);
        await locker.query('ROLLBACK');
      } finally {
        locker.release();
      }

      // The client's 'error' event reached the listener instead of escaping.
      await waitFor(() => warn.mock.calls.some((call) => String(call[0]).includes('during a transaction')), 'the warning');
      expect(uncaught).toEqual([]);
      expect(await count('key_pattern_snapshots', 'connection_id = $1 AND timestamp = $2', [CONN, timestamp])).toBe(0);

      await expect(adapter.saveKeyPatternSnapshots(snapshots, CONN)).resolves.toBe(4_000);
    }, 60_000);

    it('survives the backends of idle pooled connections being terminated', async () => {
      // Make sure the pool holds idle connections, then kill all of them.
      await adapter.saveKeyPatternSnapshots([patternSnapshot(0, 10_000)], CONN);
      await waitFor(async () => {
        const idle = await pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle'`,
          [APP_NAME],
        );
        return idle.rows[0].n > 0;
      }, 'an idle pooled connection');
      await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`, [
        APP_NAME,
      ]);

      await waitFor(() => warn.mock.calls.some((call) => String(call[0]).includes('idle connection error')), 'the warning');
      expect(uncaught).toEqual([]);
      await expect(adapter.saveKeyPatternSnapshots([patternSnapshot(1, 10_000)], CONN)).resolves.toBe(1);
    }, 60_000);
  });
});
