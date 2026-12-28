import { NotFoundException } from '@nestjs/common';
import { REGISTRY_KEY, heartbeatKeyFor, type StoredAiCacheSample } from '@betterdb/shared';
import { AiKeyRouter } from '../ai-key-router.service';
import { DiscoveryReaderService } from '../discovery-reader.service';
import { AiObservabilityService } from '../ai-observability.service';
import type { ConnectionRegistry } from '../../connections/connection-registry.service';
import type { ClusterDiscoveryService } from '../../cluster/cluster-discovery.service';
import type { StoragePort } from '../../common/interfaces/storage-port.interface';
import type { ConnectionContext } from '../../common/services/multi-connection-poller';

const FIELD = 'app';
const STATS = `${FIELD}:__stats`;
const DATA: Record<string, unknown> = {
  [REGISTRY_KEY]: [
    FIELD,
    JSON.stringify({ type: 'agent_cache', prefix: FIELD, version: 'test', stats_key: STATS }),
  ],
  [heartbeatKeyFor(FIELD)]: '2026-12-22T00:00:00.000Z',
  [STATS]: ['llm:hits', '7', 'llm:misses', '3'],
};

type Membership = {
  seedId: string;
  source?: 'cluster' | 'sentinel';
  origin?: 'auto' | 'adopted';
  retiredAt?: number;
};

// Connections to nodes of one cluster. Every node answers for every key, so
// what a test sees is which connection reads, not where a key lives.
function makeConnections(members: Record<string, Membership | null>) {
  const connected = new Set(Object.keys(members));
  const clients = new Map<string, unknown>();
  const configs: Record<string, unknown> = {};
  for (const [id, membership] of Object.entries(members)) {
    const call = async (_command: string, key: string) => DATA[key] ?? null;
    clients.set(id, {
      isConnected: () => connected.has(id),
      getCapabilities: () => ({ clusterEnabled: true, hasVectorSearch: false }),
      call: async (command: string, args: string[]) => call(command, args[0]),
      getClient: () => ({ options: { db: 0 }, call }),
    });
    configs[id] = {
      id,
      name: id,
      host: `${id}.example`,
      ...(membership
        ? { membership: { nodeId: id, origin: 'auto', source: 'cluster', ...membership } }
        : {}),
    };
  }
  const registry = {
    get: jest.fn((id: string) => {
      const client = clients.get(id);
      if (!client) throw new NotFoundException(`Connection '${id}' not found`);
      return client;
    }),
    getConfig: jest.fn((id?: string) => (id ? (configs[id] ?? null) : null)),
    getDefaultId: jest.fn(() => null),
  } as unknown as ConnectionRegistry;
  const clusterDiscovery = {
    discoverNodes: jest.fn(async () => [
      {
        id: 'own',
        address: '10.0.0.1:6379@16379',
        role: 'master',
        slots: [[0, 16383]],
        configEpoch: 1,
        state: 'healthy',
        flags: ['myself', 'master'],
      },
    ]),
    forgetTopology: jest.fn(),
    getNodeConnection: jest.fn(),
  } as unknown as ClusterDiscoveryService;

  const keys = new AiKeyRouter(registry, clusterDiscovery);
  const discovery = new DiscoveryReaderService(registry, keys);
  const saved: string[] = [];
  const storage = {
    saveAiCacheSamples: jest.fn(
      async (samples: Partial<StoredAiCacheSample>[], connectionId: string) => {
        saved.push(connectionId);
        return samples.length;
      },
    ),
    getAiCacheHistory: jest.fn(async () => []),
  } as unknown as StoragePort;
  const svc = new AiObservabilityService(
    registry,
    storage,
    discovery,
    { getSampleRetentionMs: () => null } as never,
    keys,
  );
  // One tick of the poller: it skips a connection that is not connected.
  const tick = async () => {
    for (const id of Object.keys(members)) {
      if (!connected.has(id)) continue;
      const ctx = { connectionId: id, connectionName: id, client: clients.get(id) };
      await (
        svc as unknown as { pollConnection(ctx: ConnectionContext): Promise<void> }
      ).pollConnection(ctx as unknown as ConnectionContext);
    }
  };
  return { keys, svc, saved, tick, connected, clients };
}

