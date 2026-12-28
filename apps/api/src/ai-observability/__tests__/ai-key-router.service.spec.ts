import calculateSlot from 'cluster-key-slot';
import { REGISTRY_KEY, heartbeatKeyFor, type StoredAiCacheSample } from '@betterdb/shared';
import { AiKeyRouter } from '../ai-key-router.service';
import { DiscoveryReaderService } from '../discovery-reader.service';
import { AiObservabilityService } from '../ai-observability.service';
import type { ConnectionRegistry } from '../../connections/connection-registry.service';
import type {
  ClusterDiscoveryService,
  DiscoveredNode,
} from '../../cluster/cluster-discovery.service';
import type { StoragePort } from '../../common/interfaces/storage-port.interface';
import type { ConnectionContext } from '../../common/services/multi-connection-poller';
import { Logger } from '@nestjs/common';

const loggerOf = (svc: DiscoveryReaderService) => (svc as unknown as { logger: Logger }).logger;
const poll = (svc: AiObservabilityService, ctx: ConnectionContext) =>
  (svc as unknown as { pollConnection(ctx: ConnectionContext): Promise<void> }).pollConnection(ctx);

// Three primaries with the usual even split. The registry, the heartbeat and
// the stats key of this instance each hash to another one of them.
const FIELD = 'betterdb-repro-6';
const HEARTBEAT = heartbeatKeyFor(FIELD);
const STATS = `${FIELD}:__stats`;
const MARKER = JSON.stringify({
  type: 'agent_cache',
  prefix: FIELD,
  version: 'test',
  protocol_version: 1,
  stats_key: STATS,
});

const RANGES: Record<string, number[]> = {
  n1: [0, 5460],
  n2: [5461, 10922],
  n3: [10923, 16383],
};
const ADDRESS: Record<string, string> = {
  n1: '10.0.0.1:6379',
  n2: '10.0.0.2:6379',
  n3: '10.0.0.3:6379',
};

function topology(myself: string, ranges = RANGES): DiscoveredNode[] {
  return Object.keys(ADDRESS).map((id) => ({
    id,
    address: `${ADDRESS[id]}@16379`,
    role: 'master',
    slots: ranges[id] ? [ranges[id]] : [],
    configEpoch: 1,
    state: 'healthy',
    flags: id === myself ? ['myself', 'master'] : ['master'],
  })) as DiscoveredNode[];
}

type Call = { node: string; command: string; key: string };

function makeCluster(opts: {
  seed?: string;
  member?: boolean;
  agent?: boolean;
  clusterEnabled?: boolean;
  data?: Record<string, unknown>;
  // Which node really serves each key; defaults to the topology's owner.
  servedBy?: (key: string) => string;
  // Keys already moved to the node a slot is migrating to: ASK from the owner.
  asking?: Record<string, string>;
  topologies?: DiscoveredNode[][];
}) {
  const seed = opts.seed ?? 'n1';
  const data: Record<string, unknown> = opts.data ?? {
    [REGISTRY_KEY]: [FIELD, MARKER],
    [HEARTBEAT]: '2026-12-22T00:00:00.000Z',
    [STATS]: ['llm:hits', '7', 'llm:misses', '3'],
  };
  const ownerIn = (key: string) =>
    Object.keys(RANGES).find((id) => {
      const slot = calculateSlot(key);
      return slot >= RANGES[id][0] && slot <= RANGES[id][1];
    }) as string;
  const servedBy = opts.servedBy ?? ownerIn;
  const calls: Call[] = [];
  const asked = new Set<string>();

  const answer = (node: string, command: string, key: string): unknown => {
    calls.push({ node, command, key });
    const target = opts.asking?.[key];
    if (target !== undefined) {
      if (node === target && asked.delete(node)) return data[key] ?? null;
      if (node === servedBy(key)) throw new Error(`ASK ${calculateSlot(key)} ${ADDRESS[target]}`);
    }
    asked.delete(node);
    if (node !== servedBy(key)) {
      throw new Error(`MOVED ${calculateSlot(key)} ${ADDRESS[servedBy(key)]}`);
    }
    return data[key] ?? null;
  };

  const raw = (node: string) => ({
    call: async (command: string, key: string) => answer(node, command, key),
    pipeline: () => {
      const queued: Array<() => unknown> = [];
      const chain = {
        call: (command: string, key?: string) => {
          queued.push(() => {
            if (command === 'ASKING') {
              asked.add(node);
              return 'OK';
            }
            return answer(node, command, key as string);
          });
          return chain;
        },
        exec: async () =>
          queued.map((run) => {
            try {
              return [null, run()];
            } catch (err) {
              return [err, null];
            }
          }),
      };
      return chain;
    },
  });

  const seedClient = {
    isConnected: () => true,
    call: async (command: string, args: string[]) => answer(seed, command, args[0]),
    getClient: () => raw(seed),
    getCapabilities: () => ({
      clusterEnabled: opts.clusterEnabled ?? true,
      hasVectorSearch: false,
    }),
  };

  const configs: Record<string, unknown> = {
    seed: { id: 'seed', host: opts.agent ? 'agent' : '10.0.0.1' },
    member: {
      id: 'member',
      host: '10.0.0.2',
      membership: {
        seedId: opts.member === false ? 'gone' : 'seed',
        nodeId: 'n2',
        origin: 'auto',
        source: 'cluster',
      },
    },
  };
  const registry = {
    get: jest.fn(() => seedClient),
    getConfig: jest.fn((id?: string) => (id ? (configs[id] ?? null) : null)),
    getDefaultId: jest.fn(() => 'seed'),
  } as unknown as ConnectionRegistry;

  const topologies = [...(opts.topologies ?? [topology(seed)])];
  let current = topologies.shift() as DiscoveredNode[];
  const clusterDiscovery = {
    discoverNodes: jest.fn(async () => current),
    forgetTopology: jest.fn(() => {
      current = topologies.shift() ?? current;
    }),
    getNodeConnection: jest.fn(async (nodeId: string) => raw(nodeId)),
  } as unknown as ClusterDiscoveryService;

  const keys = new AiKeyRouter(registry, clusterDiscovery);
  const discovery = new DiscoveryReaderService(registry, keys);
  return { keys, discovery, registry, clusterDiscovery, seedClient, calls };
}

