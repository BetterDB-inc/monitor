import { SlowLogAnalyticsService } from '../slowlog-analytics.service';
import { SlowLogMemoryRepository } from '../../storage/adapters/repositories/slowlog.memory.repository';
import type { SlowLogEntry } from '../../common/interfaces/database-port.interface';

// valkey-proxy merges the shards' slow logs, and each shard numbers its own entries.
function entry(id: number, timestamp: number, command: string): SlowLogEntry {
  return {
    id,
    timestamp,
    duration: 20_000,
    command: [command],
    clientAddress: '10.0.9.9:5000',
    clientName: '',
  };
}

type Pollable = { pollConnection(ctx: unknown): Promise<void> };

describe('SlowLogAnalyticsService through valkey-proxy', () => {
  let repo: SlowLogMemoryRepository;
  let service: SlowLogAnalyticsService;
  let log: SlowLogEntry[];

  const ctx = () => ({
    connectionId: 'conn',
    connectionName: 'Conn',
    host: '10.0.0.1',
    port: 7777,
    client: {
      getSlowLog: jest.fn(async () => log),
      getServingEndpoint: () => ({ host: '10.0.0.1', port: 7777 }),
      getConnectionGeneration: () => 1,
      getCapabilities: () => ({ isProxy: true }),
      getInfo: jest.fn(async () => ({ server: { run_id: 'proxy-run' } })),
    },
  });
  const poll = () => (service as unknown as Pollable).pollConnection(ctx());
  const stored = async () =>
    (await repo.getSlowLogEntries({ connectionId: 'conn', limit: 1000 }))
      .map((e) => `${e.id}:${e.command[0]}`)
      .sort();

  function newService(): SlowLogAnalyticsService {
    const storage = {
      saveSlowLogEntries: repo.saveSlowLogEntries.bind(repo),
      getLatestSlowLogId: repo.getLatestSlowLogId.bind(repo),
      hasRunIdLogEntries: async (id: string) => repo.hasRunIdEntries(id),
    };
    const registry = {
      getDefaultId: () => 'conn',
      getAll: () => [],
      on: jest.fn(),
      removeListener: jest.fn(),
    };
    const capabilities = { isAvailable: () => true, recordFailure: () => false };
    const created = new SlowLogAnalyticsService(
      registry as never,
      storage as never,
      {} as never,
      capabilities as never,
    );
    jest.spyOn(created['logger'], 'warn').mockImplementation(() => undefined);
    return created;
  }

  beforeEach(() => {
    repo = new SlowLogMemoryRepository();
    service = newService();
  });

  it('stores entries of different shards that share an id', async () => {
    log = [entry(5, 1000, 'KEYS'), entry(5, 1001, 'SORT'), entry(4, 1002, 'LRANGE')];
    await poll();

    expect(await stored()).toEqual(['4:LRANGE', '5:KEYS', '5:SORT']);
  });

  it('stores a new entry whose id is lower than one already seen', async () => {
    log = [entry(9, 1000, 'KEYS')];
    await poll();
    log = [entry(9, 1000, 'KEYS'), entry(2, 1005, 'SORT')];
    await poll();

    expect(await stored()).toEqual(['2:SORT', '9:KEYS']);
  });

  it('stores nothing twice, also after a restart', async () => {
    log = [entry(1, 1000, 'KEYS'), entry(1, 1001, 'SORT')];
    await poll();
    await poll();
    service = newService();
    await poll();

    expect(await stored()).toEqual(['1:KEYS', '1:SORT']);
  });
});
