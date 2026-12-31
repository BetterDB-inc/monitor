import { EventEmitter } from 'events';
import type { Pool } from 'pg';
import { PostgresAdapter } from '../postgres.adapter';
import {
  MAX_BIND_PARAMS,
  insertBatches,
  rowsPerInsert,
  valuesPlaceholders,
} from '../postgres-insert-batches';
import type { StoredAnomalyEvent } from '../../../common/interfaces/storage-port.interface';

describe('postgres insert batches', () => {
  it('fits as many whole rows as the parameter limit allows', () => {
    expect(MAX_BIND_PARAMS).toBe(65_535);
    expect(rowsPerInsert(20)).toBe(3_276);
    expect(rowsPerInsert(13)).toBe(5_041);
    expect(rowsPerInsert(1)).toBe(65_535);
    expect(rowsPerInsert(MAX_BIND_PARAMS)).toBe(1);
  });

  it('rejects a column count no statement can carry', () => {
    expect(() => rowsPerInsert(0)).toThrow();
    expect(() => rowsPerInsert(2.5)).toThrow();
    expect(() => rowsPerInsert(MAX_BIND_PARAMS + 1)).toThrow();
  });

  it('splits rows at the batch boundary, keeping order', () => {
    const rows = (count: number) => Array.from({ length: count }, (_, index) => index);
    expect(insertBatches(rows(0), 20)).toEqual([]);
    expect(insertBatches(rows(3_276), 20).map((batch) => batch.length)).toEqual([3_276]);
    expect(insertBatches(rows(3_277), 20).map((batch) => batch.length)).toEqual([3_276, 1]);
    expect(insertBatches(rows(6_553), 20).map((batch) => batch.length)).toEqual([3_276, 3_276, 1]);
    expect(insertBatches(rows(7), 3, 9)).toEqual([[0, 1, 2], [3, 4, 5], [6]]);
  });

  it('numbers placeholders from $1 row after row', () => {
    expect(valuesPlaceholders(2, 3)).toBe('($1, $2, $3), ($4, $5, $6)');
    expect(valuesPlaceholders(1, 1)).toBe('($1)');
  });
});

describe('PostgresAdapter batched multi-row inserts', () => {
  type Call = { sql: string; params: unknown[] | undefined };

  // rowCount is the rows one statement carried (its params / its columns), as
  // PostgreSQL reports for an insert where every row lands.
  function adapterWith(columns: number, failOnInsert?: number) {
    const rowCount = (params?: unknown[]) => (params ? params.length / columns : 0);
    const poolCalls: Call[] = [];
    const clientCalls: Call[] = [];
    const release = jest.fn();
    let inserts = 0;
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        clientCalls.push({ sql, params });
        if (/^\s*INSERT/i.test(sql) && ++inserts === failOnInsert) throw new Error('insert failed');
        return { rowCount: rowCount(params), rows: [] };
      }),
      release,
    };
    const pool = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        poolCalls.push({ sql, params });
        return { rowCount: rowCount(params), rows: [] };
      }),
      connect: jest.fn(async () => client),
    };
    const adapter = new PostgresAdapter({ connectionString: 'postgres://unused' });
    (adapter as unknown as { pool: typeof pool }).pool = pool;
    return { adapter, poolCalls, clientCalls, release };
  }

  const anomaly = (id: string): StoredAnomalyEvent => ({
    id,
    timestamp: 1_700_000_000_000,
    metricType: 'command_p99',
    anomalyType: 'spike',
    severity: 'warning',
    value: 900,
    baseline: 300,
    stdDev: 0,
    zScore: 0,
    threshold: 3,
    message: 'P99 regression',
    resolved: false,
  });

  const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `row-${index}` }));

  // Each save, its column count and a row count one past what one statement can carry.
  const saves: Array<[string, number, (adapter: PostgresAdapter, count: number) => Promise<number>]> = [
    ['saveKeyPatternSnapshots', 20, (a, n) => a.saveKeyPatternSnapshots(rows(n) as never, 'conn')],
    ['saveClientSnapshot', 20, (a, n) => a.saveClientSnapshot(rows(n) as never, 'conn')],
    ['saveHotKeys', 13, (a, n) => a.saveHotKeys(rows(n) as never, 'conn')],
    ['saveAiCacheSamples', 15, (a, n) => a.saveAiCacheSamples(rows(n) as never, 'conn')],
    ['saveVectorIndexSnapshots', 13, (a, n) => a.saveVectorIndexSnapshots(rows(n) as never, 'conn')],
    [
      'saveOtelSpans',
      15,
      (a, n) =>
        a.saveOtelSpans(
          Array.from({ length: n }, (_, index) => ({ traceId: 't', spanId: `s${index}` })) as never,
        ),
    ],
    [
      'saveAnomalyEvents',
      33,
      (a, n) => a.saveAnomalyEvents(Array.from({ length: n }, (_, index) => anomaly(`e${index}`)), 'conn'),
    ],
  ];

  describe.each(saves)('%s', (_name, columns, save) => {
    const overLimit = Math.floor(MAX_BIND_PARAMS / columns) + 1;

    it('keeps one statement on the pool when the rows fit', async () => {
      const { adapter, poolCalls } = adapterWith(columns);
      await expect(save(adapter, 3)).resolves.toBe(3);
      const inserts = poolCalls.filter((call) => /^\s*INSERT/i.test(call.sql));
      expect(inserts).toHaveLength(1);
      expect(inserts[0].params).toHaveLength(3 * columns);
    });

    it('splits a collection over the parameter limit into statements under it, in one transaction', async () => {
      const { adapter, poolCalls, clientCalls, release } = adapterWith(columns);
      // Every save resolves to the rows it stored: either the rows passed in or
      // the rowCount summed over the batches. Both equal overLimit here.
      await expect(save(adapter, overLimit)).resolves.toBe(overLimit);

      expect(poolCalls.filter((call) => /^\s*INSERT/i.test(call.sql))).toHaveLength(0);
      expect(clientCalls[0].sql).toBe('BEGIN');
      expect(clientCalls[clientCalls.length - 1].sql).toBe('COMMIT');
      const inserts = clientCalls.slice(1, -1);
      expect(inserts).toHaveLength(2);
      for (const insert of inserts) {
        const params = insert.params ?? [];
        expect(params.length).toBeLessThanOrEqual(MAX_BIND_PARAMS);
        const indexes = (insert.sql.match(/\$\d+/g) ?? []).map((token) => Number(token.slice(1)));
        expect(Math.max(...indexes)).toBe(params.length);
      }
      expect(inserts.reduce((total, insert) => total + (insert.params?.length ?? 0), 0)).toBe(
        overLimit * columns,
      );
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('rolls back every batch when a later one fails', async () => {
      const { adapter, clientCalls, release } = adapterWith(columns, 2);
      await expect(save(adapter, overLimit)).rejects.toThrow('insert failed');
      expect(clientCalls.map((call) => call.sql.trim().split(/\s/)[0])).toEqual([
        'BEGIN',
        'INSERT',
        'INSERT',
        'ROLLBACK',
      ]);
      expect(release).toHaveBeenCalledTimes(1);
    });
  });
});