describe('AiKeyRouter', () => {
  it('places the fixture keys on three different primaries', () => {
    expect(calculateSlot(REGISTRY_KEY)).toBe(8209);
    expect(calculateSlot(HEARTBEAT)).toBe(4719);
    expect(calculateSlot(STATS)).toBe(14057);
  });

  it('discovers a populated registry through a seed that does not own it', async () => {
    const { discovery, calls } = makeCluster({ seed: 'n1' });

    const instances = await discovery.discover('seed');

    expect(instances).toHaveLength(1);
    expect(instances[0].field).toBe(FIELD);
    expect(calls).toContainEqual({ node: 'n2', command: 'HGETALL', key: REGISTRY_KEY });
    // No read went to a node that would have redirected it.
    expect(calls.every((c) => c.node !== 'n1' || c.key === HEARTBEAT)).toBe(true);
  });

  it('reads a heartbeat on another shard than the registry as alive', async () => {
    const { discovery, calls } = makeCluster({ seed: 'n2' });

    const [instance] = await discovery.discover('seed');

    expect(instance.alive).toBe(true);
    expect(instance.lastHeartbeat).toBe('2026-12-22T00:00:00.000Z');
    expect(calls).toContainEqual({ node: 'n1', command: 'GET', key: HEARTBEAT });
  });

  it('still reads an expired heartbeat as not alive', async () => {
    const { discovery } = makeCluster({ data: { [REGISTRY_KEY]: [FIELD, MARKER] } });

    const [instance] = await discovery.discover('seed');

    expect(instance.alive).toBe(false);
  });

  it('returns nothing, and logs nothing, for an empty registry', async () => {
    const { discovery } = makeCluster({ data: {} });
    const log = jest.spyOn(loggerOf(discovery), 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(loggerOf(discovery), 'warn').mockImplementation(() => undefined);

    await expect(discovery.discover('seed')).resolves.toEqual([]);

    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('follows MOVED to the new owner after the slot changed hands', async () => {
    // The topology read still names n2; n3 owns the registry slot now.
    const moved = { ...RANGES, n2: [5461, 8000], n3: [8001, 16383] };
    const { discovery, clusterDiscovery, calls } = makeCluster({
      servedBy: (key) => (key === REGISTRY_KEY ? 'n3' : key === HEARTBEAT ? 'n1' : 'n3'),
      topologies: [topology('n1'), topology('n1', moved)],
    });

    const instances = await discovery.discover('seed');

    expect(instances).toHaveLength(1);
    expect(clusterDiscovery.forgetTopology).toHaveBeenCalledWith('seed');
    expect(calls.filter((c) => c.key === REGISTRY_KEY).map((c) => c.node)).toEqual(['n2', 'n3']);
  });

  it('answers ASK with ASKING on the node the slot is moving to', async () => {
    const { discovery, clusterDiscovery, calls } = makeCluster({
      asking: { [REGISTRY_KEY]: 'n3' },
    });

    const instances = await discovery.discover('seed');

    expect(instances).toHaveLength(1);
    expect(calls.filter((c) => c.key === REGISTRY_KEY).map((c) => c.node)).toEqual(['n2', 'n3']);
    // ASK is for this one key: the topology is not read again.
    expect(clusterDiscovery.forgetTopology).not.toHaveBeenCalled();
  });

  it('reports a redirect to a node outside the topology as unread, not as empty', async () => {
    const { discovery } = makeCluster({
      servedBy: () => 'n9',
    });
    ADDRESS.n9 = '10.0.0.9:6379';
    const log = jest.spyOn(loggerOf(discovery), 'log').mockImplementation(() => undefined);

    await expect(discovery.discover('seed')).resolves.toEqual([]);
    await expect(discovery.discover('seed')).resolves.toEqual([]);
    delete ADDRESS.n9;

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('MOVED 8209 10.0.0.9:6379');
  });

  it('reads a connection through an agent on its own node only, as before', async () => {
    const { discovery, clusterDiscovery, calls } = makeCluster({ agent: true });
    jest.spyOn(loggerOf(discovery), 'log').mockImplementation(() => undefined);

    await expect(discovery.discover('seed')).resolves.toEqual([]);

    expect(clusterDiscovery.getNodeConnection).not.toHaveBeenCalled();
    expect(calls).toEqual([{ node: 'n1', command: 'HGETALL', key: REGISTRY_KEY }]);
  });

  it('hands a standalone connection its own client back', () => {
    const { keys, seedClient, clusterDiscovery } = makeCluster({ clusterEnabled: false });

    expect(keys.readerFor('seed', seedClient as never)).toBe(seedClient);
    expect(clusterDiscovery.discoverNodes).not.toHaveBeenCalled();
  });

  it('keeps one reader per connection, so a redirect is noted once', () => {
    const { keys, seedClient } = makeCluster({});

    const first = keys.readerFor('seed', seedClient as never);
    expect(first).not.toBe(seedClient);
    expect(keys.readerFor('seed', seedClient as never)).toBe(first);
    keys.forget('seed');
    expect(keys.readerFor('seed', seedClient as never)).not.toBe(first);
  });

  it('leaves a member to its seed while the seed is registered', () => {
    expect(makeCluster({}).keys.ownedBySeed('member')).toBe(true);
    expect(makeCluster({}).keys.ownedBySeed('seed')).toBe(false);
    // A member whose seed was removed is the only one left to read them.
    expect(makeCluster({ member: false }).keys.ownedBySeed('member')).toBe(false);
  });
});

describe('AiObservabilityService on a cluster', () => {
  function makePoller(cluster: ReturnType<typeof makeCluster>) {
    const saved: Array<{ connectionId: string; samples: Partial<StoredAiCacheSample>[] }> = [];
    const storage = {
      saveAiCacheSamples: jest.fn(
        async (samples: Partial<StoredAiCacheSample>[], connectionId: string) => {
          saved.push({ connectionId, samples });
          return samples.length;
        },
      ),
      getAiCacheHistory: jest.fn(async () => []),
    } as unknown as StoragePort;
    const svc = new AiObservabilityService(
      cluster.registry,
      storage,
      cluster.discovery,
      { getSampleRetentionMs: () => null } as never,
      cluster.keys,
    );
    const ctx = (connectionId: string) =>
      ({
        connectionId,
        connectionName: connectionId,
        client: cluster.seedClient,
        host: 'h',
        port: 6379,
      }) as unknown as ConnectionContext;
    return { svc, saved, ctx };
  }

  it('samples stats on a third shard once, under the seed', async () => {
    const cluster = makeCluster({ seed: 'n1' });
    const { svc, saved, ctx } = makePoller(cluster);

    await poll(svc, ctx('seed'));
    await poll(svc, ctx('member'));

    expect(saved).toHaveLength(1);
    expect(saved[0].connectionId).toBe('seed');
    expect(saved[0].samples).toHaveLength(1);
    expect(saved[0].samples[0].hits).toBe(7);
    expect(saved[0].samples[0].misses).toBe(3);
    expect(cluster.calls).toContainEqual({ node: 'n3', command: 'HGETALL', key: STATS });
  });

  it('lists the instances for the seed and none for a member', async () => {
    const { svc } = makePoller(makeCluster({ seed: 'n1' }));

    await expect(svc.getInstances('seed')).resolves.toHaveLength(1);
    await expect(svc.getInstances('member')).resolves.toEqual([]);
  });
});
