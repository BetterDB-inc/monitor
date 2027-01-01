import calculateSlot from 'cluster-key-slot';
import type { StoredCacheProposal } from '@betterdb/shared';
import { AiKeyRouter } from '@app/ai-observability/ai-key-router.service';
import type { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type {
  ClusterDiscoveryService,
  DiscoveredNode,
} from '@app/cluster/cluster-discovery.service';
import { CacheApplyDispatcher } from '../cache-apply.dispatcher';
import type { CacheResolverService, ResolvedCache } from '../cache-resolver.service';
import { ApplyFailedError } from '../errors';

// Three primaries, applied through a seed (n1) that owns a third of the slots.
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

// What each primary says of itself in CLUSTER NODES: its config epoch and its slots.
type Slots = Record<string, string>;
const SLOTS: Slots = {
  n1: '1 connected 0-5460',
  n2: '2 connected 5461-10922',
  n3: '3 connected 10923-16383',
};

function makeCluster(opts: {
  keys?: string[];
  down?: string[];
  coordinator?: boolean;
  search?: string[];
  // One for each read of a primary's CLUSTER NODES; the last one repeats.
  topologies?: Array<Slots | Error>;
}) {
  const topologies = opts.topologies ?? [SLOTS];
  const reads: Record<string, number> = {};
  const present = new Set(opts.keys ?? []);
  const writes: Array<{ node: string; command: string; keys: string[] }> = [];
  const raw = (node: string) => ({
    options: { db: 0 },
    call: async (command: string, ...args: Array<string | number>) => {
      if (opts.down?.includes(node)) throw new Error('connect ECONNREFUSED');
      if (command === 'PING') return 'PONG';
      if (command === 'CLUSTER') {
        reads[node] = (reads[node] ?? 0) + 1;
        const now = topologies[Math.min(reads[node], topologies.length) - 1];
        if (now instanceof Error) throw now;
        return `other 10.0.0.8:6379@16379 slave n1 0 0 1 connected\n${node} 10.0.0.1:6379@16379 myself,master - 0 0 ${now[node]}\n`;
      }
      if (command === 'FT.INFO') {
        if (opts.coordinator === false) {
          throw new Error('ERR CLUSTER option is not valid in this configuration');
        }
        return ['mode', 'cluster'];
      }
      if (command === 'FT.SEARCH') return [opts.search?.length ?? 0, ...(opts.search ?? [])];
      if (command === 'SCAN') {
        const prefix = String(args[2]).replace(/\*$/, '').replace(/\\/g, '');
        return ['0', [...present].filter((k) => ownerOf(k) === node && k.startsWith(prefix))];
      }
      const keys = args.map(String);
      // A multi-key command over several slots, or on another node's slot.
      if (new Set(keys.slice(0, command === 'DEL' ? keys.length : 1).map(calculateSlot)).size > 1) {
        throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
      }
      if (ownerOf(keys[0]) !== node)
        throw new Error(`MOVED ${calculateSlot(keys[0])} 10.0.0.9:6379`);
      if (command === 'DEL') {
        writes.push({ node, command, keys });
        return keys.filter((k) => present.delete(k)).length;
      }
      if (command === 'HSET' || command === 'LPUSH' || command === 'LTRIM') {
        writes.push({ node, command, keys: [keys[0]] });
        return 1;
      }
      return command === 'ZRANGE' ? [] : null;
    },
  });
  const own = raw('n1');
  const seed = {
    getClient: () => own,
    getCapabilities: () => ({ clusterEnabled: true, dbType: 'valkey' }),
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
    getNodeConnection: async (id: string) => {
      if (opts.down?.includes(id)) throw new Error('connect ECONNREFUSED');
      return raw(id);
    },
  } as unknown as ClusterDiscoveryService;
  const dispatcherFor = (cache: ResolvedCache) =>
    new CacheApplyDispatcher(new AiKeyRouter(registry, clusterDiscovery), {
      resolveCacheByName: async () => cache,
    } as unknown as CacheResolverService);
  return { dispatcherFor, writes, present };
}

const SEMANTIC: ResolvedCache = {
  name: 'sc',
  type: 'semantic_cache',
  prefix: 'sc',
  capabilities: ['threshold_adjust'],
  protocol_version: 1,
  live: true,
};
const AGENT: ResolvedCache = { ...SEMANTIC, name: 'ac', type: 'agent_cache', prefix: 'ac' };

const proposal = (overrides: Partial<StoredCacheProposal>): StoredCacheProposal =>
  ({
    id: 'p1',
    connection_id: 'seed',
    cache_name: 'sc',
    cache_type: 'semantic_cache',
    proposal_type: 'threshold_adjust',
    proposal_payload: { category: null, current_threshold: 0.1, new_threshold: 0.5 },
    ...overrides,
  }) as StoredCacheProposal;

const invalidateTool = proposal({
  cache_name: 'ac',
  cache_type: 'agent_cache',
  proposal_type: 'invalidate',
  proposal_payload: { filter_kind: 'tool', filter_value: 'search', estimated_affected: 0 },
} as Partial<StoredCacheProposal>);
const TOOL_KEYS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => `ac:tool:search:${id}`);

const invalidateSemantic = proposal({
  proposal_type: 'invalidate',
  proposal_payload: {
    filter_kind: 'valkey_search',
    filter_expression: '@model:{gpt}',
    estimated_affected: 0,
  },
} as Partial<StoredCacheProposal>);
const ENTRY_KEYS = ['1', '2', '3', '4', '5', '6'].map((id) => `sc:entry:${id}`);

