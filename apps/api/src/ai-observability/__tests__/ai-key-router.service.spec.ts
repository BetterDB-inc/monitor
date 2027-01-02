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
import { parseVectorIndexInfo } from '../../database/parsers/vector-index.parser';
import { readAiIndex } from '../cluster-index-info';
import { TraceCorrelationService } from '../trace-correlation.service';
import type { StoredOtelSpan } from '@betterdb/shared';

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
  // The database the seed's client selected; the other nodes' clients are in 0.
  database?: number;
  // Nodes with database 0 only (`cluster-databases 1`).
  oneDatabase?: string[];
  dbType?: 'valkey' | 'redis';
  // FT.INFO replies by node and index name; a node without one has no such index.
  indexes?: Record<string, Record<string, unknown[]>>;
  // Nodes that refuse every command.
  down?: string[];
  // False when the search module's coordinator is off.
  coordinator?: boolean;
  // Through valkey-proxy, with clusterEnabled false.
  proxy?: boolean;
  // What FT.INFO ... CLUSTER answers instead: a reply, or an error.
  clusterInfo?: unknown[] | Error;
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

  // The database each command was answered in, by node.
  const databases: Array<{ node: string; command: string; database: number }> = [];
  const selected: Record<string, number> = { [seed]: opts.database ?? 0 };
  // Every write a node took, in order.
  const writes: Array<{ node: string; command: string; keys: string[] }> = [];
  const run = (node: string, command: string, key: string, rest: unknown[] = []): unknown => {
    if (opts.down?.includes(node)) throw new Error('connect ECONNREFUSED');
    if (command === 'PING') return 'PONG';
    databases.push({ node, command, database: selected[node] ?? 0 });
    if (command === 'FT.INFO' && rest[0] === 'CLUSTER') {
      if (opts.clusterInfo instanceof Error) throw opts.clusterInfo;
      if (opts.clusterInfo) return opts.clusterInfo;
      if (opts.coordinator === false) {
        throw new Error('ERR CLUSTER option is not valid in this configuration');
      }
      return ['mode', 'cluster'];
    }
    // SCAN lists the node's own keys; the pattern is a prefix and '*'.
    if (command === 'SCAN') {
      const prefix = String(rest[1]).replace(/\*$/, '');
      return ['0', Object.keys(data).filter((k) => servedBy(k) === node && k.startsWith(prefix))];
    }
    if (command === 'DEL' || command === 'UNLINK') {
      const keys = [key, ...rest.map(String)];
      answer(node, command, key);
      writes.push({ node, command, keys });
      const present = keys.filter((k) => k in data);
      for (const k of present) delete data[k];
      return present.length;
    }
    if (command === 'HSET' || command === 'LPUSH' || command === 'LTRIM') {
      answer(node, command, key);
      writes.push({ node, command, keys: [key] });
      return command === 'LTRIM' ? 'OK' : 1;
    }
    if (command.startsWith('FT.')) {
      calls.push({ node, command, key });
      const info = opts.indexes?.[node]?.[key];
      if (!info) throw new Error(`Index with name '${key}' not found in database 0`);
      return info;
    }
    return answer(node, command, key);
  };

  const closed: Record<string, Array<() => void>> = {};
  const clients: Record<string, unknown> = {};
  const raw = (node: string) => ({
    options: { db: node === seed ? (opts.database ?? 0) : 0 },
    once: (_event: 'close', listener: () => void) => {
      closed[node] = [...(closed[node] ?? []), listener];
    },
    call: async (command: string, key: string, ...rest: unknown[]) => run(node, command, key, rest),
    pipeline: () => {
      const queued: Array<[string, string | number | undefined, unknown[]]> = [];
      const chain = {
        call: (command: string, key?: string | number, ...rest: unknown[]) => {
          queued.push([command, key, rest]);
          return chain;
        },
        // As the server answers: inside MULTI a command is queued, or refused
        // right away with a redirect, which makes EXEC discard the rest.
        exec: async () => {
          const replies: Array<[unknown, unknown]> = [];
          let transaction: unknown[] | null = null;
          let discarded = false;
          const before = selected[node] ?? 0;
          for (const [command, key, rest] of queued) {
            if (command === 'ASKING') {
              asked.add(node);
              replies.push([null, 'OK']);
            } else if (command === 'MULTI') {
              transaction = [];
              replies.push([null, 'OK']);
            } else if (command === 'EXEC') {
              if (discarded) selected[node] = before;
              replies.push(discarded ? [new Error('EXECABORT'), null] : [null, transaction]);
              transaction = null;
            } else if (command === 'SELECT') {
              const refused = opts.oneDatabase?.includes(node) && Number(key) !== 0;
              const reply = refused ? new Error('ERR DB index is out of range') : 'OK';
              if (!refused) selected[node] = Number(key);
              transaction?.push(reply);
              if (transaction) replies.push([null, 'QUEUED']);
              else replies.push(refused ? [reply, null] : [null, reply]);
            } else {
              try {
                const reply = run(node, command, key as string, rest);
                transaction?.push(reply);
                replies.push([null, transaction ? 'QUEUED' : reply]);
              } catch (err) {
                if (transaction) discarded = true;
                replies.push([err, null]);
              }
            }
          }
          return replies;
        },
      };
      return chain;
    },
  });

  const ownRaw = raw(seed);
  const seedClient = {
    isConnected: () => true,
    call: async (command: string, args: string[]) => run(seed, command, args[0]),
    getClient: () => ownRaw,
    getCapabilities: () => ({
      clusterEnabled: opts.clusterEnabled ?? true,
      hasVectorSearch: opts.indexes !== undefined,
      dbType: opts.dbType ?? 'valkey',
      isProxy: opts.proxy === true,
    }),
    getVectorIndexInfo: async (name: string) =>
      parseVectorIndexInfo(name, run(seed, 'FT.INFO', name) as unknown[]),
  };

  const configs: Record<string, unknown> = {
    seed: { id: 'seed', name: 'prod cluster', host: opts.agent ? 'agent' : '10.0.0.1' },
    // As auto-registration adds it: always in database 0.
    member: {
      id: 'member',
      host: '10.0.0.2',
      dbIndex: 0,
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
    getNodeConnection: jest.fn(async (nodeId: string) => {
      if (opts.down?.includes(nodeId)) throw new Error('connect ECONNREFUSED');
      return (clients[nodeId] ??= raw(nodeId));
    }),
  } as unknown as ClusterDiscoveryService;

  const keys = new AiKeyRouter(registry, clusterDiscovery);
  const discovery = new DiscoveryReaderService(registry, keys);
  // The node drops its connection; the pool keeps the client, which reconnects.
  const reconnect = (node: string) => {
    for (const listener of (closed[node] ?? []).splice(0)) listener();
    selected[node] = 0;
  };
  return {
    keys,
    discovery,
    registry,
    clusterDiscovery,
    seedClient,
    calls,
    databases,
    selected,
    writes,
    data,
    reconnect,
  };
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
    expect(instance.heartbeat).toBe('expired');
  });

  it('reads a heartbeat on a primary that is down as unknown, not expired', async () => {
    // The registry is on n2, which answers; the heartbeat is on n1, which does not.
    const { discovery } = makeCluster({ seed: 'n2', down: ['n1'] });
    jest.spyOn(loggerOf(discovery), 'log').mockImplementation(() => undefined);

    const [instance] = await discovery.discover('seed');

    expect(instance.field).toBe(FIELD);
    expect(instance.alive).toBe(false);
    expect(instance.heartbeat).toBe('unknown');
    expect(instance.heartbeatUnread).toContain('10.0.0.1:6379');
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

  it("names the seed as the owner of a member's registry, and a connection without one as its own", () => {
    expect(makeCluster({}).keys.registryOwner('member')).toBe('seed');
    expect(makeCluster({}).keys.registryOwner('seed')).toBe('seed');
    expect(makeCluster({}).keys.registryOwner(undefined)).toBe('seed');
    expect(makeCluster({ member: false }).keys.registryOwner('member')).toBe('member');
  });

  it("names a member in another database than its seed as its own registry's owner", () => {
    const { keys, registry } = makeCluster({});
    const getConfig = registry.getConfig as jest.Mock;
    const configs = new Map(
      ['seed', 'member'].map((id) => [id, { ...getConfig(id), ...(id === 'seed' && { dbIndex: 2 }) }]),
    );
    getConfig.mockImplementation((id?: string) => (id ? (configs.get(id) ?? null) : null));

    expect(keys.registryOwner('member')).toBe('member');
  });

  it('goes by the database a connection selected, not the one configured', () => {
    // The seed was saved with database 3, which the cluster refused: it reads 0.
    const { keys, registry, seedClient } = makeCluster({});
    const getConfig = registry.getConfig as jest.Mock;
    const configs = new Map(
      ['seed', 'member'].map((id) => [id, { ...getConfig(id), ...(id === 'seed' && { dbIndex: 3 }) }]),
    );
    getConfig.mockImplementation((id?: string) => (id ? (configs.get(id) ?? null) : null));
    (seedClient as unknown as { getActiveDbIndex(): number }).getActiveDbIndex = () => 0;

    expect(keys.registryOwner('member')).toBe('seed');
    expect(keys.ownedBySeed('member')).toBe(true);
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

  // Each connection with its own client, which selected `active`.
  function withDatabases(dbs: Record<string, { configured?: number; active: number }>) {
    const cluster = makeCluster({});
    const getConfig = cluster.registry.getConfig as jest.Mock;
    const configs = new Map(
      Object.entries(dbs).map(([id, db]) => [id, { ...getConfig(id), dbIndex: db.configured }]),
    );
    getConfig.mockImplementation((id?: string) => (id ? (configs.get(id) ?? null) : null));
    (cluster.registry.get as jest.Mock).mockImplementation((id: string) => ({
      ...cluster.seedClient,
      isConnected: () => true,
      getActiveDbIndex: () => dbs[id].active,
    }));
    return cluster.keys;
  }

  it("keeps a member in another database than its seed its own registry's owner, still read by the seed", () => {
    const keys = withDatabases({ seed: { configured: 2, active: 2 }, member: { configured: 0, active: 0 } });

    expect(keys.registryOwner('member')).toBe('member');
    expect(keys.databaseOf('member')).toBe(0);
    expect(keys.databaseOf('seed')).toBe(2);
    // Which connection reads for a member does not go by the database.
    expect(keys.ownedBySeed('member')).toBe(true);
  });

  it("goes by each connection's own selected database, not the seed's for both", () => {
    // An adopted member saved with database 5, which the cluster refused: it reads 0, as the seed.
    const keys = withDatabases({ seed: { configured: 0, active: 0 }, member: { configured: 5, active: 0 } });
    expect(keys.registryOwner('member')).toBe('seed');
    expect(keys.databaseOf('member')).toBe(0);

    // The other way round: the seed reads 0, the member really reads 5.
    const apart = withDatabases({ seed: { configured: 0, active: 0 }, member: { configured: 5, active: 5 } });
    expect(apart.registryOwner('member')).toBe('member');
    expect(apart.databaseOf('member')).toBe(5);
  });

  it('falls back to the configured database for a connection without a client', () => {
    const keys = withDatabases({ seed: { configured: 0, active: 0 }, member: { configured: 4, active: 4 } });
    const { registry } = (keys as unknown as { registry: ConnectionRegistry });
    (registry.get as jest.Mock).mockImplementation(() => {
      throw new Error('Connection not found');
    });

    expect(keys.databaseOf('member')).toBe(4);
    expect(keys.databaseOf('gone')).toBe(0);
  });
});

describe('AiKeyRouter.clientFor', () => {
  it("reads each key on its own primary, with the raw client's replies", async () => {
    const { keys, calls } = makeCluster({ seed: 'n1' });
    const client = keys.clientFor('seed');

    await expect(client.hgetall(REGISTRY_KEY)).resolves.toEqual({ [FIELD]: MARKER });
    await expect(client.get(HEARTBEAT)).resolves.toBe('2026-12-22T00:00:00.000Z');
    await expect(client.hgetall(STATS)).resolves.toEqual({ 'llm:hits': '7', 'llm:misses': '3' });
    await expect(client.hgetall('absent:__stats')).resolves.toEqual({});

    expect(calls.slice(0, 3).map((c) => c.node)).toEqual(['n2', 'n1', 'n3']);
  });

  it('follows MOVED and answers ASK, as the reader does', async () => {
    const moved = makeCluster({
      seed: 'n1',
      servedBy: (key) => (key === REGISTRY_KEY ? 'n3' : key === HEARTBEAT ? 'n1' : 'n3'),
    });
    await expect(moved.keys.clientFor('seed').hgetall(REGISTRY_KEY)).resolves.toEqual({
      [FIELD]: MARKER,
    });

    const asking = makeCluster({ seed: 'n1', asking: { [REGISTRY_KEY]: 'n3' } });
    await expect(asking.keys.clientFor('seed').hgetall(REGISTRY_KEY)).resolves.toEqual({
      [FIELD]: MARKER,
    });
  });

  it("is the connection's own client outside cluster mode and through an agent", () => {
    for (const opts of [{ clusterEnabled: false }, { agent: true }]) {
      const { keys, seedClient, clusterDiscovery } = makeCluster(opts);
      expect(keys.clientFor('seed')).toBe(seedClient.getClient());
      expect(keys.commandsFor('seed')).toBe(seedClient.getClient());
      expect(clusterDiscovery.discoverNodes).not.toHaveBeenCalled();
    }
  });

  it("reads a member's keys on their primaries too", async () => {
    const { keys } = makeCluster({ seed: 'n2' });

    await expect(keys.clientFor('member').get(HEARTBEAT)).resolves.toBe('2026-12-22T00:00:00.000Z');
  });
});

describe('AiKeyRouter.commandsFor', () => {
  it('sends a command with a key to the primary that owns it', async () => {
    const { keys, calls } = makeCluster({ seed: 'n1' });

    await expect(keys.commandsFor('seed').call('HGETALL', STATS)).resolves.toEqual([
      'llm:hits',
      '7',
      'llm:misses',
      '3',
    ]);
    expect(calls).toEqual([{ node: 'n3', command: 'HGETALL', key: STATS }]);
  });

  it("keeps a search on the connection's own node", async () => {
    const { keys, calls } = makeCluster({ seed: 'n2', indexes: { n2: { 'mem:idx': [1, 'doc'] } } });

    await expect(keys.commandsFor('seed').call('FT.SEARCH', 'mem:idx', '*')).resolves.toEqual([
      1,
      'doc',
    ]);
    expect(calls).toEqual([{ node: 'n2', command: 'FT.SEARCH', key: 'mem:idx' }]);
  });

  it('answers FT.INFO with the documents of every primary of a Valkey cluster', async () => {
    const indexes = {
      n1: { 'mem:idx': ['index_name', 'mem:idx', 'num_docs', 1] },
      n3: { 'mem:idx': ['index_name', 'mem:idx', 'num_docs', 6] },
    };
    const valkey = makeCluster({ seed: 'n2', indexes });
    await expect(valkey.keys.commandsFor('seed').call('FT.INFO', 'mem:idx')).resolves.toEqual([
      'index_name',
      'mem:idx',
      'num_docs',
      7,
    ]);
    await expect(valkey.keys.commandsFor('seed').call('FT.INFO', 'other')).rejects.toThrow(
      "Index with name 'other' not found",
    );

    const redis = makeCluster({ seed: 'n1', dbType: 'redis', indexes });
    await expect(redis.keys.commandsFor('seed').call('FT.INFO', 'mem:idx')).resolves.toEqual([
      'index_name',
      'mem:idx',
      'num_docs',
      1,
    ]);
  });

  it('splits a DEL of keys in several slots, one for each slot on its primary', async () => {
    const { keys, writes, data } = makeCluster({ seed: 'n1' });

    const deleted = await keys
      .commandsFor('seed')
      .call('DEL', REGISTRY_KEY, HEARTBEAT, STATS, 'gone');

    expect(deleted).toBe(3);
    expect(Object.keys(data)).toEqual([]);
    expect(writes.map((w) => `${w.node} ${w.command} ${w.keys.join(' ')}`)).toEqual(
      expect.arrayContaining([`n1 DEL ${HEARTBEAT}`, `n2 DEL ${REGISTRY_KEY}`, `n3 DEL ${STATS}`]),
    );
    expect(writes).toHaveLength(4);
  });

  it.each(['SCAN', 'MGET', 'MULTI', 'EXEC', 'keys'])(
    'refuses %s, which one node answers for a part of the cluster only',
    async (command) => {
      const { keys, calls } = makeCluster({ seed: 'n1' });

      await expect(keys.commandsFor('seed').call(command, 'a', 'b')).rejects.toThrow(
        `${command.toUpperCase()} is not sent to one node of a cluster`,
      );
      expect(calls).toEqual([]);
    },
  );
});

describe('AiKeyRouter.writerFor', () => {
  it('writes each key on the primary that owns it', async () => {
    const { keys, writes } = makeCluster({ seed: 'n1' });
    const client = keys.writerFor('seed');

    await client.hset(STATS, 'llm:hits', '8');
    await client.lpush(REGISTRY_KEY, 'x');
    await client.ltrim(REGISTRY_KEY, 0, 9);

    expect(writes).toEqual([
      { node: 'n3', command: 'HSET', keys: [STATS] },
      { node: 'n2', command: 'LPUSH', keys: [REGISTRY_KEY] },
      { node: 'n2', command: 'LTRIM', keys: [REGISTRY_KEY] },
    ]);
  });

  it('deletes keys in several slots with one DEL for each slot', async () => {
    const sameSlot = ['{tag}a', '{tag}b'];
    const data = {
      [REGISTRY_KEY]: 1,
      [HEARTBEAT]: 1,
      [STATS]: 1,
      [sameSlot[0]]: 1,
      [sameSlot[1]]: 1,
    };
    const { keys, writes } = makeCluster({ seed: 'n1', data });

    await expect(
      keys.writerFor('seed').del(REGISTRY_KEY, sameSlot[0], HEARTBEAT, sameSlot[1], STATS),
    ).resolves.toBe(5);

    expect(writes).toHaveLength(4);
    expect(writes).toContainEqual(expect.objectContaining({ command: 'DEL', keys: sameSlot }));
    expect(Object.keys(data)).toEqual([]);
  });

  it('follows MOVED and answers ASK on a write', async () => {
    const moved = makeCluster({ seed: 'n1', servedBy: () => 'n3' });
    await moved.keys.writerFor('seed').hset(REGISTRY_KEY, 'f', 'v');
    expect(moved.writes).toEqual([{ node: 'n3', command: 'HSET', keys: [REGISTRY_KEY] }]);

    const asking = makeCluster({ seed: 'n1', asking: { [REGISTRY_KEY]: 'n3' } });
    await asking.keys.writerFor('seed').hset(REGISTRY_KEY, 'f', 'v');
    expect(asking.writes).toEqual([{ node: 'n3', command: 'HSET', keys: [REGISTRY_KEY] }]);
  });

  it('says how many keys were deleted when a later slot fails', async () => {
    const cluster = makeCluster({ seed: 'n1', down: ['n3'] });

    await expect(cluster.keys.writerFor('seed').del(REGISTRY_KEY, STATS)).rejects.toThrow(
      'DEL failed with 1 of 2 keys already deleted: connect ECONNREFUSED',
    );
  });

  it("writes in the seed's database on the other primaries", async () => {
    const { keys, databases, selected } = makeCluster({ seed: 'n1', database: 2 });

    await keys.writerFor('seed').hset(STATS, 'f', 'v');

    expect(databases).toEqual([{ node: 'n3', command: 'HSET', database: 2 }]);
    expect(selected).toEqual({ n1: 2, n3: 0 });
  });

  it("is the connection's own client outside cluster mode and through an agent", () => {
    for (const opts of [{ clusterEnabled: false }, { agent: true }]) {
      const { keys, seedClient } = makeCluster(opts);
      expect(keys.writerFor('seed')).toBe(seedClient.getClient());
    }
  });
});

describe('ahead of a change on every primary', () => {
  it('passes when each primary answers', async () => {
    const primaries = await makeCluster({ seed: 'n1' }).keys.assertPrimariesAnswer('seed');

    expect(primaries.map((primary) => primary.address)).toEqual(Object.values(ADDRESS));
  });

  it('includes a primary that is newer than the topology kept', async () => {
    const kept = topology('n1').filter((node) => node.id !== 'n3');
    const { keys } = makeCluster({ seed: 'n1', topologies: [kept, topology('n1')] });

    await expect(keys.primariesOf('seed')).resolves.toHaveLength(2);
    await expect(keys.assertPrimariesAnswer('seed')).resolves.toHaveLength(3);
  });

  it('names the primary that does not answer', async () => {
    const { keys, writes } = makeCluster({ seed: 'n1', down: ['n3'] });

    await expect(keys.assertPrimariesAnswer('seed')).rejects.toThrow(
      'Primary 10.0.0.3:6379 of the cluster does not answer (connect ECONNREFUSED), so nothing was changed',
    );
    expect(writes).toEqual([]);
  });

  it('refuses a search that answers for one node, with the coordinator off', async () => {
    const off = makeCluster({ seed: 'n1', coordinator: false, indexes: {} });
    await expect(off.keys.assertSearchCoversCluster('seed', 'app:idx')).rejects.toThrow(
      'The search coordinator is off on this cluster, so a search of app:idx answers for one node only',
    );

    const on = makeCluster({ seed: 'n1', indexes: {} });
    await expect(on.keys.assertSearchCoversCluster('seed', 'app:idx')).resolves.toBe(undefined);
  });

  it('refuses a search module that does not say whether the coordinator is on', async () => {
    // valkey-search 1.0.3 answers this with the coordinator on and off.
    const old = makeCluster({ seed: 'n1', clusterInfo: ['index_name', 'app:idx', 'num_docs', 4] });
    await expect(old.keys.assertSearchCoversCluster('seed', 'app:idx')).rejects.toThrow(
      'does not say whether its coordinator is on',
    );

    const denied = makeCluster({ seed: 'n1', clusterInfo: new Error('NOPERM no permissions') });
    await expect(denied.keys.assertSearchCoversCluster('seed', 'app:idx')).rejects.toThrow(
      'Could not check that a search of app:idx covers the cluster (NOPERM no permissions)',
    );
  });

  it('refuses while a node does not answer on its search port', async () => {
    // Only with ALLSHARDS; without it the reply is as when all answer.
    const { keys, seedClient } = makeCluster({
      seed: 'n1',
      clusterInfo: new Error('Unable to contact all cluster members'),
    });
    const call = jest.spyOn(seedClient.getClient(), 'call');

    await expect(keys.assertSearchCoversCluster('seed', 'app:idx')).rejects.toThrow(
      'covers the cluster (Unable to contact all cluster members)',
    );
    expect(call).toHaveBeenCalledWith('FT.INFO', 'app:idx', 'CLUSTER', 'ALLSHARDS');
  });

  it('checks through valkey-proxy too, which reads as one server', async () => {
    const proxy = { proxy: true, clusterEnabled: false };
    const off = makeCluster({ ...proxy, coordinator: false });
    await expect(off.keys.assertSearchCoversCluster('seed', 'app:idx')).rejects.toThrow(
      'The search coordinator is off on this cluster',
    );

    await expect(
      makeCluster(proxy).keys.assertSearchCoversCluster('seed', 'app:idx'),
    ).resolves.toBe(undefined);
  });

  it('leaves a missing index to the search', async () => {
    const none = makeCluster({
      seed: 'n1',
      clusterInfo: new Error("Index with name 'app:idx' not found in database 0"),
    });
    await expect(none.keys.assertSearchCoversCluster('seed', 'app:idx')).resolves.toBe(undefined);
  });

  it('asks nothing of Redis, or outside cluster mode', async () => {
    for (const opts of [{ dbType: 'redis' as const }, { clusterEnabled: false }]) {
      const cluster = makeCluster({ ...opts, coordinator: false, indexes: {} });
      await expect(cluster.keys.assertSearchCoversCluster('seed', 'app:idx')).resolves.toBe(
        undefined,
      );
      expect(cluster.databases).toEqual([]);
    }
  });
});

describe("the seed's database on the other primaries", () => {
  it("reads a key there in the seed's database and leaves the client in database 0", async () => {
    const { keys, databases, selected } = makeCluster({ seed: 'n1', database: 2 });
    const client = keys.clientFor('seed');

    await expect(client.hgetall(REGISTRY_KEY)).resolves.toEqual({ [FIELD]: MARKER });
    await expect(client.get(HEARTBEAT)).resolves.toBe('2026-12-22T00:00:00.000Z');

    expect(databases).toEqual([
      { node: 'n2', command: 'HGETALL', database: 2 },
      { node: 'n1', command: 'GET', database: 2 },
    ]);
    expect(selected).toEqual({ n1: 2, n2: 0 });
  });

  it('follows a redirect that discards the transaction, and stays in database 0', async () => {
    const { keys, databases, selected } = makeCluster({
      seed: 'n1',
      database: 2,
      servedBy: (key) => (key === REGISTRY_KEY ? 'n3' : 'n1'),
    });

    await expect(keys.clientFor('seed').hgetall(REGISTRY_KEY)).resolves.toEqual({
      [FIELD]: MARKER,
    });

    expect(databases[databases.length - 1]).toEqual({
      node: 'n3',
      command: 'HGETALL',
      database: 2,
    });
    expect(selected).toEqual({ n1: 2, n2: 0, n3: 0 });
  });

  it("answers ASK in the seed's database", async () => {
    const { keys, databases, selected } = makeCluster({
      seed: 'n1',
      database: 2,
      asking: { [REGISTRY_KEY]: 'n3' },
    });

    await expect(keys.clientFor('seed').hgetall(REGISTRY_KEY)).resolves.toEqual({
      [FIELD]: MARKER,
    });

    expect(databases[databases.length - 1]).toEqual({
      node: 'n3',
      command: 'HGETALL',
      database: 2,
    });
    expect(selected.n3).toBe(0);
  });

  it('runs nothing on a node that does not have that database', async () => {
    const { keys, databases, selected } = makeCluster({
      seed: 'n1',
      database: 2,
      oneDatabase: ['n2'],
    });

    await expect(keys.clientFor('seed').hgetall(REGISTRY_KEY)).rejects.toThrow(
      'DB index is out of range',
    );

    expect(databases).toEqual([]);
    expect(selected.n2 ?? 0).toBe(0);
  });

  it('asks again after a reconnect: the node can be back with fewer databases', async () => {
    const oneDatabase: string[] = [];
    const { keys, databases, reconnect } = makeCluster({ seed: 'n1', database: 2, oneDatabase });
    const client = keys.clientFor('seed');
    await client.hgetall(REGISTRY_KEY);
    expect(databases).toHaveLength(1);

    oneDatabase.push('n2');
    reconnect('n2');

    await expect(client.hgetall(REGISTRY_KEY)).rejects.toThrow('DB index is out of range');
    expect(databases).toHaveLength(1);
  });

  it('sends no SELECT when the seed is in database 0', async () => {
    const { keys, clusterDiscovery } = makeCluster({ seed: 'n1' });
    const pipelines: string[] = [];
    (clusterDiscovery.getNodeConnection as jest.Mock).mockImplementationOnce(async () => ({
      call: async () => [FIELD, MARKER],
      pipeline: () => pipelines.push('pipeline'),
    }));

    await keys.clientFor('seed').hgetall(REGISTRY_KEY);

    expect(pipelines).toEqual([]);
  });
});

describe('readAiIndex', () => {
  const info = (docs: number, sizeMb: number, state = 'ready') => [
    'num_docs',
    docs,
    'vector_index_sz_mb',
    sizeMb,
    'state',
    state,
  ];

  it('sums the parts of an index over the primaries of a Valkey cluster', async () => {
    const cluster = makeCluster({
      seed: 'n2',
      indexes: { n1: { idx: info(12, 1) }, n2: { idx: info(10, 2) }, n3: { idx: info(8, 0.5) } },
    });

    await expect(
      readAiIndex(cluster.keys, 'seed', cluster.seedClient as never, 'idx'),
    ).resolves.toEqual({ numDocs: 30, memorySizeMb: 3.5, indexingState: 'indexed' });
  });

  it('counts only the primaries the index was created on', async () => {
    const cluster = makeCluster({ seed: 'n2', indexes: { n3: { idx: info(8, 0.5) } } });

    const read = await readAiIndex(cluster.keys, 'seed', cluster.seedClient as never, 'idx');

    expect(read.numDocs).toBe(8);
  });

  it('is indexing while any primary is', async () => {
    const cluster = makeCluster({
      seed: 'n1',
      indexes: { n1: { idx: info(1, 1) }, n2: { idx: info(1, 1, 'backfilling') } },
    });

    const read = await readAiIndex(cluster.keys, 'seed', cluster.seedClient as never, 'idx');

    expect(read.indexingState).toBe('indexing');
  });

  it('fails when no primary has the index, or one cannot be read', async () => {
    const none = makeCluster({ seed: 'n1', indexes: {} });
    await expect(readAiIndex(none.keys, 'seed', none.seedClient as never, 'idx')).rejects.toThrow(
      "Index with name 'idx' not found",
    );

    const down = makeCluster({ seed: 'n1', indexes: { n1: { idx: info(5, 1) } } });
    (down.clusterDiscovery.getNodeConnection as jest.Mock).mockRejectedValue(
      new Error('connect ECONNREFUSED'),
    );
    await expect(readAiIndex(down.keys, 'seed', down.seedClient as never, 'idx')).rejects.toThrow(
      'ECONNREFUSED',
    );
  });

  it('fails when a primary left the topology, which is no missing index', async () => {
    const gone = makeCluster({ seed: 'n1', indexes: { n1: { idx: info(5, 1) } } });
    (gone.clusterDiscovery.getNodeConnection as jest.Mock).mockRejectedValue(
      new Error('Node n2 not found in cluster'),
    );
    await expect(readAiIndex(gone.keys, 'seed', gone.seedClient as never, 'idx')).rejects.toThrow(
      'not found in cluster',
    );
  });

  it('reads Redis once: it answers for the cluster from any node', async () => {
    const cluster = makeCluster({
      seed: 'n2',
      dbType: 'redis',
      indexes: { n1: { idx: info(12, 1) }, n2: { idx: info(30, 2) } },
    });

    const read = await readAiIndex(cluster.keys, 'seed', cluster.seedClient as never, 'idx');

    expect(read.numDocs).toBe(30);
    expect(cluster.calls).toEqual([{ node: 'n2', command: 'FT.INFO', key: 'idx' }]);
  });

  it("reads the index in the seed's database on the other primaries", async () => {
    const cluster = makeCluster({
      seed: 'n1',
      database: 2,
      indexes: { n1: { idx: info(1, 1) }, n2: { idx: info(2, 1) }, n3: { idx: info(3, 1) } },
    });

    await readAiIndex(cluster.keys, 'seed', cluster.seedClient as never, 'idx');

    expect(cluster.databases.map((read) => read.database)).toEqual([2, 2, 2]);
    expect(cluster.selected).toEqual({ n1: 2, n2: 0, n3: 0 });
  });
});

describe('TraceCorrelationService on a cluster', () => {
  it("checks a span's key on the primary that owns it", async () => {
    const key = `${FIELD}:llm:abc`;
    const cluster = makeCluster({ seed: 'n1', data: { [key]: 1 } });
    const owner = cluster.clusterDiscovery.discoverNodes as jest.Mock;
    const span = {
      spanId: 'a',
      scopeName: '@betterdb/agent-cache',
      attributes: JSON.stringify({ 'cache.hit': false, 'cache.key': key }),
    } as StoredOtelSpan;
    const storage = { getOtelTraceSpans: jest.fn(async () => [span]) } as unknown as StoragePort;
    const svc = new TraceCorrelationService(storage, cluster.registry, cluster.keys);

    const [correlation] = await svc.correlateTrace('t1', 'seed');

    expect(correlation.keyExistsNow).toBe(true);
    expect(owner).toHaveBeenCalled();
    const nodes = new Set(cluster.calls.map((c) => c.node));
    expect(nodes.size).toBe(1);
    expect(nodes.has('n1')).toBe(calculateSlot(key) <= 5460);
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

  it("names the seed that shows a member's instances", () => {
    const { svc } = makePoller(makeCluster({ seed: 'n1' }));

    expect(svc.shownOn('member')).toEqual({ connectionId: 'seed', name: 'prod cluster' });
    expect(svc.shownOn('seed')).toBeNull();
    expect(makePoller(makeCluster({ member: false })).svc.shownOn('member')).toBeNull();
  });
});
