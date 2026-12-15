import { PostgresAdapter } from '../postgres.adapter';
import type { StoredAnomalyEvent } from '../../../common/interfaces/storage-port.interface';

describe('PostgresAdapter anomaly batch save', () => {
  const event = (id: string, overrides: Partial<StoredAnomalyEvent> = {}): StoredAnomalyEvent => ({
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
    ...overrides,
  });

  const adapterWith = (query: jest.Mock) => {
    const adapter = new PostgresAdapter({ connectionString: 'postgres://unused' });
    (adapter as unknown as { pool: { query: jest.Mock } }).pool = { query };
    return adapter;
  };

  it('writes each row of a batch exactly as a single save writes it', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 1 });
    const adapter = adapterWith(query);
    const first = event('a', { scopeId: 'scope-1', dedupeKey: 'k' });
    const second = event('b', { node: { nodeId: 'n', address: '10.0.0.1:6379', role: 'primary' } });

    await adapter.saveAnomalyEvent(first, 'conn');
    await adapter.saveAnomalyEvent(second, 'conn');
    await adapter.saveAnomalyEvents([first, second], 'conn');

    const [[single, firstParams], [, secondParams], [batch, batchParams]] = query.mock.calls;
    expect(batchParams).toEqual([...firstParams, ...secondParams]);
    const rows = (sql: string) => sql.slice(sql.indexOf('VALUES'), sql.indexOf('ON CONFLICT'));
    expect(rows(batch).match(/\$\d+/g)).toEqual(
      batchParams.map((_: unknown, index: number) => `$${index + 1}`),
    );
    expect(batch.replace(rows(batch), '')).toBe(single.replace(rows(single), ''));
  });
});
