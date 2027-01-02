import { AiObservabilityService } from '../ai-observability.service';
import type { AiInstance } from '@betterdb/shared';
import type { DiscoveryReaderService } from '../discovery-reader.service';
import type { ConnectionRegistry } from '../../connections/connection-registry.service';
import type { StoragePort } from '../../common/interfaces/storage-port.interface';
import type { AiKeyRouter, KeyReader } from '../ai-key-router.service';

type Saved = Omit<import('@betterdb/shared').StoredAiCacheSample, 'id' | 'connectionId'>[];

function makeService(opts: {
  instances: AiInstance[];
  call: (cmd: string, args: string[]) => unknown;
  hasVectorSearch?: boolean;
  indexInfo?: { numDocs: number; memorySizeMb: number };
  ownedBySeed?: boolean;
  reader?: KeyReader;
}) {
  const saved: Saved[] = [];
  const storage = {
    saveAiCacheSamples: jest.fn(async (s: Saved) => {
      saved.push(s);
      return s.length;
    }),
    getAiCacheHistory: jest.fn(async () => []),
    pruneOldAiCacheSamples: jest.fn(async () => 0),
    pruneOldOtelSpans: jest.fn(async () => 0),
  } as unknown as StoragePort;

  const client = {
    call: async (cmd: string, args: string[]) => opts.call(cmd, args),
    getCapabilities: () => ({ hasVectorSearch: opts.hasVectorSearch ?? false }),
    getVectorIndexInfo: async () => opts.indexInfo ?? { numDocs: 0, memorySizeMb: 0 },
  };
  const registry = { get: jest.fn(() => client) } as unknown as ConnectionRegistry;
  const discovery = {
    discoverWithClient: jest.fn(async () => opts.instances),
    discover: jest.fn(async () => opts.instances),
    forget: jest.fn(),
    idle: jest.fn(),
  } as unknown as DiscoveryReaderService;
  // Outside cluster mode the router hands the connection's own client back.
  const keys = {
    ownedBySeed: jest.fn(() => opts.ownedBySeed ?? false),
    readerFor: jest.fn(() => opts.reader ?? client),
    registryOwner: jest.fn((id: string) => id),
    databaseOf: jest.fn(() => 3),
    forget: jest.fn(),
  } as unknown as AiKeyRouter;

  const retentionPolicy = { getSampleRetentionMs: () => 7 * 24 * 60 * 60 * 1000 } as any;
  const svc = new AiObservabilityService(registry, storage, discovery, retentionPolicy, keys);
  const ctx = { connectionId: 'c1', connectionName: 'c1', client, host: 'h', port: 6379 } as any;
  return { svc, ctx, saved, storage, discovery, keys };
}

const agentCache: AiInstance = {
  field: 'app',
  kind: 'agent_cache',
  name: 'app',
  version: '1',
  capabilities: [],
  statsKey: 'app:__stats',
  alive: true,
  heartbeat: 'alive',
};

const poll = (svc: AiObservabilityService, ctx: unknown) =>
  (svc as unknown as { pollConnection(ctx: unknown): Promise<void> }).pollConnection(ctx);