describe('which connection reads the AI keys of a cluster', () => {
  it('leaves a member to its seed while the seed is connected', async () => {
    const { keys, svc, saved, tick } = makeConnections({ seed: null, member: { seedId: 'seed' } });

    expect(keys.ownedBySeed('member')).toBe(true);
    expect(keys.ownedBySeed('seed')).toBe(false);
    await tick();
    expect(saved).toEqual(['seed']);
    await expect(svc.getInstances('member')).resolves.toEqual([]);
  });

  it('has a member read for itself while its seed is not connected', async () => {
    const { keys, svc, saved, tick, connected } = makeConnections({
      seed: null,
      member: { seedId: 'seed' },
    });
    connected.delete('seed');

    expect(keys.ownedBySeed('member')).toBe(false);
    await tick();
    // Stored under the member that took the sample.
    expect(saved).toEqual(['member']);
    await expect(svc.getInstances('member')).resolves.toHaveLength(1);

    connected.add('seed');
    expect(keys.ownedBySeed('member')).toBe(true);
    await tick();
    expect(saved).toEqual(['member', 'seed']);
  });

  it('has a member read for itself when its seed has no client', () => {
    const { keys, clients } = makeConnections({ seed: null, member: { seedId: 'seed' } });
    clients.delete('seed');

    expect(keys.ownedBySeed('member')).toBe(false);
  });

  it('keeps a reader when two connections adopted each other', async () => {
    const { keys, saved, tick } = makeConnections({
      a: { seedId: 'b', origin: 'adopted' },
      b: { seedId: 'a', origin: 'adopted' },
    });

    expect(keys.ownedBySeed('a')).toBe(false);
    expect(keys.ownedBySeed('b')).toBe(false);
    await tick();
    expect(saved).toEqual(['a', 'b']);
  });

  it('does not leave a member to a seed that is a member of another seed', () => {
    const { keys } = makeConnections({
      top: null,
      middle: { seedId: 'top' },
      leaf: { seedId: 'middle' },
    });

    expect(keys.ownedBySeed('middle')).toBe(true);
    expect(keys.ownedBySeed('leaf')).toBe(false);
  });

  it('leaves a member to a seed that is itself retired from another seed, as it reads', async () => {
    const { keys, saved, tick } = makeConnections({
      top: null,
      middle: { seedId: 'top', origin: 'adopted', retiredAt: 1 },
      leaf: { seedId: 'middle' },
    });

    expect(keys.ownedBySeed('middle')).toBe(false);
    expect(keys.ownedBySeed('leaf')).toBe(true);
    await tick();
    expect(saved).toEqual(['top', 'middle']);
  });

  it('has a retired member read for itself', async () => {
    const { keys, svc, saved, tick } = makeConnections({
      seed: null,
      retired: { seedId: 'seed', origin: 'adopted', retiredAt: 1 },
    });

    expect(keys.ownedBySeed('retired')).toBe(false);
    await tick();
    expect(saved).toEqual(['seed', 'retired']);
    await expect(svc.getInstances('retired')).resolves.toHaveLength(1);
  });

  it('never leaves a data node a Sentinel registered to its seed', () => {
    const { keys } = makeConnections({
      sentinel: null,
      primary: { seedId: 'sentinel', source: 'sentinel' },
    });

    expect(keys.ownedBySeed('primary')).toBe(false);
  });

  it('has a member whose seed was removed read for itself', () => {
    const { keys } = makeConnections({ member: { seedId: 'gone' } });

    expect(keys.ownedBySeed('member')).toBe(false);
  });
});
