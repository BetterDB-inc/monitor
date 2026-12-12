import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';
import { PostgresAdapter } from '../postgres.adapter';
import type {
  StoragePort,
  StoredAnomalyEvent,
} from '../../../common/interfaces/storage-port.interface';

const postgres = adapters.find(([name]) => name === 'PostgresAdapter');
const POSTGRES_DSN =
  process.env.ANOMALY_STORAGE_POSTGRES_TEST_DSN ??
  'postgres://betterdb:devpassword@localhost:5433/betterdb';

(postgres ? describe : describe.skip)('Postgres adapter factory', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('drops the schema and rethrows when initialize fails', async () => {
    const original = PostgresAdapter.prototype.initialize;
    let schema = '';
    jest.spyOn(PostgresAdapter.prototype, 'initialize').mockImplementationOnce(async function (
      this: PostgresAdapter,
    ) {
      schema = (this as unknown as { config: { schema: string } }).config.schema;
      await original.call(this);
      throw new Error('initialize failed');
    });

    await expect(postgres![1]()).rejects.toThrow('initialize failed');

    const pool = new Pool({ connectionString: POSTGRES_DSN });
    try {
      const { rows } = await pool.query(
        'SELECT 1 FROM information_schema.schemata WHERE schema_name = $1',
        [schema],
      );
      expect(schema).not.toBe('');
      expect(rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});

const aboutEvent = (label: string, connectionId: string, nodeId?: string): StoredAnomalyEvent => ({
  id: randomUUID(),
  timestamp: 1000,
  metricType: 'connections',
  anomalyType: 'spike',
  severity: 'warning',
  value: 10,
  baseline: 1,
  stdDev: 1,
  zScore: 9,
  threshold: 3,
  message: label,
  resolved: false,
  connectionId,
  ...(nodeId ? { node: { nodeId, address: `${nodeId}:6379`, role: 'primary' as const } } : {}),
});

describe.each<[string, AdapterFactory]>(adapters)(
  'anomaly events about a node (%s)',
  (_name, makeAdapter) => {
    let storage: StoragePort;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ storage, cleanup } = await makeAdapter());
      for (const [id, connectionId, nodeId] of [
        ['seed-n1', 'seed', 'n1'],
        ['seed-n2', 'seed', 'n2'],
        ['own', 'c1', undefined],
        ['other-n1', 'other', 'n1'],
      ] as const) {
        await storage.saveAnomalyEvent(aboutEvent(id, connectionId, nodeId), connectionId);
      }
    });

    afterEach(async () => {
      await cleanup();
    });

    const ids = async (options: Parameters<StoragePort['getAnomalyEvents']>[0]) =>
      (await storage.getAnomalyEvents(options)).map((e) => e.message).sort();

    it('aboutNode adds sibling rows about the node', async () => {
      expect(
        await ids({ connectionId: 'c1', aboutNode: { nodeId: 'n1', connectionIds: ['seed'] } }),
      ).toEqual(['own', 'seed-n1']);
    });

    it.each([
      ['text that is not JSON', 'n1'],
      ['an object without an address', '{"nodeId":"n1","role":"primary"}'],
      ['a list', '[{"nodeId":"n1","address":"n1:6379","role":"primary"}]'],
      ['cut-off JSON', '{"nodeId":"n1","address":"'],
      ['JSON with a trailing comma', '{"nodeId":"n1","address":"x",}'],
      [
        'another node with this node nested inside',
        '{"inner":{"nodeId":"n1","address":"x"},"nodeId":"n2","address":"y"}',
      ],
      ['an object whose node id is not a string', '{"nodeId":["n1"],"address":"x"}'],
    ])('aboutNode skips a sibling row whose node is %s', async (_name, stored) => {
      const raw = storage as unknown as {
        db?: { prepare(sql: string): { run(...params: unknown[]): unknown } } | null;
        pool?: { query(sql: string, params: unknown[]): Promise<unknown> } | null;
      };
      if (raw.db) raw.db.prepare('UPDATE anomaly_events SET node = ? WHERE message = ?').run(stored, 'seed-n1');
      else if (raw.pool) await raw.pool.query('UPDATE anomaly_events SET node = $1 WHERE message = $2', [stored, 'seed-n1']);
      else return;
      expect(
        await ids({ connectionId: 'c1', aboutNode: { nodeId: 'n1', connectionIds: ['seed'] } }),
      ).toEqual(['own']);
    });

    it('aboutNode without connectionId is ignored', async () => {
      expect(await ids({ aboutNode: { nodeId: 'n1', connectionIds: ['seed'] } })).toEqual([
        'other-n1',
        'own',
        'seed-n1',
        'seed-n2',
      ]);
    });
  },
);
