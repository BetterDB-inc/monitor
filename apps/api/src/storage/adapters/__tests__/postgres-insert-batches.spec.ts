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

  function adapterWith(failOnInsert?: number) {
    const poolCalls: Call[] = [];
    const clientCalls: Call[] = [];
    const release = jest.fn();
    let inserts = 0;
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        clientCalls.push({ sql, params });
        if (/^\s*INSERT/i.test(sql) && ++inserts === failOnInsert) throw new Error('insert failed');
        return { rowCount: params ? params.length : 0, rows: [] };
      }),
      release,
    };
    const pool = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        poolCalls.push({ sql, params });
        return { rowCount: params ? params.length : 0, rows: [] };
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
      const { adapter, poolCalls } = adapterWith();
      await save(adapter, 3);
      const inserts = poolCalls.filter((call) => /^\s*INSERT/i.test(call.sql));
      expect(inserts).toHaveLength(1);
      expect(inserts[0].params).toHaveLength(3 * columns);
    });

    it('splits a collection over the parameter limit into statements under it, in one transaction', async () => {
      const { adapter, poolCalls, clientCalls, release } = adapterWith();
      await save(adapter, overLimit);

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
      const { adapter, clientCalls, release } = adapterWith(2);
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
