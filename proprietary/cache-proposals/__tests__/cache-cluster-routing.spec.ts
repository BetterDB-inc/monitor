import calculateSlot from 'cluster-key-slot';
import { REGISTRY_KEY, heartbeatKeyFor } from '@betterdb/shared';
import { AiKeyRouter } from '@app/ai-observability/ai-key-router.service';
import type { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type {
  ClusterDiscoveryService,
  DiscoveredNode,
} from '@app/cluster/cluster-discovery.service';
import { McpMemoryService } from '@app/mcp/memory/mcp-memory.service';
import { CacheResolverService } from '../cache-resolver.service';
import { CacheReadonlyService } from '../cache-readonly.service';
import { CacheProposalService } from '../cache-proposal.service';

// A cache whose registry, heartbeat and stats keys are on three primaries,
// read through a seed (n1) that owns only the heartbeat's slot.
const NAME = 'betterdb-repro-6';
const RANGES: Record<string, [number, number]> = {
  n1: [0, 5460],
  n2: [5461, 10922],
  n3: [10923, 16383],
};
const ownerOf = (key: string) =>
  Object.keys(RANGES).find((id) => {
    const slot = calculateSlot(key);
    return slot >= RANGES[id][0] && slot <= RANGES[id][1];
  }) as string;

// `down` lists the nodes that refuse every command.
function makeCluster(data: Record<string, unknown>, down: string[] = []) {
  const calls: Array<{ node: string; command: string; key: string }> = [];
  const raw = (node: string) => ({
    options: { db: 0 },
    call: async (command: string, key: string) => {
      calls.push({ node, command, key });
      if (down.includes(node)) throw new Error('connect ECONNREFUSED');
      if (ownerOf(key) !== node) throw new Error(`MOVED ${calculateSlot(key)} 10.0.0.9:6379`);
      return data[key] ?? null;
    },
  });
  const own = raw('n1');
  const seed = {
    call: (command: string, args: string[]) => own.call(command, args[0]),
    getClient: () => own,
    getCapabilities: () => ({ clusterEnabled: true }),
  };
  const registry = {
    get: () => seed,
    getConfig: () => ({ id: 'seed', name: 'seed', host: '10.0.0.1' }),
    getDefaultId: () => 'seed',
  } as unknown as ConnectionRegistry;
  const nodes = Object.keys(RANGES).map((id) => ({
    id,
    address: `10.0.0.${id.slice(1)}:6379@16379`,
    role: 'master',
    slots: [RANGES[id]],
    flags: id === 'n1' ? ['myself', 'master'] : ['master'],
  })) as unknown as DiscoveredNode[];
  const clusterDiscovery = {
    discoverNodes: async () => nodes,
    forgetTopology: () => undefined,
    getNodeConnection: async (id: string) => raw(id),
  } as unknown as ClusterDiscoveryService;
  return { keys: new AiKeyRouter(registry, clusterDiscovery), calls };
}

const marker = (type: string) =>
  JSON.stringify({
    type,
    prefix: NAME,
    version: '1',
    protocol_version: 1,
    stats_key: `${NAME}:__stats`,
  });

describe('cache and memory reads on a cluster', () => {
  it('places the keys on three primaries', () => {
    expect([REGISTRY_KEY, heartbeatKeyFor(NAME), `${NAME}:__stats`].map(ownerOf)).toEqual([
      'n2',
      'n1',
      'n3',
    ]);
  });

  it('resolves a cache through a seed that owns neither its registry nor its stats', async () => {
    const { keys, calls } = makeCluster({
      [REGISTRY_KEY]: marker('agent_cache'),
      [heartbeatKeyFor(NAME)]: '2026-12-22T00:00:00.000Z',
    });
    const resolver = new CacheResolverService(keys);

    const cache = await resolver.resolveCacheByName('seed', NAME);

    expect(cache).toMatchObject({ name: NAME, type: 'agent_cache' });
    expect(calls.map((c) => `${c.node} ${c.command}`)).toEqual(['n2 HGET']);
  });

  it('resolves a cache while the primary that owns its heartbeat is down', async () => {
    const { keys } = makeCluster({ [REGISTRY_KEY]: marker('agent_cache') }, ['n1']);

    const cache = await new CacheResolverService(keys).resolveCacheByName('seed', NAME);

    expect(cache).toMatchObject({ name: NAME, type: 'agent_cache' });
  });

  it('answers from the kept entry until asked to read the registry again', async () => {
    const { keys, calls } = makeCluster({ [REGISTRY_KEY]: marker('agent_cache') });
    const resolver = new CacheResolverService(keys);
    await resolver.resolveCacheByName('seed', NAME);
    await resolver.resolveCacheByName('seed', NAME);
    expect(calls.filter((c) => c.command === 'HGET')).toHaveLength(1);

    await resolver.resolveCacheByName('seed', NAME, true);

    expect(calls.filter((c) => c.command === 'HGET')).toHaveLength(2);
  });

  it('lists the caches with their stats', async () => {
    const { keys } = makeCluster({
      [REGISTRY_KEY]: [NAME, marker('agent_cache')],
      [heartbeatKeyFor(NAME)]: '2026-12-22T00:00:00.000Z',
      [`${NAME}:__stats`]: ['llm:hits', '7', 'llm:misses', '3'],
    });
    const service = new CacheReadonlyService(
      keys,
      new CacheResolverService(keys),
      {} as never,
      {} as never,
    );

    const [entry] = await service.listCaches('seed');

    expect(entry).toMatchObject({ name: NAME, status: 'live', total_ops: 10, hit_rate: 0.7 });
  });

  it('lists a cache whose heartbeat it cannot read as unknown, and the others as before', async () => {
    const OTHER = 'qa';
    const { keys } = makeCluster(
      {
        [REGISTRY_KEY]: [NAME, marker('agent_cache'), OTHER, marker('agent_cache').replaceAll(NAME, OTHER)],
        [`${NAME}:__stats`]: ['llm:hits', '7', 'llm:misses', '3'],
      },
      ['n1'],
    );
    // The other cache's heartbeat is on a primary that answers, and has expired.
    expect(ownerOf(heartbeatKeyFor(OTHER))).not.toBe('n1');
    const service = new CacheReadonlyService(
      keys,
      new CacheResolverService(keys),
      {} as never,
      {} as never,
    );

    const entries = await service.listCaches('seed');

    expect(entries.map((e) => [e.name, e.status])).toEqual([
      [NAME, 'unknown'],
      [OTHER, 'stale'],
    ]);
    expect(entries[0]).toMatchObject({ total_ops: 10, hit_rate: 0.7 });
  });

  it('lists a cache whose stats it cannot read with the reason, and the others as before', async () => {
    // support's stats are on n1, the seed's own node, which is down; its heartbeat is on n2.
    const OTHER = 'support';
    expect([ownerOf(`${OTHER}:__stats`), ownerOf(heartbeatKeyFor(OTHER))]).toEqual(['n1', 'n2']);
    const { keys } = makeCluster(
      {
        [REGISTRY_KEY]: [NAME, marker('agent_cache'), OTHER, marker('agent_cache').replaceAll(NAME, OTHER)],
        [`${NAME}:__stats`]: ['llm:hits', '7', 'llm:misses', '3'],
        [heartbeatKeyFor(OTHER)]: '2026-12-22T00:00:00.000Z',
      },
      ['n1'],
    );
    const service = new CacheReadonlyService(
      keys,
      new CacheResolverService(keys),
      {} as never,
      {} as never,
    );

    const [first, other] = await service.listCaches('seed');

    expect(first).toMatchObject({ name: NAME, status: 'unknown', total_ops: 10, hit_rate: 0.7 });
    expect(first.stats_unread).toBeUndefined();
    expect(other).toMatchObject({ name: OTHER, status: 'live' });
    // Left out, not null: an older MCP client would show null as a 0% hit rate.
    expect(other).not.toHaveProperty('hit_rate');
    expect(other).not.toHaveProperty('total_ops');
    expect(other.stats_unread).toContain('ECONNREFUSED');
  });

  it('reads the threshold a proposal starts from', async () => {
    const { keys, calls } = makeCluster({ [`${NAME}:__config`]: ['threshold', '0.12'] });
    const service = new CacheProposalService(
      {} as never,
      {} as never,
      undefined,
      {} as ConnectionRegistry,
      keys,
    );
    const read = (
      service as unknown as {
        readCurrentThreshold(
          id: string,
          cache: { prefix: string },
          category: null,
        ): Promise<number>;
      }
    ).readCurrentThreshold('seed', { prefix: NAME }, null);

    await expect(read).resolves.toBe(0.12);
    expect(calls).toEqual([
      { node: ownerOf(`${NAME}:__config`), command: 'HGETALL', key: `${NAME}:__config` },
    ]);
  });

  it('lists the memory stores from the registry', async () => {
    const { keys, calls } = makeCluster({
      [REGISTRY_KEY]: [`${NAME}:mem`, marker('agent_memory')],
    });

    const stores = await new McpMemoryService(keys).discoverStores('seed');

    expect(stores.map((store) => store.name)).toEqual([NAME]);
    expect(calls).toEqual([{ node: 'n2', command: 'HGETALL', key: REGISTRY_KEY }]);
  });
});