describe('CacheApplyDispatcher on a cluster', () => {
  it('spreads the fixture keys over the three primaries', () => {
    expect(new Set(TOOL_KEYS.map(ownerOf)).size).toBe(3);
    expect(new Set(ENTRY_KEYS.map(ownerOf)).size).toBe(3);
  });

  it('writes the threshold and its history on the primaries that own those keys', async () => {
    const { dispatcherFor, writes } = makeCluster({});

    await dispatcherFor(SEMANTIC).dispatch(proposal({}));

    expect(writes).toEqual([
      { node: ownerOf('sc:__config'), command: 'HSET', keys: ['sc:__config'] },
      { node: ownerOf('sc:__tuning_history'), command: 'LPUSH', keys: ['sc:__tuning_history'] },
      { node: ownerOf('sc:__tuning_history'), command: 'LTRIM', keys: ['sc:__tuning_history'] },
    ]);
  });

  it("deletes a tool's entries on every primary, one DEL for each slot", async () => {
    const other = 'ac:tool:other:a';
    const { dispatcherFor, writes, present } = makeCluster({ keys: [...TOOL_KEYS, other] });

    const outcome = await dispatcherFor(AGENT).dispatch(invalidateTool);

    expect(outcome.actualAffected).toBe(TOOL_KEYS.length);
    expect(outcome.details).toEqual({ filter_kind: 'tool', tool_name: 'search' });
    expect([...present]).toEqual([other]);
    expect(new Set(writes.map((w) => w.node)).size).toBe(3);
    for (const write of writes) {
      expect(new Set(write.keys.map(calculateSlot)).size).toBe(1);
      expect(write.keys.every((key) => ownerOf(key) === write.node)).toBe(true);
    }
  });

  it.each<[string, Array<Slots | Error>]>([
    [
      'a slot changed owner',
      [SLOTS, { ...SLOTS, n2: '2 connected 5461-10000', n3: '4 connected 10001-16383' }],
    ],
    ['slots moved away and back', [SLOTS, { ...SLOTS, n2: '5 connected 5461-10922' }]],
    [
      'two other primaries are moving a slot',
      [
        {
          ...SLOTS,
          n2: `${SLOTS.n2} [5461->-n3]`,
          n3: `${SLOTS.n3} [5461-<-n2]`,
        },
      ],
    ],
    ['the slots cannot be read again', [SLOTS, new Error('connect ECONNREFUSED')]],
  ])('marks a clear as possibly incomplete when %s during it', async (_case, topologies) => {
    const { dispatcherFor, present } = makeCluster({ keys: TOOL_KEYS, topologies });

    const outcome = await dispatcherFor(AGENT).dispatch(invalidateTool);

    expect(present.size).toBe(0);
    expect(outcome.actualAffected).toBe(TOOL_KEYS.length);
    expect(outcome.details).toMatchObject({
      possibly_incomplete: true,
      warning: expect.stringContaining('Cleared 8 keys. Slots moved between primaries'),
    });
  });

  it('deletes nothing when the slots cannot be read ahead of the clear', async () => {
    const { dispatcherFor, writes } = makeCluster({
      keys: TOOL_KEYS,
      topologies: [new Error('connect ECONNREFUSED')],
    });

    const failure = await dispatcherFor(AGENT)
      .dispatch(invalidateTool)
      .catch((err) => err);

    expect((failure as ApplyFailedError).details).toMatchObject({ reason: 'cluster_not_covered' });
    expect(writes).toEqual([]);
  });

  it('deletes nothing when a primary does not answer', async () => {
    const { dispatcherFor, writes, present } = makeCluster({ keys: TOOL_KEYS, down: ['n3'] });

    const failure = await dispatcherFor(AGENT)
      .dispatch(invalidateTool)
      .catch((err) => err);

    expect(failure).toBeInstanceOf(ApplyFailedError);
    expect((failure as ApplyFailedError).message).toContain(
      'cannot cover the cluster: Primary 10.0.0.3:6379 of the cluster does not answer',
    );
    expect((failure as ApplyFailedError).details).toMatchObject({
      reason: 'cluster_not_covered',
      underlying:
        'Primary 10.0.0.3:6379 of the cluster does not answer (connect ECONNREFUSED), so nothing was changed',
    });
    expect(writes).toEqual([]);
    expect(present.size).toBe(TOOL_KEYS.length);
  });

  it('deletes the entries a search finds, each on its own primary', async () => {
    const { dispatcherFor, writes, present } = makeCluster({
      keys: ENTRY_KEYS,
      search: ENTRY_KEYS,
    });

    const outcome = await dispatcherFor(SEMANTIC).dispatch(invalidateSemantic);

    expect(outcome.actualAffected).toBe(ENTRY_KEYS.length);
    expect(present.size).toBe(0);
    expect(writes.every((w) => w.keys.every((key) => ownerOf(key) === w.node))).toBe(true);
  });

  it('deletes nothing from a search that answers for one node only', async () => {
    const { dispatcherFor, writes } = makeCluster({
      keys: ENTRY_KEYS,
      search: ENTRY_KEYS.slice(0, 2),
      coordinator: false,
    });

    const failure = await dispatcherFor(SEMANTIC)
      .dispatch(invalidateSemantic)
      .catch((err) => err);

    expect(failure).toBeInstanceOf(ApplyFailedError);
    expect((failure as ApplyFailedError).details).toMatchObject({
      reason: 'cluster_not_covered',
      underlying:
        'The search coordinator is off on this cluster, so a search of sc:idx answers for one node only',
    });
    expect(writes).toEqual([]);
  });
});
