import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrometheusService } from '@app/prometheus/prometheus.service';
import { SettingsService } from '@app/settings/settings.service';
import { SlowLogAnalyticsService } from '@app/slowlog-analytics/slowlog-analytics.service';
import { CommandLogAnalyticsService } from '@app/commandlog-analytics/commandlog-analytics.service';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { ConnectionContext } from '@app/common/services/multi-connection-poller';
import type { ClusterNode } from '@app/common/types/metrics.types';
import { ClusterIdentityService } from '@app/cluster/cluster-identity.service';
import { AnomalyService } from '../anomaly.service';
import { ANOMALY_WEBHOOK_SINK, MetricType } from '../types';
import { OUTBOX_RETRY_BASE_MS } from '../anomaly-persistence-outbox';

const SEED = 'conn-a';
const MEMBERS = [SEED, 'conn-b', 'conn-c'];
const HOSTS: Record<string, string> = {
  'conn-a': '10.0.0.1',
  'conn-b': '10.0.0.2',
  'conn-c': '10.0.0.3',
};

function cnode(id: string, host: string, extra: Partial<ClusterNode> = {}): ClusterNode {
  return {
    id,
    address: `${host}:6379@16379`,
    flags: ['master'],
    master: '',
    pingSent: 0,
    pongReceived: 0,
    configEpoch: 1,
    linkState: 'connected',
    slots: [],
    ...extra,
  };
}

const HEALTHY = [
  cnode('nodeAAAAAAAA', '10.0.0.1', { slots: [[0, 5460]] }),
  cnode('nodeBBBBBBBB', '10.0.0.2', { slots: [[5461, 10922]] }),
  cnode('nodeCCCCCCCC', '10.0.0.3', { slots: [[10923, 16383]] }),
];
// nodeD gave up its slots to nodeA and stayed a primary in nodeA's shard (valkey#2261).
const SPLIT = [...HEALTHY, cnode('nodeDDDDDDDD', '10.0.0.4', { configEpoch: 0 })];
const SPLIT_SHARDS = [
  {
    shardId: 'shard-a',
    slots: [[0, 5460]],
    nodes: [
      { id: 'nodeAAAAAAAA', role: 'master' },
      { id: 'nodeDDDDDDDD', role: 'master' },
    ],
  },
];

// A prometheus stub that accepts any call: this spec is only about webhooks.
const anyMethod = (): unknown => {
  const calls: Record<string | symbol, jest.Mock> = {};
  return new Proxy(calls, {
    get: (target, key) => (key === 'then' ? undefined : (target[key] ??= jest.fn())),
  });
};

