import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrometheusService } from '@app/prometheus/prometheus.service';
import { SettingsService } from '@app/settings/settings.service';
import { SlowLogAnalyticsService } from '@app/slowlog-analytics/slowlog-analytics.service';
import { CommandLogAnalyticsService } from '@app/commandlog-analytics/commandlog-analytics.service';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { ConnectionContext } from '@app/common/services/multi-connection-poller';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { StoredAnomalyEvent } from '@app/common/interfaces/storage-port.interface';
import { AnomalyService } from '../anomaly.service';
import {
  ANOMALY_WEBHOOK_SINK,
  AnomalyEvent,
  AnomalySeverity,
  AnomalyType,
  MetricType,
} from '../types';

const SEED = 'n0';
const NODES = Array.from({ length: 10 }, (_, i) => `n${i}`);

const anyMethod = (): unknown => {
  const calls: Record<string | symbol, jest.Mock> = {};
  return new Proxy(calls, {
    get: (target, key) => (key === 'then' ? undefined : (target[key] ??= jest.fn())),
  });
};

let seq = 0;
function spike(connectionId: string): AnomalyEvent {
  seq += 1;
  return {
    id: `spike-${seq}`,
    timestamp: Date.now(),
    metricType: MetricType.OPS_PER_SEC,
    anomalyType: AnomalyType.SPIKE,
    severity: AnomalySeverity.WARNING,
    value: 400,
    baseline: 100,
    stdDev: 50,
    zScore: 6,
    threshold: 2,
    message: `ops_per_sec spike on ${connectionId}`,
    resolved: false,
    connectionId,
  };
}