describe('AiObservabilityService.pollConnection', () => {
  it('aggregates agent_cache llm+tool counters and saves a sample', async () => {
    const { svc, ctx, saved } = makeService({
      instances: [agentCache],
      call: (cmd) =>
        cmd === 'HGETALL'
          ? ['llm:hits', '80', 'llm:misses', '20', 'tool:hits', '10', 'tool:misses', '5', 'cost_saved_micros', '5000000']
          : [],
    });

    await (svc as any).pollConnection(ctx);

    expect(saved).toHaveLength(1);
    const s = saved[0][0];
    expect(s.kind).toBe('agent_cache');
    expect(s.hits).toBe(90); // 80 + 10
    expect(s.misses).toBe(25); // 20 + 5
    expect(s.costSavedMicros).toBe(5_000_000);
    expect(s.hitRate).toBeCloseTo(90 / 115); // cumulative hits / (hits + misses)
    expect(JSON.parse(s.extra as string).session).toEqual({ reads: 0, writes: 0 });
  });

  it('records the cumulative hit rate (stable across polls, not a per-tick delta)', async () => {
    const { svc, ctx, saved } = makeService({
      instances: [agentCache],
      call: (cmd) =>
        cmd === 'HGETALL'
          ? ['llm:hits', '80', 'llm:misses', '20', 'tool:hits', '0', 'tool:misses', '0']
          : [],
    });

    await (svc as any).pollConnection(ctx);

    expect(saved[0][0].hitRate).toBeCloseTo(0.8); // 80 / (80 + 20), regardless of prior polls
  });

  it('records a null hit rate when there is no traffic', async () => {
    const { svc, ctx, saved } = makeService({
      instances: [agentCache],
      call: (cmd) => (cmd === 'HGETALL' ? ['llm:hits', '0', 'llm:misses', '0'] : []),
    });

    await (svc as any).pollConnection(ctx);

    expect(saved[0][0].hitRate).toBeNull(); // hits + misses === 0
  });

  it('reads FT.INFO for memory item count and index bytes', async () => {
    const memInstance: AiInstance = {
      field: 'app:mem',
      kind: 'agent_memory',
      name: 'app',
      version: '1',
      capabilities: [],
      statsKey: 'app:__mem_stats',
      indexName: 'app:mem:idx',
      alive: true,
      heartbeat: 'alive',
    };
    const { svc, ctx, saved } = makeService({
      instances: [memInstance],
      hasVectorSearch: true,
      indexInfo: { numDocs: 4200, memorySizeMb: 2 },
      call: (cmd) => {
        if (cmd === 'HGETALL') return ['evictions', '7', 'recall.threshold', '0.4'];
        return [];
      },
    });

    await (svc as any).pollConnection(ctx);

    const s = saved[0][0];
    expect(s.kind).toBe('agent_memory');
    expect(s.evictions).toBe(7);
    expect(s.items).toBe(4200);
    expect(s.indexBytes).toBe(2 * 1024 * 1024);
    expect(s.threshold).toBeCloseTo(0.4);
  });

  it('self-prunes locally when not in cloud mode, but not under CLOUD_MODE', async () => {
    const { svc, ctx, storage } = makeService({
      instances: [agentCache],
      call: (cmd) => (cmd === 'HGETALL' ? ['llm:hits', '1', 'llm:misses', '0'] : []),
    });
    const prune = storage.pruneOldAiCacheSamples as jest.Mock;
    // The first prune is deferred by one interval after boot; simulate that
    // interval having elapsed.
    (svc as any).lastPruneAt = 0;

    const prev = process.env.CLOUD_MODE;
    process.env.CLOUD_MODE = 'true';
    await (svc as any).pollConnection(ctx);
    expect(prune).not.toHaveBeenCalled(); // cloud sweep owns retention

    delete process.env.CLOUD_MODE;
    const before = Date.now();
    await (svc as any).pollConnection(ctx);
    expect(prune).toHaveBeenCalledTimes(1); // self-hosted trims locally
    const otelPrune = storage.pruneOldOtelSpans as jest.Mock;
    expect(otelPrune).toHaveBeenCalledTimes(1); // spans age out on the same cycle
    const cutoff = otelPrune.mock.calls[0][0];
    const window = 7 * 24 * 60 * 60 * 1000;
    expect(cutoff).toBeGreaterThanOrEqual(before - window);
    expect(cutoff).toBeLessThanOrEqual(Date.now() - window);
    if (prev !== undefined) process.env.CLOUD_MODE = prev;
  });

  it('falls back to the default poll interval for an invalid AI_OBS_POLL_INTERVAL_MS', async () => {
    const prev = process.env.AI_OBS_POLL_INTERVAL_MS;
    for (const bad of ['', '0', '-5', 'abc']) {
      process.env.AI_OBS_POLL_INTERVAL_MS = bad;
      const { svc } = makeService({ instances: [], call: () => [] });
      expect((svc as any).getIntervalMs()).toBe(15_000); // default, not NaN/0/negative
    }
    process.env.AI_OBS_POLL_INTERVAL_MS = '500'; // below the floor
    const { svc } = makeService({ instances: [], call: () => [] });
    expect((svc as any).getIntervalMs()).toBe(1_000); // floored
    if (prev !== undefined) process.env.AI_OBS_POLL_INTERVAL_MS = prev;
    else delete process.env.AI_OBS_POLL_INTERVAL_MS;
  });

  it('saves nothing when no instances are discovered, but still prunes locally', async () => {
    const prev = process.env.CLOUD_MODE;
    delete process.env.CLOUD_MODE;
    const { svc, ctx, storage } = makeService({ instances: [], call: () => [] });
    (svc as any).lastPruneAt = 0; // deferred first interval elapsed
    await (svc as any).pollConnection(ctx);
    expect(storage.saveAiCacheSamples).not.toHaveBeenCalled();
    // Prune runs before the early return, so removed libraries' samples still age out.
    expect(storage.pruneOldAiCacheSamples).toHaveBeenCalledTimes(1);
    if (prev !== undefined) process.env.CLOUD_MODE = prev;
  });

  it('reads the stats key through the cluster reader, not the node the connection is attached to', async () => {
    const reader = {
      call: jest.fn(async () => ['llm:hits', '7', 'llm:misses', '3']),
    };
    const { svc, ctx, saved, keys, discovery } = makeService({
      instances: [agentCache],
      call: () => {
        throw new Error('MOVED 14057 10.0.0.3:6379');
      },
      reader,
    });

    await poll(svc, ctx);

    expect(keys.readerFor).toHaveBeenCalledWith('c1', ctx.client);
    expect(reader.call).toHaveBeenCalledWith('HGETALL', ['app:__stats']);
    expect(discovery.discoverWithClient).toHaveBeenCalledWith(reader, { connectionId: 'c1', owner: 'c1', database: 3 });
    expect(saved).toHaveLength(1);
    expect(saved[0][0].hits).toBe(7);
    expect(saved[0][0].misses).toBe(3);
  });

  it('polls nothing on a member its cluster seed samples, but still prunes locally', async () => {
    const prev = process.env.CLOUD_MODE;
    delete process.env.CLOUD_MODE;
    const call = jest.fn(() => ['llm:hits', '7']);
    const { svc, ctx, storage, discovery } = makeService({
      instances: [agentCache],
      call,
      ownedBySeed: true,
    });
    (svc as unknown as { lastPruneAt: number }).lastPruneAt = 0; // deferred first interval elapsed
    await poll(svc, ctx);
    expect(discovery.discoverWithClient).not.toHaveBeenCalled();
    expect(discovery.idle).toHaveBeenCalledWith('c1');
    expect(call).not.toHaveBeenCalled();
    expect(storage.saveAiCacheSamples).not.toHaveBeenCalled();
    expect(storage.pruneOldAiCacheSamples).toHaveBeenCalledTimes(1);
    if (prev !== undefined) process.env.CLOUD_MODE = prev;
  });

  it("reads with the memory of the seed whose registry a member reads", async () => {
    const { svc, ctx, discovery, keys } = makeService({ instances: [], call: () => null });
    (keys.registryOwner as jest.Mock).mockReturnValue('seed');

    await poll(svc, ctx);

    expect(discovery.discoverWithClient).toHaveBeenCalledWith(ctx.client, {
      connectionId: 'c1',
      owner: 'seed',
      database: 3,
    });
    expect(keys.databaseOf).toHaveBeenCalledWith('c1');
  });

  it('drops what a removed connection kept of heartbeats', () => {
    const { svc, discovery, keys } = makeService({ instances: [], call: () => null });

    (svc as unknown as { onConnectionRemoved(id: string): void }).onConnectionRemoved('c1');

    expect(keys.forget).toHaveBeenCalledWith('c1');
    expect(discovery.forget).toHaveBeenCalledWith('c1');
  });
});