describe('AnomalyService: who receives the webhook for a cluster-wide alert', () => {
  let service: AnomalyService;
  let sink: { dispatchAnomalyWebhook: jest.Mock; dispatchSequenceWebhook: jest.Mock };
  let saveAnomalyEvent: jest.Mock;
  let configs: Record<string, Record<string, unknown>>;
  let ctxs: Record<string, ConnectionContext>;
  let topology: ClusterNode[];
  let clusterState: Record<string, string>;
  let unreadable: Set<string>;
  let now: number;
  let env: Record<string, string>;

  const autoMember = (nodeId: string) => ({
    membership: { seedId: SEED, nodeId, origin: 'auto', source: 'cluster' },
  });

  function memberCtx(connectionId: string): ConnectionContext {
    const host = HOSTS[connectionId];
    return {
      connectionId,
      connectionName: connectionId,
      host,
      port: 6379,
      client: {
        getInfoParsed: jest.fn().mockResolvedValue({
          server: { role: 'master' },
          clients: { connected_clients: '10', blocked_clients: '0' },
          memory: { used_memory: '1000000' },
          stats: { instantaneous_ops_per_sec: '100' },
          cluster: { cluster_enabled: '1' },
          cluster_enabled: '1',
        }),
        getAclList: jest.fn().mockResolvedValue([]),
        getClusterInfo: jest.fn(async () => ({
          cluster_state: clusterState[connectionId] ?? 'ok',
        })),
        getClusterShards: jest.fn(async () => SPLIT_SHARDS),
        getClusterNodes: jest.fn(async () => {
          if (unreadable.has(connectionId)) throw new Error('CLUSTER NODES failed');
          return topology.map((node) =>
            node.address.startsWith(`${host}:`)
              ? { ...node, flags: ['myself', ...node.flags] }
              : node,
          );
        }),
      },
    } as unknown as ConnectionContext;
  }

  async function build(connections: Record<string, Record<string, unknown>>): Promise<void> {
    configs = connections;
    ctxs = Object.fromEntries(Object.keys(connections).map((id) => [id, memberCtx(id)]));
    const observed = new Map<string, string>();
    const registry = {
      list: jest.fn(() =>
        Object.keys(configs).map((id) => ({ id, host: HOSTS[id], port: 6379, ...configs[id] })),
      ),
      get: jest.fn(),
      getConfig: jest.fn((id: string) =>
        configs[id] ? { id, host: HOSTS[id], port: 6379, name: id, ...configs[id] } : null,
      ),
      knownMemoryLimit: jest.fn().mockReturnValue(null),
      getDefaultId: jest.fn().mockReturnValue(null),
      isAutoRegistered: jest.fn().mockReturnValue(false),
      listMembers: jest.fn().mockReturnValue([]),
      sentinelDataNodeCredentials: jest.fn().mockReturnValue(null),
      findIdByHostPort: jest.fn().mockReturnValue(null),
      isListed: jest.fn().mockReturnValue(true),
      getNodeAvailabilityZones: jest.fn().mockReturnValue(undefined),
      noteObservedNodeId: jest.fn((id: string, nodeId?: string) => {
        if (nodeId) observed.set(id, nodeId);
      }),
      getObservedNodeId: jest.fn((id: string) => observed.get(id)),
      noteOutsideCluster: jest.fn(),
      isOutsideCluster: jest.fn().mockReturnValue(false),
      isRegisteredClient: jest.fn().mockReturnValue(true),
      findIdObservingNode: jest.fn().mockReturnValue(null),
    };
    saveAnomalyEvent = jest.fn().mockResolvedValue(undefined);
    const storage = {
      saveAnomalyEvent,
      getAnomalyEvents: jest.fn().mockResolvedValue([]),
      getAclEntries: jest.fn().mockResolvedValue([]),
      resolveAnomaly: jest.fn().mockResolvedValue(true),
      resolveOpenAnomaly: jest.fn().mockResolvedValue(true),
      saveCorrelatedGroup: jest.fn().mockResolvedValue(undefined),
      getCorrelatedGroups: jest.fn().mockResolvedValue([]),
      saveReplicationDivergenceWindows: jest.fn().mockResolvedValue(0),
      getReplicationDivergenceWindows: jest.fn().mockResolvedValue([]),
    };
    sink = {
      dispatchAnomalyWebhook: jest.fn().mockResolvedValue(undefined),
      dispatchSequenceWebhook: jest.fn().mockResolvedValue(undefined),
    };
    const module = await Test.createTestingModule({
      providers: [
        AnomalyService,
        { provide: ConnectionRegistry, useValue: registry },
        { provide: 'STORAGE_CLIENT', useValue: storage },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((key: string, fallback?: unknown) => env[key] ?? fallback) },
        },
        { provide: PrometheusService, useValue: anyMethod() },
        {
          provide: SettingsService,
          useValue: {
            getCachedSettings: jest.fn().mockReturnValue({
              anomalyPollIntervalMs: 1000,
              anomalyCacheTtlMs: 300000,
              anomalyPrometheusIntervalMs: 30000,
            }),
          },
        },
        {
          provide: SlowLogAnalyticsService,
          useValue: {
            getLastSeenId: jest.fn().mockReturnValue(null),
            getExternalEntryCount: jest.fn().mockReturnValue(null),
          },
        },
        {
          provide: CommandLogAnalyticsService,
          useValue: { getCachedEntries: jest.fn().mockReturnValue([]) },
        },
        { provide: ANOMALY_WEBHOOK_SINK, useValue: sink },
        {
          provide: ClusterIdentityService,
          useValue: new ClusterIdentityService(registry as never),
        },
      ],
    }).compile();
    service = module.get(AnomalyService);
    // onModuleInit is not called, so no timers start.
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(service['logger'], level).mockImplementation(() => undefined);
    }
  }

  const poll = (id: string): Promise<void> => (service as any).pollConnection(ctxs[id]);

  async function pollAll(): Promise<void> {
    for (const id of Object.keys(ctxs)) await poll(id);
  }

  // The empty primary is raised once it has lasted 30 seconds.
  const EMPTY_PRIMARY_GATE_MS = 31_000;

  async function splitTheCluster(): Promise<void> {
    await pollAll();
    topology = SPLIT;
    now += 1000;
    await pollAll();
    now += 1000;
    await pollAll();
    now += EMPTY_PRIMARY_GATE_MS;
    await pollAll();
  }

  const webhookCalls = (metricType: MetricType): unknown[][] =>
    sink.dispatchAnomalyWebhook.mock.calls.filter(([event]) => event.metricType === metricType);

  const threeFromASeed = () => ({
    'conn-a': {},
    'conn-b': autoMember('nodeBBBBBBBB'),
    'conn-c': autoMember('nodeCCCCCCCC'),
  });

  beforeEach(() => {
    now = 1_700_000_000_000;
    env = {};
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    topology = HEALTHY;
    clusterState = {};
    unreadable = new Set();
  });

  afterEach(() => jest.restoreAllMocks());

  it('names the other members for an empty primary filed under the seed', async () => {
    await build(threeFromASeed());

    await splitTheCluster();

    const calls = webhookCalls(MetricType.CLUSTER_TOPOLOGY);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ connectionId: SEED });
    expect([...(calls[0][1] as string[])].sort()).toEqual(['conn-b', 'conn-c']);
  });

  it('includes the reader when a member reads and the alert is filed under the seed', async () => {
    unreadable.add(SEED);
    await build(threeFromASeed());

    await splitTheCluster();

    const [[event, audience]] = webhookCalls(MetricType.CLUSTER_TOPOLOGY);
    expect(event).toMatchObject({ connectionId: SEED });
    expect([...(audience as string[])].sort()).toEqual(['conn-b', 'conn-c']);
  });

  it('names the others when the reader files under its own id (connections you added)', async () => {
    await build({ 'conn-a': {}, 'conn-b': {}, 'conn-c': {} });

    await splitTheCluster();

    const calls = webhookCalls(MetricType.CLUSTER_TOPOLOGY);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ connectionId: 'conn-a' });
    expect([...(calls[0][1] as string[])].sort()).toEqual(['conn-b', 'conn-c']);
  });

  it('passes no audience when the cluster has one connection', async () => {
    await build({ 'conn-a': {} });

    await splitTheCluster();

    const calls = webhookCalls(MetricType.CLUSTER_TOPOLOGY);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
  });

  it('passes no audience for an alert each connection raises for itself, the reader included', async () => {
    env.ANOMALY_OUTAGE_GROUP_WINDOW_MS = '0';
    await build(threeFromASeed());
    await pollAll();
    clusterState = { 'conn-a': 'fail', 'conn-b': 'fail' };
    now += 1000;
    await pollAll();

    const calls = webhookCalls(MetricType.CLUSTER_STATE);
    expect(calls.map(([event]) => (event as { connectionId: string }).connectionId).sort()).toEqual(
      ['conn-a', 'conn-b'],
    );
    for (const call of calls) expect(call).toHaveLength(1);
  });

  it('keeps the audience of the moment the alert was raised when the save is retried', async () => {
    await build(threeFromASeed());
    await pollAll();
    topology = SPLIT;
    saveAnomalyEvent.mockRejectedValue(new Error('storage down'));
    now += 1000;
    await pollAll();
    now += EMPTY_PRIMARY_GATE_MS;
    await pollAll();
    expect(webhookCalls(MetricType.CLUSTER_TOPOLOGY)).toHaveLength(0);

    delete configs['conn-c'];
    saveAnomalyEvent.mockResolvedValue(undefined);
    now += OUTBOX_RETRY_BASE_MS * 4;
    await (service as any).drainPersistenceOutbox();

    const calls = webhookCalls(MetricType.CLUSTER_TOPOLOGY);
    expect(calls).toHaveLength(1);
    expect([...(calls[0][1] as string[])].sort()).toEqual(['conn-b', 'conn-c']);
  });
});