describe('PostgresAdapter transaction on a lost connection', () => {
  // A real EventEmitter: emit('error') with no listener throws, which is what
  // crashes the process when a checked-out client's backend dies.
  const createPool = (adapter: PostgresAdapter) =>
    (adapter as unknown as { createPool(config: object): Pool }).createPool({
      connectionString: 'postgres://unused',
    });

  it('gives every client the pool creates an error listener that logs once', async () => {
    const adapter = new PostgresAdapter({ connectionString: 'postgres://unused' });
    const pool = createPool(adapter);
    const client = new EventEmitter();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool.emit('connect', client);
      expect(client.listenerCount('error')).toBe(1);
      // A dying backend emits twice: its FATAL message, then the socket closing.
      expect(() => client.emit('error', new Error('terminating connection'))).not.toThrow();
      expect(() => client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('PostgreSQL connection error: terminating connection');
      // pg-pool re-emits an idle client's error on the pool; already logged above.
      expect(() => pool.emit('error', new Error('idle'), client)).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      await pool.end();
    }
  });

  it('destroys the client when ROLLBACK fails after the connection is lost', async () => {
    const lost = new Error('Connection terminated unexpectedly');
    const rollbackFailed = new Error('Client was closed and is not queryable');
    const client = Object.assign(new EventEmitter(), {
      query: jest.fn(async (sql: string) => {
        if (sql === 'BEGIN') return { rowCount: 0, rows: [] };
        if (sql === 'ROLLBACK') throw rollbackFailed;
        client.emit('error', lost);
        throw lost;
      }),
      release: jest.fn(),
    });
    const adapter = new PostgresAdapter({ connectionString: 'postgres://unused' });
    const realPool = createPool(adapter);
    realPool.emit('connect', client);
    const pool = { query: jest.fn(), connect: jest.fn(async () => client) };
    (adapter as unknown as { pool: typeof pool }).pool = pool;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const rows = Array.from({ length: Math.floor(MAX_BIND_PARAMS / 13) + 1 }, (_, index) => ({
        id: `row-${index}`,
      }));
      await expect(adapter.saveHotKeys(rows as never, 'conn')).rejects.toBe(lost);

      expect(client.release).toHaveBeenCalledTimes(1);
      expect(client.release).toHaveBeenCalledWith(rollbackFailed);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(lost.message));
    } finally {
      warn.mockRestore();
      await realPool.end();
    }
  });

  it('returns the client to the pool when ROLLBACK succeeds', async () => {
    const client = {
      query: jest.fn(async (sql: string) => {
        if (/^\s*INSERT/i.test(sql)) throw new Error('insert failed');
        return { rowCount: 0, rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { query: jest.fn(), connect: jest.fn(async () => client) };
    const adapter = new PostgresAdapter({ connectionString: 'postgres://unused' });
    (adapter as unknown as { pool: typeof pool }).pool = pool;
    const rows = Array.from({ length: Math.floor(MAX_BIND_PARAMS / 13) + 1 }, (_, index) => ({
      id: `row-${index}`,
    }));
    await expect(adapter.saveHotKeys(rows as never, 'conn')).rejects.toThrow('insert failed');
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
});