describe('AnomalyService: cluster-wide spike collapse', () => {
  let service: AnomalyService;
  let dispatch: jest.Mock;
  let dispatchScoped: jest.Mock;
  let saveAnomalyEvent: jest.Mock;
  let env: Record<string, string>;
  let ids: string[];

  const ctx = (connectionId: string) =>
    ({ connectionId, connectionName: connectionId, host: '10.0.0.1', port: 6379 }) as unknown as ConnectionContext;

  async function build(connectionIds: string[], clustered = true): Promise<void> {
    ids = connectionIds;
    const membership = (id: string) =>
      clustered && id !== SEED ? { membership: { seedId: SEED, nodeId: id, origin: 'auto', source: 'cluster' } } : {};
    const registry = {
      list: jest.fn(() => ids.map((id) => ({ id, host: '10.0.0.1', port: 6379 }))),
      get: jest.fn(),
      getConfig: jest.fn((id: string) =>
        ids.includes(id) ? { id, host: '10.0.0.1', port: 6379, name: id, ...membership(id) } : null,
      ),
      getDefaultId: jest.fn().mockReturnValue(null),
      isAutoRegistered: jest.fn().mockReturnValue(false),
      listMembers: jest.fn((id: string) =>
        clustered && id === SEED ? ids.filter((other) => other !== SEED).map((other) => ({ id: other })) : [],
      ),
      sentinelDataNodeCredentials: jest.fn().mockReturnValue(null),
      findIdByHostPort: jest.fn().mockReturnValue(null),
      isListed: jest.fn().mockReturnValue(true),
      getNodeAvailabilityZones: jest.fn().mockReturnValue(undefined),
      noteObservedNodeId: jest.fn(),
      getObservedNodeId: jest.fn(),
      noteOutsideCluster: jest.fn(),
      isOutsideCluster: jest.fn().mockReturnValue(false),
      isRegisteredClient: jest.fn().mockReturnValue(true),
      findIdObservingNode: jest.fn().mockReturnValue(null),
    };
    saveAnomalyEvent = jest.fn().mockResolvedValue(undefined);
    dispatch = jest.fn().mockResolvedValue(undefined);
    dispatchScoped = jest.fn().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      providers: [
        AnomalyService,
        { provide: ConnectionRegistry, useValue: registry },
        {
          provide: 'STORAGE_CLIENT',
          useValue: {
            saveAnomalyEvent,
            getAnomalyEvents: jest.fn().mockResolvedValue([]),
            getAclEntries: jest.fn().mockResolvedValue([]),
            resolveAnomaly: jest.fn().mockResolvedValue(true),
            saveCorrelatedGroup: jest.fn().mockResolvedValue(undefined),
            getCorrelatedGroups: jest.fn().mockResolvedValue([]),
          },
        },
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
        {
          provide: ANOMALY_WEBHOOK_SINK,
          useValue: {
            dispatchAnomalyWebhook: dispatch,
            dispatchScopedAnomalyWebhook: dispatchScoped,
            dispatchSequenceWebhook: jest.fn(),
          },
        },
      ],
    }).compile();
    service = module.get(AnomalyService);
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(service['logger'], level).mockImplementation(() => undefined);
    }
  }

  const markPolled = (connectionIds: string[]) =>
    connectionIds.forEach((id) => (service as any).lastPolledAt.set(id, Date.now()));
  const offer = (id: string) => (service as any).addSpikeAnomaly(spike(id), ctx(id));
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);
    env = {};
  });

  afterEach(() => jest.useRealTimers());

  it('ten nodes spiking produce one webhook', async () => {
    await build(NODES);
    markPolled(NODES);
    NODES.forEach((id) => void offer(id));
    await settle();
    expect(dispatch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(saveAnomalyEvent).toHaveBeenCalledTimes(10);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toEqual(
      expect.objectContaining({ clusterWide: true, affectedConnections: 10, scopeConnections: 10 }),
    );
    const members = saveAnomalyEvent.mock.calls.map(([row]) => row).filter((row) => row.fleetEpisodeId);
    expect(members).toHaveLength(9);
  });

  it('two nodes produce two webhooks', async () => {
    await build(NODES);
    markPolled(NODES);
    void offer('n1');
    void offer('n2');
    await jest.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('ANOMALY_FLEET_WINDOW_MS=0 dispatches immediately', async () => {
    env.ANOMALY_FLEET_WINDOW_MS = '0';
    await build(NODES);
    markPolled(NODES);
    await offer('n1');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('a standalone connection dispatches immediately', async () => {
    await build(['solo'], false);
    await offer('solo');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('shutdown saves held findings', async () => {
    await build(NODES);
    markPolled(NODES);
    ['n1', 'n2', 'n3'].forEach((id) => void offer(id));
    await settle();
    expect(saveAnomalyEvent).not.toHaveBeenCalled();
    await service.onModuleDestroy();
    expect(saveAnomalyEvent).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('shutdown sends one alert for a cluster-wide episode', async () => {
    await build(NODES);
    markPolled(['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
    ['n1', 'n2', 'n3'].forEach((id) => void offer(id));
    await settle();
    await service.onModuleDestroy();
    expect(saveAnomalyEvent).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('a finding raised while shutting down is still saved', async () => {
    await build(NODES);
    markPolled(NODES);
    await service.onModuleDestroy();
    await offer('n1');
    expect(saveAnomalyEvent).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("the cluster-wide alert also reaches webhooks scoped to the members' connections", async () => {
    await build(NODES);
    markPolled(['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
    ['n1', 'n2', 'n3'].forEach((id) => void offer(id));
    await jest.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [alert, audience] = dispatch.mock.calls[0];
    expect([alert.connectionId, ...audience].sort()).toEqual(['n1', 'n2', 'n3']);
  });

  it('a node outside the alert gets its own scoped webhook during the hold', async () => {
    await build(NODES);
    markPolled(['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
    ['n1', 'n2', 'n3'].forEach((id) => void offer(id));
    await jest.advanceTimersByTimeAsync(10_000);
    await settle();
    await offer('n4');
    await settle();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatchScoped).toHaveBeenCalledTimes(1);
    const [finding, audience] = dispatchScoped.mock.calls[0];
    expect(finding.connectionId).toBe('n4');
    expect(audience).toEqual(['n4']);
  });

  it('a node that stopped polling is not counted', async () => {
    await build(NODES);
    markPolled(NODES.slice(0, 4));
    ['n0', 'n1', 'n2'].forEach((id) => void offer(id));
    await jest.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0].message).toContain('on 3 of 4 nodes');
  });
});

describe('AnomalyService: reading cluster-wide episodes', () => {
  let service: AnomalyService;
  let storage: MemoryAdapter;

  const row = (id: string, connectionId: string, extra: Partial<StoredAnomalyEvent> = {}): StoredAnomalyEvent => ({
    id,
    timestamp: Date.now() - 1000,
    metricType: MetricType.OPS_PER_SEC,
    anomalyType: AnomalyType.SPIKE,
    severity: AnomalySeverity.WARNING,
    value: 400,
    baseline: 100,
    stdDev: 50,
    zScore: 6,
    threshold: 2,
    message: id,
    resolved: false,
    connectionId,
    ...extra,
  });

  beforeEach(async () => {
    storage = new MemoryAdapter();
    await storage.initialize();
    const module = await Test.createTestingModule({
      providers: [
        AnomalyService,
        { provide: ConnectionRegistry, useValue: anyMethod() },
        { provide: 'STORAGE_CLIENT', useValue: storage },
        { provide: ConfigService, useValue: { get: jest.fn((_key: string, fallback?: unknown) => fallback) } },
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
        { provide: SlowLogAnalyticsService, useValue: anyMethod() },
        { provide: CommandLogAnalyticsService, useValue: anyMethod() },
        { provide: ANOMALY_WEBHOOK_SINK, useValue: anyMethod() },
      ],
    }).compile();
    service = module.get(AnomalyService);
    for (const [id, connectionId, extra] of [
      ['lead', 'n0', { clusterWide: true, affectedConnections: 3, scopeConnections: 4 }],
      ['m1', 'n1', { fleetEpisodeId: 'lead' }],
      ['solo', 'n3', {}],
    ] as const) {
      await storage.saveAnomalyEvent(row(id, connectionId, extra), connectionId);
    }
    (service as any).recentAnomalies.push({ ...row('m2', 'n2'), fleetEpisodeId: 'lead' });
  });

  const ids = async (connectionId?: string, fleet?: { includeMembers?: boolean; episodeId?: string }) =>
    (await service.getRecentAnomalies(undefined, undefined, undefined, undefined, 100, connectionId, false, fleet))
      .map((e) => e.id)
      .sort();

  it('the unfiltered list hides members', async () => {
    expect(await ids()).toEqual(['lead', 'solo']);
  });

  it('includeMembers shows them', async () => {
    expect(await ids(undefined, { includeMembers: true })).toEqual(['lead', 'm1', 'm2', 'solo']);
  });

  it('a connection-filtered list keeps its own member row', async () => {
    expect(await ids('n1')).toEqual(['m1']);
  });

  it('an episode id returns the leader and members from other connections', async () => {
    expect(await ids('n3', { episodeId: 'lead' })).toEqual(['lead', 'm1', 'm2']);
  });

  describe('episode members', () => {
    const members = async () =>
      (await service.getFleetEpisodeMembers('lead')).map((e) => `${e.connectionId}:${e.id}`).sort();

    it('lists the first finding of each node', async () => {
      expect(await members()).toEqual(['n0:lead', 'n1:m1', 'n2:m2']);
    });

    it('keeps an original member older than a minute and past a thousand later findings', async () => {
      const now = Date.now();
      await storage.saveAnomalyEvent(row('old', 'n5', { fleetEpisodeId: 'lead', timestamp: now - 10 * 60_000 }), 'n5');
      for (let i = 0; i < 1200; i++) {
        await storage.saveAnomalyEvent(row(`r${i}`, 'n4', { fleetEpisodeId: 'lead', timestamp: now + i }), 'n4');
      }
      expect(await members()).toEqual(['n0:lead', 'n1:m1', 'n2:m2', 'n4:r0', 'n5:old']);
    });

    it('lists a late node once and drops late rows from original nodes', async () => {
      const late = { fleetEpisodeId: 'lead', fleetJoinedLate: true };
      await storage.saveAnomalyEvent(row('late1', 'n1', { ...late, timestamp: Date.now() }), 'n1');
      await storage.saveAnomalyEvent(row('late6', 'n6', { ...late, timestamp: Date.now() }), 'n6');
      await storage.saveAnomalyEvent(row('late6b', 'n6', { ...late, timestamp: Date.now() + 1 }), 'n6');
      expect(await members()).toEqual(['n0:lead', 'n1:m1', 'n2:m2', 'n6:late6']);
    });
  });

  describe('node view', () => {
    beforeEach(async () => {
      const keys = (service as any).connectionClusterKeys as Map<string, string>;
      for (const id of ['seed', 'c1', 'c2']) keys.set(id, 'cluster-a');
      const observed: Record<string, string> = { c1: 'n1', c2: 'n2' };
      (service['connectionRegistry'].getObservedNodeId as jest.Mock).mockImplementation((id: string) => observed[id]);
      await storage.saveAnomalyEvent(
        row('topology', 'seed', { node: { nodeId: 'n1', address: '10.0.0.1:6379', role: 'primary' } }),
        'seed',
      );
    });

    it("a node's list includes a seed-filed topology event about it", async () => {
      expect(await ids('c1')).toContain('topology');
      expect(await ids('c2')).not.toContain('topology');
    });

    it("a node's list includes events filed under its seed before the seed is polled", async () => {
      ((service as any).connectionClusterKeys as Map<string, string>).delete('seed');
      (service as any).clusterIdentity = {
        eventConnectionOf: jest.fn((id: string) => (id === 'c1' || id === 'c2' ? 'seed' : id)),
      };
      expect(await ids('c1')).toContain('topology');
      expect(await ids('c2')).not.toContain('topology');
    });

    it("a node's cached summary counts a seed-filed event about it", async () => {
      (service as any).recentAnomalies.push(
        row('seed-warning', 'seed', { node: { nodeId: 'n1', address: '10.0.0.1:6379', role: 'primary' } }),
      );
      const since = Date.now() - 60_000;
      const n1 = await service.getSummary(since, undefined, 'c1');
      const n2 = await service.getSummary(since, undefined, 'c2');
      expect([n1.totalEvents, n1.bySeverity[AnomalySeverity.WARNING]]).toEqual([1, 1]);
      expect([n2.totalEvents, n2.bySeverity[AnomalySeverity.WARNING]]).toEqual([0, 0]);
    });
  });

  it('a stored leader keeps its cluster-wide fields', async () => {
    const [lead] = await service.getRecentAnomalies(undefined, undefined, undefined, undefined, 100, 'n0');
    expect(lead).toEqual(expect.objectContaining({ clusterWide: true, affectedConnections: 3, scopeConnections: 4 }));
  });
});
