import { Logger } from '@nestjs/common';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  type DatabaseConnectionConfig,
  type PlacementGateResult,
  type PlacementPolicy,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { ShardLoadSample } from '@app/cluster/shard-load';
import type { ClusterNode } from '@app/common/types/metrics.types';
import type { ShardLoadListener } from '@app/cluster/shard-load.service';
import {
  PlacementService,
  PlacementModeError,
  PlacementPolicyConflictError,
  PlacementPolicyError,
  PlacementPolicyUnreadableError,
  MODULE_REFUSAL_TOPOLOGY_MS,
  rebalancePolicyOf,
} from '../placement.service';
import { DEFAULT_REBALANCE_POLICY } from '../../anomaly-detection/rebalance-planner';
import type { PlacementPrimaryRead } from '../placement-support';
import type { ServedHotShardDetail } from '../../anomaly-detection/hot-shard-detector';
import type { RebalanceNoPlan, RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import type { PlacementNodeFacts } from '../placement-facts';
import type { PlacementGateSignal } from '../placement-gate';
import type { ExportBufferLimit } from '../placement-export-buffer';
import {
  PlacementRunner,
  type PlacementPolicyOf,
  type PlacementStepGate,
} from '../placement-runner';
import type { PlacementAction, PlacementStep } from '@betterdb/shared';
import { stepsOf } from '../placement-steps';
import { ANONYMOUS_PLACEMENT_ACTOR, SYSTEM_PLACEMENT_ACTOR } from '../placement-actor';

const valkey9 = { dbType: 'valkey' as const, version: '9.0.0' };

function healthyNodes(): PlacementNodeFacts {
  const ids = ['a', 'b', 'c'];
  const each = <T>(value: T) => Object.fromEntries(ids.map((id) => [id, value]));
  return {
    nodes: ids.map((id) => ({
      id,
      address: `${id}:7000`,
      role: 'master' as const,
      state: 'healthy' as const,
      shardId: id,
      collected: true,
      configEpoch: 1,
    })),
    clusterStateOk: true,
    migrations: 'none',
    persistence: each({ forkRunning: false }),
    replication: each({ replicasInSync: true }),
    pingP50Ms: each(1),
    memory: each({ usedBytes: 0, maxBytes: 0, policy: 'noeviction' }),
  };
}

function withUncollectedReplica(epoch: number): PlacementNodeFacts {
  const facts = healthyNodes();
  facts.nodes.push({
    id: 'b2',
    address: 'b2:7000',
    role: 'replica',
    state: 'healthy',
    shardId: 'b',
    collected: false,
    configEpoch: epoch,
  });
  facts.persistence.b2 = { forkRunning: false };
  facts.pingP50Ms.b2 = 1;
  return facts;
}

function polledNodes(replicaEpoch: number): ClusterNode[] {
  const primary = (id: string) => ({ id, flags: ['master'], master: '-', configEpoch: 1 });
  return [
    primary('a'),
    primary('b'),
    primary('c'),
    { id: 'b2', flags: ['slave'], master: 'b', configEpoch: replicaEpoch },
  ] as unknown as ClusterNode[];
}

const moduleRefusal =
  'ERR The module ldap does not support atomic slot migrations. Please ensure all modules have declared support for atomic slot migration and try again';

function primaries(): PlacementPrimaryRead[] {
  return [
    { address: '10.0.0.1:7001', server: valkey9, migrateSlotsCommand: true },
    { address: '10.0.0.2:7002', server: valkey9, migrateSlotsCommand: true },
    { address: '10.0.0.3:7003', server: valkey9, migrateSlotsCommand: true },
  ];
}

const sample: ShardLoadSample = {
  timestamp: Date.now(),
  settling: false,
  shards: ['a', 'b', 'c'].map((nodeId, index) => ({
    nodeId,
    address: `${nodeId}:7000`,
    slotCount: 5461,
    measuredSlots: 5461,
    cpuUsecPerSecond: index === 0 ? 900_000 : 300_000,
    sustainCpuUsecPerSecond: index === 0 ? 900_000 : 300_000,
    baselineCpuUsecPerSecond: 300_000,
    sustainReset: false,
    networkBytesInPerSecond: 0,
    networkBytesOutPerSecond: 0,
    cpuShare: null,
    networkShare: null,
  })),
};

interface Setup {
  storage?: MemoryAdapter;
  configs?: Record<string, Partial<DatabaseConnectionConfig>>;
  clusterEnabled?: boolean;
  clusterProbeFailed?: boolean;
  env?: Record<string, string>;
  signIn?: boolean;
  cloud?: boolean;
  primaries?: PlacementPrimaryRead[] | null;
  enterprise?: boolean;
  licenceValidated?: boolean;
  licenceFailed?: boolean;
}

async function setup(options: Setup = {}) {
  const storage = options.storage ?? new MemoryAdapter();
  if (!options.storage) await storage.initialize();
  const configs: Record<string, Partial<DatabaseConnectionConfig>> = options.configs ?? {
    seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
  };
  const registry = {
    getConfig: jest.fn((id: string) => (configs[id] ? ({ name: id, ...configs[id] } as DatabaseConnectionConfig) : null)),
    get: jest.fn(() => ({
      getCapabilities: (): {
        clusterEnabled: boolean;
        clusterProbeFailed: boolean;
        hasClusterSlotStats: boolean;
      } => ({
        clusterEnabled: options.clusterEnabled ?? true,
        clusterProbeFailed: options.clusterProbeFailed ?? false,
        hasClusterSlotStats: true,
      }),
    })),
  };
  const anomaly = {
    readPlacementPrimaries: jest.fn(async () => (options.primaries === undefined ? primaries() : options.primaries)),
    setRebalancePolicyResolver: jest.fn(),
    setClusterNodesObserver: jest.fn(),
    placementPlans: jest.fn((): RebalancePlan[] => []),
    placementNoPlan: jest.fn((): string | null => null),
    placementOpenEvents: jest.fn(async (): Promise<PlacementGateSignal[]> => []),
    placementIncidents: jest.fn(async () => ({ incidents: [], historyFrom: null })),
    readPlacementNodeFacts: jest.fn(async () => healthyNodes()),
    readExportLimit: jest.fn(
      async (): Promise<ExportBufferLimit | null> => ({
        hardBytes: 256 * 1024 ** 2,
        softBytes: 64 * 1024 ** 2,
        softSeconds: 60,
      }),
    ),
    readReplicationRate: jest.fn(async (): Promise<number | null> => 100 * 1024 ** 2),
    writeStreamUnavailable: jest.fn((): boolean => false),
    slotBytesInOf: jest.fn((): number | null => 0),
    bytesPerKeyOf: jest.fn(async (): Promise<number | null> => 10),
    prepareSlotMove: jest.fn(
      async (): Promise<{ status: string; reason?: string }> => ({ status: 'ready' }),
    ),
    placementActionProposed: jest.fn(),
    readPrimaryCpu: jest.fn(
      async (): Promise<Record<
        string,
        { cpuSec: number; at: number; moved?: number; commands?: number }
      > | null> => null,
    ),
  };
  const real = new PlacementRunner({ store: storage, port: {} as never });
  const runner = {
    run: jest.fn(),
    checkProposal: jest.fn(real.checkProposal.bind(real)),
    expireProposal: jest.fn(real.expireProposal.bind(real)),
    setGate: jest.fn(),
    budgetOf: jest.fn(async () => ({ jobsUsed: 0, bytesUsed: 0 })),
    cooldownOf: jest.fn(async () => ({
      cooldown: new Set<number>(),
      noReturn: new Map<number, Set<string>>(),
    })),
    movedShardsSince: jest.fn((): string[] => []),
    revisionOf: jest.fn((): number => 0),
    settledRollbacks: jest.fn(async (actions: PlacementAction[]) => actions),
    movesOf: jest.fn((): Array<{ nodeId: string; sentAt: number }> => []),
    approve: jest.fn(),
    reject: jest.fn(),
    cancelAction: jest.fn(),
    rollbackAction: jest.fn(),
    previewRollback: jest.fn(),
    setProposer: jest.fn(),
    setAutoPause: jest.fn(),
    launchApproved: jest.fn(async () => {}),
    autoLoadBefore: jest.fn(() => ({ pings: [], monitorId: 'monitor-1' })),
    monitorId: 'monitor-1',
    actionOpen: jest.fn(() => false),
    observeNodeCpu: jest.fn(),
    observeNodeRedirects: jest.fn(),
  };
  const activity = { record: jest.fn(async () => {}) };
  const env = {
    BETTERDB_SLOT_MIGRATION: 'true',
    BETTERDB_PLACEMENT_AUTO: 'true',
    STORAGE_TYPE: 'sqlite',
    ...options.env,
  };
  const license = {
    hasFeature: jest.fn(() => options.enterprise !== false),
    isValidationComplete: jest.fn(() => options.licenceValidated !== false),
    lastValidationFailed: jest.fn(() => options.licenceFailed === true),
    getLicenseTier: jest.fn(() => (options.enterprise === false ? 'pro' : 'enterprise')),
  };
  const webhooks = { dispatchPlacementModeChanged: jest.fn(async () => {}) };
  const config = { get: jest.fn((key: string) => env[key as keyof typeof env]) };
  const prometheus = { collectsClusterSlotStats: jest.fn(() => true), shardLoadStalenessMs: 90_000 };
  const listeners: ShardLoadListener[] = [];
  const shardLoad = {
    getLatest: jest.fn((): ShardLoadSample | null => sample),
    reportsUsage: jest.fn((): boolean | null => true),
    setSustainMinutes: jest.fn(),
    addListener: jest.fn((listener: ShardLoadListener) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    }),
  };
  const clusterMetrics = { usesClusterWideSlotStats: jest.fn(async () => true) };
  const service = new PlacementService(
    storage,
    registry as never,
    anomaly as never,
    runner as never,
    config as never,
    prometheus as never,
    { enabled: options.signIn ?? true, mode: options.cloud ? 'cloud' : 'self-hosted' } as never,
    shardLoad as never,
    clusterMetrics as never,
    activity as never,
    license as never,
    webhooks as never,
  );
  service.onModuleInit();
  const feed = (
    seedId: string,
    from: number,
    to: number,
    at = (timestamp: number) => ({ ...sample, timestamp }),
  ) => {
    for (let timestamp = from; timestamp <= to; timestamp += 5_000) {
      for (const listener of listeners) listener.sample(seedId, at(timestamp));
    }
  };
  return {
    service,
    storage,
    registry,
    anomaly,
    runner,
    activity,
    webhooks,
    license,
    prometheus,
    shardLoad,
    clusterMetrics,
    configs,
    listeners,
    feed,
  };
}

const withMember: Record<string, Partial<DatabaseConnectionConfig>> = {
  seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
  member: {
    id: 'member',
    host: '10.0.0.2',
    port: 7002,
    membership: { seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' },
  },
};

async function settled(): Promise<void> {
  await new Promise((done) => setImmediate(done));
}

const badMove = (storage: MemoryAdapter, id: string, createdAt: number, source = 'a') =>
  storage.createPlacementAction(
    {
      id,
      connectionId: 'seed',
      clusterNodes: [source, 'b'],
      kind: 'spread',
      state: 'ineffective',
      modeAtCreation: 'auto',
      plan: {
        sourceShardId: source,
        moves: [
          {
            targetShardId: 'b',
            targetAddr: 'b:7000',
            ranges: [[0, 10]],
            slotCount: 11,
            keyCount: 100,
            cpuUsecPerSecond: 1000,
          },
        ],
      } as unknown as RebalancePlan,
      settingsSnapshot: { ...DEFAULT_PLACEMENT_SETTINGS },
      policyVersion: 0,
      gateDecisions: [],
      approvedBy: null,
      proposedBy: null,
      loadBefore: null,
      loadProjected: null,
      loadMeasured: null,
      verdict: { verdict: 'ineffective' },
      sourceShardId: source,
      rollbackOf: null,
      rolledBackBy: null,
      createdAt,
      approvedAt: createdAt,
      startedAt: createdAt,
      endedAt: createdAt + 1,
      verifiedAt: createdAt + 1,
      anomalyEventIds: [],
      message: null,
    },
    [],
  );

describe('PlacementService', () => {
  it('starts a connection with no stored policy in Observe', async () => {
    const { service } = await setup();
    const status = await service.getStatus('seed');
    expect(status).toMatchObject({ connectionId: 'seed', mode: 'observe', effectiveMode: 'observe' });
    expect(status.selectableModes).toEqual(['observe', 'recommend', 'approve', 'auto']);
    expect(status.pausedAt).toBeNull();
    expect(status.autoOptIn).toBeNull();
  });

  it('reads the stored mode and the balance from the latest sample', async () => {
    const { service, storage } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    const status = await service.getStatus('seed');
    expect(status.mode).toBe('recommend');
    expect(status.effectiveMode).toBe('recommend');
    expect(status.balance?.shards[0]).toMatchObject({ shardId: 'a', ratio: 3, overTrigger: true });
    expect(status.support.issues).toEqual([]);
  });

  it('lists each held plan with its safety checks outside Observe', async () => {
    const { service, storage, anomaly } = await setup();
    anomaly.placementPlans.mockReturnValue([
      {
        kind: 'plan',
        sourceShardId: 'a',
        moves: [
          { targetShardId: 'b', ranges: [[0, 5]] },
          { targetShardId: 'c', ranges: [[6, 9]] },
          { targetShardId: 'b', ranges: [[10, 12]] },
        ],
        execution: { available: false, blockedBy: 'plan_outdated' },
      } as unknown as RebalancePlan,
    ]);
    anomaly.placementOpenEvents.mockResolvedValue([
      { metricType: 'persistence_child', nodeId: 'c', openedAt: Date.now() },
    ]);
    expect((await service.getStatus('seed')).recommendations).toEqual([]);
    expect(anomaly.readPlacementNodeFacts).not.toHaveBeenCalled();

    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    expect((await service.getStatus('seed')).recommendations).toEqual([
      {
        sourceShardId: 'a',
        targetShardIds: ['b', 'c'],
        gate: {
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'fork', scope: 'target', nodeId: 'c' })],
          warnings: ['b', 'c'].map((target) =>
            expect.objectContaining({
              kind: 'export_buffer_estimate',
              detail: expect.stringContaining(`The size of the move to ${target} is not known yet`),
            }),
          ),
        },
        execution: { available: false, blockedBy: 'plan_outdated' },
        autoHold: null,
      },
    ]);
    expect(anomaly.placementPlans).toHaveBeenCalledWith('seed');
  });

  it('reads the cluster once for every plan it lists', async () => {
    const { service, storage, anomaly } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    const plan = (sourceShardId: string, from: number) =>
      ({
        kind: 'plan',
        sourceShardId,
        moves: [{ targetShardId: 'c', ranges: [[from, from + 3]] }],
        execution: { available: true },
      }) as unknown as RebalancePlan;
    anomaly.placementPlans.mockReturnValue([plan('a', 0), plan('b', 10)]);
    const { recommendations } = await service.getStatus('seed');
    expect(recommendations.map((each) => each.gate.allowed)).toEqual([true, true]);
    expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(1);
    expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledWith('seed', ['a', 'c', 'b']);
    expect(anomaly.placementOpenEvents).toHaveBeenCalledTimes(1);
    expect(anomaly.placementIncidents).toHaveBeenCalledTimes(1);
  });

  it('reads the sustained trigger of each shard from the samples it was handed', async () => {
    const { service, feed } = await setup();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);

    const shards = (await service.getStatus('seed')).balance?.shards;

    expect(shards?.find((each) => each.shardId === 'a')).toMatchObject({
      sustainRatio: 3,
      baselineRatio: 1,
      trigger: 'over',
      warmUntil: null,
    });
    expect(shards?.find((each) => each.shardId === 'b')).toMatchObject({ trigger: 'under' });
  });

  it('shows a shard as warming up while its load history is short', async () => {
    const { service, feed } = await setup();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 60_000, now);

    const row = (await service.getStatus('seed')).balance?.shards[0];

    expect(row?.trigger).toBe('short_history');
    expect(row?.warmUntil).toBeGreaterThanOrEqual(now + 23 * 60_000);
  });

  it('shows a shard with no samples yet as warming up with no end time', async () => {
    const { service } = await setup();

    const row = (await service.getStatus('seed')).balance?.shards[0];

    expect(row).toMatchObject({ trigger: 'short_history', warmUntil: null });
  });

  it('reads the policy when a connection starts tracking load, and fires with no one reading', async () => {
    const { service, shardLoad, storage, listeners, feed } = await setup();
    await storage.savePlacementSettings(
      {
        connectionId: 'seed',
        settings: { ...DEFAULT_PLACEMENT_SETTINGS, sustainMinutes: 20 },
        updatedAt: 1,
        modeIfNew: 'observe',
      },
      0,
    );
    for (const listener of listeners) listener.tracking('seed');
    await settled();
    expect(shardLoad.setSustainMinutes).toHaveBeenLastCalledWith('seed', 20);

    const start = Date.now() - 30 * 60_000;
    feed('seed', start, start + 30 * 60_000);

    expect(service.triggerOf('seed', 'a', start + 30 * 60_000)).toMatchObject({
      state: 'over',
      firedAt: start + 16 * 60_000,
    });
    expect(service.triggerOf('seed', 'b', start + 30 * 60_000)?.firedAt).toBeNull();
  });

  it('reads the policy on the first sample when nothing has read it yet', async () => {
    const { shardLoad, listeners } = await setup();
    for (const listener of listeners) listener.sample('seed', sample);
    await settled();

    expect(shardLoad.setSustainMinutes).toHaveBeenLastCalledWith('seed', 30);
  });

  it('reads the CPU of the primaries on each sample outside Observe and hands it to the runner', async () => {
    const { service, storage, anomaly, runner, listeners } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: 1 });
    await service.settingsOf('seed');
    anomaly.readPrimaryCpu.mockResolvedValue({
      a: { cpuSec: 12.5, at: 100 },
      b: { cpuSec: 3, at: 200 },
    });

    for (const listener of listeners) listener.sample('seed', sample);
    await settled();

    expect(anomaly.readPrimaryCpu).toHaveBeenCalledWith('seed');
    expect(runner.observeNodeCpu).toHaveBeenCalledWith(
      'seed',
      expect.any(Number),
      { a: 12.5, b: 3 },
      { a: 100, b: 200 },
    );
  });

  it('hands the MOVED and command counters of the primaries to the runner when they were read', async () => {
    const { service, storage, anomaly, runner, listeners } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: 1 });
    await service.settingsOf('seed');
    anomaly.readPrimaryCpu.mockResolvedValue({
      a: { cpuSec: 12.5, at: 100, moved: 40, commands: 9000 },
      b: { cpuSec: 3, at: 200 },
    });

    for (const listener of listeners) listener.sample('seed', sample);
    await settled();

    expect(runner.observeNodeRedirects).toHaveBeenCalledWith('seed', {
      at: expect.any(Number),
      movedByNode: { a: 40 },
      commandsByNode: { a: 9000 },
      atByNode: { a: 100 },
    });
  });

  it('reads no CPU of the primaries in Observe unless an action is open', async () => {
    const { service, anomaly, runner, listeners } = await setup();
    await service.settingsOf('seed');

    for (const listener of listeners) listener.sample('seed', sample);
    await settled();
    expect(anomaly.readPrimaryCpu).not.toHaveBeenCalled();

    runner.actionOpen.mockReturnValue(true);
    for (const listener of listeners) listener.sample('seed', sample);
    await settled();
    expect(anomaly.readPrimaryCpu).toHaveBeenCalledTimes(1);
  });

  it('reads the CPU of the primaries once at a time, and keeps going after a failed read', async () => {
    const { service, storage, anomaly, runner, listeners } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    await service.settingsOf('seed');
    let answer: (cpu: Record<string, { cpuSec: number; at: number }> | null) => void = () =>
      undefined;
    anomaly.readPrimaryCpu.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );

    for (const listener of listeners) listener.sample('seed', sample);
    for (const listener of listeners) listener.sample('seed', sample);
    expect(anomaly.readPrimaryCpu).toHaveBeenCalledTimes(1);
    answer(null);
    await settled();
    expect(runner.observeNodeCpu).not.toHaveBeenCalled();

    anomaly.readPrimaryCpu.mockRejectedValueOnce(new Error('ECONNRESET'));
    for (const listener of listeners) listener.sample('seed', sample);
    await settled();
    for (const listener of listeners) listener.sample('seed', sample);
    await settled();
    expect(anomaly.readPrimaryCpu).toHaveBeenCalledTimes(3);
  });

  it('reads a trigger whose samples stopped longer ago than the staleness bound as short', async () => {
    const { service, feed } = await setup();
    const start = Date.now() - 40 * 60_000;
    await service.settingsOf('seed');
    feed('seed', start, start + 30 * 60_000);

    expect(service.triggerOf('seed', 'a', start + 30 * 60_000 + 90_000)?.state).toBe('over');
    expect(service.triggerOf('seed', 'a', start + 30 * 60_000 + 90_001)).toMatchObject({
      state: 'short_history',
      firedAt: null,
      warmUntil: null,
    });
  });

  it('starts the warm-up again when the load tracker resets or the trigger settings change', async () => {
    const { service, listeners, feed } = await setup();
    const start = Date.now() - 30 * 60_000;
    const end = start + 30 * 60_000;
    await service.settingsOf('seed');
    feed('seed', start, end);
    expect(service.triggerOf('seed', 'a', end)?.state).toBe('over');

    for (const listener of listeners) listener.reset('seed');
    expect(service.triggerOf('seed', 'a', end)).toMatchObject({
      state: 'short_history',
      coveredMs: 0,
    });

    feed('seed', start, end);
    await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, resolveRatio: 1.4 }, 0);
    expect(service.triggerOf('seed', 'a', end)?.state).toBe('over');
    await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, triggerRatio: 2.5 }, 1);
    expect(service.triggerOf('seed', 'a', end)).toMatchObject({
      state: 'short_history',
      coveredMs: 0,
    });
  });

  it('stops listening to the load tracker when the module is destroyed', async () => {
    const { service, listeners } = await setup();
    service.onModuleDestroy();
    expect(listeners).toHaveLength(0);
  });

  it('hands the sustain minutes of the policy to the load tracker', async () => {
    const { service, shardLoad } = await setup();
    await service.getStatus('seed');
    expect(shardLoad.setSustainMinutes).toHaveBeenLastCalledWith('seed', 30);

    await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, sustainMinutes: 45 }, 0);
    expect(shardLoad.setSustainMinutes).toHaveBeenLastCalledWith('seed', 45);
  });

  it('keeps the saved sustain minutes when an older read finishes after the save', async () => {
    const { service, shardLoad, storage } = await setup();
    const before = await storage.getPlacementPolicy('seed');
    let finish: (policy: PlacementPolicy | null) => void = () => undefined;
    jest
      .spyOn(storage, 'getPlacementPolicy')
      .mockImplementationOnce(() => new Promise((done) => (finish = done)));
    const slow = service.settingsOf('seed');
    await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, sustainMinutes: 45 }, 0);
    finish(before);
    await slow;
    expect(shardLoad.setSustainMinutes).toHaveBeenLastCalledWith('seed', 45);
  });

  it('leaves the balance out once the latest sample is older than the staleness bound', async () => {
    const { service, shardLoad } = await setup();
    shardLoad.getLatest.mockReturnValue({ ...sample, timestamp: Date.now() - 90_001 });
    expect((await service.getStatus('seed')).balance).toBeNull();
  });

  it('counts slot stats as off when the readings carry no usage counters', async () => {
    const { service, storage, shardLoad } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    shardLoad.reportsUsage.mockReturnValue(false);
    const status = await service.getStatus('seed');
    expect(status.effectiveMode).toBe('observe');
    expect(status.support.modes.recommend.blockedBy).toBe('slot_stats_off');
  });

  it('answers for a member with its seed', async () => {
    const { service, storage, anomaly } = await setup({
      configs: {
        seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
        member: { id: 'member', host: '10.0.0.2', port: 7002, membership: { seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' } },
      },
    });
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    const status = await service.getStatus('member');
    expect(status.connectionId).toBe('seed');
    expect(status.mode).toBe('recommend');
    expect(anomaly.readPlacementPrimaries).toHaveBeenCalledWith('seed');
  });

  it('writes the mode on the seed when set through a member', async () => {
    const { service, storage } = await setup({
      configs: {
        seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
        member: { id: 'member', host: '10.0.0.2', port: 7002, membership: { seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' } },
      },
    });
    await service.setMode('member', 'recommend');
    expect((await storage.getPlacementPolicy('seed'))?.mode).toBe('recommend');
    expect(await storage.getPlacementPolicy('member')).toBeNull();
  });

  describe('policy', () => {
    const tighter = {
      ...DEFAULT_PLACEMENT_SETTINGS,
      sustainMinutes: 45,
      excludedSlots: [7],
      excludedShardIds: ['c'],
    };

    it('reads the default policy at version 0 when none is stored', async () => {
      const { service } = await setup();
      expect(await service.getStatus('seed')).toMatchObject({
        settings: DEFAULT_PLACEMENT_SETTINGS,
        policyVersion: 0,
      });
    });

    it('saves a valid policy at the version it read, keeping the mode', async () => {
      const { service, storage } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      const status = await service.setSettings('seed', tighter, 0);
      expect(status).toMatchObject({ mode: 'recommend', settings: tighter, policyVersion: 1 });
      expect(await storage.getPlacementPolicy('seed')).toMatchObject({
        mode: 'recommend',
        settings: tighter,
        version: 1,
      });
    });

    it('stores every node of an excluded shard, and an unknown ID as given', async () => {
      const { service, storage, registry } = await setup();
      registry.get.mockReturnValue({
        getCapabilities: () => ({ clusterEnabled: true, hasClusterSlotStats: true }),
        getClusterNodes: async () => [
          { id: 'c', master: '-' },
          { id: 'c-replica', master: 'c' },
          { id: 'd', master: '-' },
        ],
      } as never);
      const status = await service.setSettings(
        'seed',
        { ...tighter, excludedShardIds: ['c', 'gone'] },
        0,
      );
      expect(status.settings.excludedShardIds).toEqual(['c', 'gone', 'c-replica']);
      expect(status).toMatchObject({ exclusionsExpanded: true, exclusionsExpandProblem: null });
      expect((await storage.getPlacementPolicy('seed'))?.settings.excludedShardIds).toEqual([
        'c',
        'gone',
        'c-replica',
      ]);
    });

    it('stores the excluded shards as given when the topology cannot be read', async () => {
      const { service, storage, registry } = await setup();
      registry.get.mockReturnValue({
        getCapabilities: () => ({ clusterEnabled: true, hasClusterSlotStats: true }),
        getClusterNodes: async () => {
          throw new Error('connection lost');
        },
      } as never);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const status = await service.setSettings('seed', tighter, 0);
        expect((await storage.getPlacementPolicy('seed'))?.settings.excludedShardIds).toEqual([
          'c',
        ]);
        expect(status).toMatchObject({
          policyVersion: 1,
          exclusionsExpanded: false,
          exclusionsExpandProblem: 'connection lost',
        });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('were not added (connection lost)'));
      } finally {
        warn.mockRestore();
      }
    });

    it('does not warn about the excluded shards of a save refused at an old version', async () => {
      const { service, registry } = await setup();
      await service.setSettings('seed', DEFAULT_PLACEMENT_SETTINGS, 0);
      registry.get.mockReturnValue({
        getCapabilities: () => ({ clusterEnabled: true, hasClusterSlotStats: true }),
        getClusterNodes: async () => {
          throw new Error('connection lost');
        },
      } as never);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        await expect(service.setSettings('seed', tighter, 0)).rejects.toThrow(
          PlacementPolicyConflictError,
        );
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('were not added'));
      } finally {
        warn.mockRestore();
      }
    });

    it('saves the excluded shards as typed and says so when CLUSTER NODES takes over 2 s', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const { service, storage, registry } = await setup();
        registry.get.mockReturnValue({
          getCapabilities: () => ({ clusterEnabled: true, hasClusterSlotStats: true }),
          getClusterNodes: () => new Promise(() => undefined),
        } as never);
        const saving = service.setSettings('seed', tighter, 0);
        await jest.advanceTimersByTimeAsync(2_000);
        expect(await saving).toMatchObject({
          exclusionsExpanded: false,
          exclusionsExpandProblem: 'CLUSTER NODES did not answer within 2 s',
        });
        expect((await storage.getPlacementPolicy('seed'))?.settings.excludedShardIds).toEqual([
          'c',
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        jest.useRealTimers();
      }
    });

    it('says nothing was left out when no shard is excluded', async () => {
      const { service } = await setup();
      expect(
        await service.setSettings('seed', { ...tighter, excludedShardIds: [] }, 0),
      ).toMatchObject({ exclusionsExpanded: true, exclusionsExpandProblem: null });
    });

    it('stores the mode a connection runs in when its first policy is saved', async () => {
      const { service, storage } = await setup({ env: { STORAGE_TYPE: 'memory' } });
      await service.setSettings('seed', tighter, 0);
      expect((await storage.getPlacementPolicy('seed'))?.mode).toBe('recommend');
    });

    it('writes the policy on the seed when saved through a member', async () => {
      const { service, storage } = await setup({
        configs: {
          seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
          member: {
            id: 'member',
            host: '10.0.0.2',
            port: 7002,
            membership: { seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' },
          },
        },
      });
      await service.setSettings('member', tighter, 0);
      expect((await storage.getPlacementPolicy('seed'))?.settings).toEqual(tighter);
      expect(await storage.getPlacementPolicy('member')).toBeNull();
    });

    it('refuses an inconsistent policy with every error', async () => {
      const { service, storage } = await setup();
      const saving = service.setSettings(
        'seed',
        { ...tighter, resolveRatio: 3, verifyTolerance: 2 },
        0,
      );
      await expect(saving).rejects.toThrow(PlacementPolicyError);
      await expect(saving).rejects.toMatchObject({
        errors: [
          expect.stringContaining('verifyTolerance'),
          expect.stringContaining('resolveRatio'),
        ],
      });
      expect(await storage.getPlacementPolicy('seed')).toBeNull();
    });

    it('refuses a policy saved at a version that is no longer stored', async () => {
      const { service } = await setup();
      await service.setSettings('seed', tighter, 0);
      await expect(service.setSettings('seed', DEFAULT_PLACEMENT_SETTINGS, 0)).rejects.toThrow(
        PlacementPolicyConflictError,
      );
      expect((await service.getStatus('seed')).settings).toEqual(tighter);
    });

    it('draws the balance lines from the policy', async () => {
      const { service } = await setup();
      await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, triggerRatio: 4 }, 0);
      const status = await service.getStatus('seed');
      expect(status.balance).toMatchObject({ triggerRatio: 4 });
      expect(status.balance?.shards[0]).toMatchObject({
        shardId: 'a',
        ratio: 3,
        overTrigger: false,
      });
    });

    it('hands the planner the policy of the seed, on top of the planner defaults', async () => {
      const { service, anomaly } = await setup();
      service.onModuleInit();
      const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
        seedId: string,
      ) => Promise<unknown>;
      expect(await resolve('seed')).toEqual(DEFAULT_REBALANCE_POLICY);

      await service.setSettings(
        'seed',
        { ...tighter, nodeCpuLimitUsecPerSecond: 600_000, resolveRatio: 1.4 },
        0,
      );

      expect(await resolve('seed')).toEqual({
        ...DEFAULT_REBALANCE_POLICY,
        nodeCpuLimitUsecPerSecond: 600_000,
        resolveRatio: 1.4,
        excludedShardIds: ['c'],
        excludedSlots: [7],
      });
    });

    it('lets the planner read the policy once per half minute', async () => {
      const { service, anomaly, storage } = await setup();
      service.onModuleInit();
      const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
        seedId: string,
      ) => Promise<unknown>;
      const read = jest.spyOn(storage, 'getPlacementPolicy');
      await resolve('seed');
      await resolve('seed');
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('lets the guard read the policy once per half minute', async () => {
      const { service, runner, storage } = await setup();
      service.onModuleInit();
      const guardPolicyOf = runner.setGate.mock.calls.at(-1)?.[2] as (
        seedId: string,
      ) => Promise<{ settings: { abortLatencyMs: number }; mode: string }>;
      const read = jest.spyOn(storage, 'getPlacementPolicy');

      const first = await guardPolicyOf('seed');
      await guardPolicyOf('seed');

      expect(read).toHaveBeenCalledTimes(1);
      expect(first.settings.abortLatencyMs).toEqual(expect.any(Number));
      expect(first.mode).toEqual(expect.any(String));
    });

    it('keeps one policy read in flight while the store hangs', async () => {
      const { service, runner, storage } = await setup();
      service.onModuleInit();
      const guardPolicyOf = runner.setGate.mock.calls.at(-1)?.[2] as (
        seedId: string,
      ) => Promise<unknown>;
      const read = jest
        .spyOn(storage, 'getPlacementPolicy')
        .mockReturnValue(new Promise<never>(() => {}));

      void guardPolicyOf('seed');
      void guardPolicyOf('seed');
      await new Promise((resolve) => setImmediate(resolve));

      expect(read).toHaveBeenCalledTimes(1);
    });

    it('gives the planner a policy saved on another instance after half a minute', async () => {
      jest.useFakeTimers({ now: 1_000_000 });
      try {
        const { service, anomaly, storage } = await setup();
        service.onModuleInit();
        const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
          seedId: string,
        ) => Promise<{ excludedSlots: readonly number[] }>;
        await resolve('seed');
        await storage.savePlacementSettings(
          { connectionId: 'seed', settings: tighter, updatedAt: 2, modeIfNew: 'observe' },
          0,
        );
        expect((await resolve('seed')).excludedSlots).toEqual([]);
        jest.setSystemTime(1_030_001);
        expect((await resolve('seed')).excludedSlots).toEqual([7]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('gives the runner a policy saved on another instance at once', async () => {
      const { service, anomaly, runner, storage } = await setup();
      service.onModuleInit();
      const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
        seedId: string,
      ) => Promise<unknown>;
      const limitsOf = runner.setGate.mock.calls.at(-1)?.[1] as (
        seedId: string,
      ) => Promise<{ settings: { excludedSlots: readonly number[] } }>;
      await resolve('seed');
      await storage.savePlacementSettings(
        { connectionId: 'seed', settings: tighter, updatedAt: 2, modeIfNew: 'observe' },
        0,
      );

      expect((await limitsOf('seed')).settings.excludedSlots).toEqual([7]);
    });

    it('holds the planner when the cached policy is old and the storage cannot be read', async () => {
      jest.useFakeTimers({ now: 1_000_000 });
      try {
        const { service, anomaly, storage } = await setup();
        service.onModuleInit();
        const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
          seedId: string,
        ) => Promise<unknown>;
        await resolve('seed');
        jest.spyOn(storage, 'getPlacementPolicy').mockRejectedValue(new Error('db down'));
        jest.setSystemTime(1_030_001);
        await expect(resolve('seed')).rejects.toThrow('db down');
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a saved policy in the cache when an older read finishes after the save', async () => {
      const { service, anomaly, storage } = await setup();
      service.onModuleInit();
      const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
        seedId: string,
      ) => Promise<{ excludedSlots: readonly number[] }>;
      const before = await storage.getPlacementPolicy('seed');
      let finish: (policy: PlacementPolicy | null) => void = () => undefined;
      jest
        .spyOn(storage, 'getPlacementPolicy')
        .mockImplementationOnce(() => new Promise((done) => (finish = done)));
      const slow = service.getStatus('seed');
      await service.setSettings('seed', tighter, 0);
      finish(before);
      expect((await slow).policyVersion).toBe(0);
      expect((await resolve('seed')).excludedSlots).toEqual([7]);
    });

    it('answers a save from the row it wrote, even when a read after it fails', async () => {
      const { service, storage } = await setup();
      const settings = { ...tighter, excludedShardIds: [] };
      jest
        .spyOn(storage, 'getPlacementPolicy')
        .mockResolvedValueOnce(null)
        .mockRejectedValue(new Error('db down'));
      await expect(service.setSettings('seed', settings, 0)).resolves.toMatchObject({
        settings,
        policyVersion: 1,
      });
    });

    it('publishes no policy read that finishes after its seed was removed', async () => {
      const { service, storage, configs, shardLoad } = await setup();
      let finish: (policy: PlacementPolicy | null) => void = () => undefined;
      jest
        .spyOn(storage, 'getPlacementPolicy')
        .mockImplementationOnce(() => new Promise((done) => (finish = done)));
      const slow = service.getStatus('seed');
      delete configs.seed;
      finish({
        connectionId: 'seed',
        mode: 'recommend',
        settings: { ...DEFAULT_PLACEMENT_SETTINGS, sustainMinutes: 45 },
        version: 1,
        updatedAt: 1,
      });
      await slow.catch(() => undefined);
      expect(shardLoad.setSustainMinutes).not.toHaveBeenCalledWith('seed', 45);
    });

    it('reads the settings with their version from the half-minute cache', async () => {
      const { service, storage } = await setup();
      expect(await service.settingsOf('seed')).toEqual({
        settings: DEFAULT_PLACEMENT_SETTINGS,
        version: 0,
        invalid: null,
        paused: false,
        autoOptIn: null,
      });
      await storage.savePlacementSettings(
        { connectionId: 'seed', settings: tighter, updatedAt: 2, modeIfNew: 'observe' },
        0,
      );

      expect((await service.settingsOf('seed')).version).toBe(0);
      expect((await service.getStatus('seed')).policyVersion).toBe(1);
      expect(await service.settingsOf('seed')).toEqual({
        settings: tighter,
        version: 1,
        invalid: null,
        paused: false,
        autoOptIn: null,
      });
    });

    it.each([
      [2, 2],
      [10, DEFAULT_REBALANCE_POLICY.maxTargets],
      [0, 1],
    ])(
      'plans for at most as many targets as an hourly budget of %d moves, %d',
      (maxMigrationsPerHour, maxTargets) => {
        expect(
          rebalancePolicyOf({ ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour }).maxTargets,
        ).toBe(maxTargets);
      },
    );

    it('plans for no more targets than the hourly budget has left', async () => {
      const { service, storage, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.budgetOf.mockResolvedValue({
        jobsUsed: DEFAULT_PLACEMENT_SETTINGS.maxMigrationsPerHour - 1,
        bytesUsed: 0,
      });
      expect((await service.rebalancePolicyFor('seed')).maxTargets).toBe(1);
      expect(runner.budgetOf).toHaveBeenLastCalledWith('seed');
    });

    it('maps the settings the planner uses over the planner defaults', () => {
      expect(rebalancePolicyOf({ ...tighter, resolveRatio: 1.5 })).toEqual({
        ...DEFAULT_REBALANCE_POLICY,
        resolveRatio: 1.5,
        excludedShardIds: ['c'],
        excludedSlots: [7],
      });
    });

    describe('a stored policy that does not validate', () => {
      function storedInvalid(exclusionsReadable: boolean): PlacementPolicy {
        return {
          connectionId: 'seed',
          mode: 'recommend',
          settings: { ...tighter, sustainMinutes: DEFAULT_PLACEMENT_SETTINGS.sustainMinutes },
          version: 5,
          updatedAt: 1,
          invalid: { problems: ['sustainMinutes: Too big'], exclusionsReadable },
        };
      }

      afterEach(() => jest.restoreAllMocks());

      it('shows the problem on the status, warns once, and plans with the exclusions it read', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const { service, anomaly, storage } = await setup();
        jest.spyOn(storage, 'getPlacementPolicy').mockResolvedValue(storedInvalid(true));
        service.onModuleInit();
        const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
          seedId: string,
        ) => Promise<unknown>;

        expect(await service.getStatus('seed')).toMatchObject({
          policyVersion: 5,
          policyInvalid: { problems: ['sustainMinutes: Too big'], exclusionsReadable: true },
          settings: { excludedShardIds: ['c'], excludedSlots: [7] },
        });
        await service.getStatus('seed');
        expect(await resolve('seed')).toMatchObject({
          excludedShardIds: ['c'],
          excludedSlots: [7],
        });

        const warnings = warn.mock.calls.filter(([message]) =>
          String(message).includes('does not validate'),
        );
        expect(warnings).toHaveLength(1);
        expect(String(warnings[0][0])).toContain('version 5');
      });

      it('plans nothing while its exclusions cannot be read', async () => {
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const { service, anomaly, storage } = await setup();
        jest.spyOn(storage, 'getPlacementPolicy').mockResolvedValue(storedInvalid(false));
        service.onModuleInit();
        const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
          seedId: string,
        ) => Promise<unknown>;

        await expect(resolve('seed')).rejects.toThrow(PlacementPolicyUnreadableError);
        expect((await service.getStatus('seed')).policyInvalid).toEqual({
          problems: ['sustainMinutes: Too big'],
          exclusionsReadable: false,
        });
      });
    });

    it('fails the planner read when storage fails and nothing was read before', async () => {
      const { service, anomaly, storage } = await setup();
      service.onModuleInit();
      const resolve = anomaly.setRebalancePolicyResolver.mock.calls[0][0] as (
        seedId: string,
      ) => Promise<unknown>;
      jest.spyOn(storage, 'getPlacementPolicy').mockRejectedValue(new Error('db down'));
      await expect(resolve('seed')).rejects.toThrow('db down');
    });
  });

  describe('turning on Auto', () => {
    const admin = { userId: 'u1', email: 'u1@example.com', via: 'session' as const, tokenId: null };

    it('names the connection an admin types to turn on Auto, or its id when it has none', async () => {
      const named = await setup({ configs: { seed: { id: 'seed', name: 'prod east', host: 'h', port: 1 } } });
      expect((await named.service.getStatus('seed')).connectionName).toBe('prod east');
      const unnamed = await setup({ configs: { seed: { id: 'seed', name: '', host: 'h', port: 1 } } });
      expect((await unnamed.service.getStatus('seed')).connectionName).toBe('seed');
    });

    it('refuses Auto without the connection name', async () => {
      const { service, storage } = await setup();
      await expect(service.setMode('seed', 'auto', admin)).rejects.toMatchObject({
        message: 'Type the connection name to turn on Auto.',
        blockedBy: null,
      });
      expect(await storage.getPlacementPolicy('seed')).toBeNull();
    });

    it('refuses Auto with a name that is not the connection name', async () => {
      const { service } = await setup();
      await expect(service.setMode('seed', 'auto', admin, 'Seed')).rejects.toThrow(
        'Type the connection name to turn on Auto.',
      );
    });

    it('refuses Auto with no signed-in admin to name', async () => {
      const { service } = await setup();
      await expect(service.setMode('seed', 'auto', undefined, 'seed')).rejects.toThrow(
        'Auto needs a signed-in admin.',
      );
    });

    it.each([['token'], ['cli'], ['system']] as const)(
      'refuses Auto from a %s actor, so only a signed-in admin can turn it on',
      async (via) => {
        const { service } = await setup();
        await expect(service.setMode('seed', 'auto', { ...admin, via }, 'seed')).rejects.toThrow(
          'Auto needs a signed-in admin.',
        );
      },
    );

    it('refuses Auto on an install without sign-in', async () => {
      const { service } = await setup({ signIn: false });
      await expect(service.setMode('seed', 'auto', admin, 'seed')).rejects.toMatchObject({
        blockedBy: 'no_sign_in',
      });
    });

    it('checks the support verdict before the caller and the name', async () => {
      const { service } = await setup({ enterprise: false });
      const token = { ...admin, via: 'token' as const };

      await expect(service.setMode('seed', 'auto', token, 'wrong')).rejects.toMatchObject({
        blockedBy: 'tier',
      });
    });

    it('names the first reason that blocks Auto, not_connected before tier', async () => {
      const { service, registry } = await setup({ enterprise: false });
      registry.get.mockReturnValue({
        getCapabilities: () => {
          throw new Error('Capabilities not yet detected');
        },
      });

      await expect(service.setMode('seed', 'auto', admin, 'seed')).rejects.toMatchObject({
        blockedBy: 'not_connected',
      });
    });

    it('refuses Auto below Enterprise with the tier reason', async () => {
      const { service } = await setup({ enterprise: false });
      await expect(service.setMode('seed', 'auto', admin, 'seed')).rejects.toMatchObject({
        blockedBy: 'tier',
      });
    });

    it('reports the licence tier the upgrade prompt names', async () => {
      const { service } = await setup({ enterprise: false });
      expect(service.licenseTier()).toBe('pro');
    });

    it('refuses Auto while BETTERDB_PLACEMENT_AUTO is off', async () => {
      const { service } = await setup({ env: { BETTERDB_PLACEMENT_AUTO: 'false' } });
      expect((await service.getStatus('seed')).selectableModes).not.toContain('auto');
      await expect(service.setMode('seed', 'auto', admin, 'seed')).rejects.toMatchObject({
        blockedBy: 'auto_flag_off',
      });
    });

    it('stores the opt-in with who, when, the policy version, host and port', async () => {
      const { service, storage } = await setup();
      const before = Date.now();

      const status = await service.setMode('seed', 'auto', admin, 'seed');

      const optIn = (await storage.getPlacementPolicy('seed'))?.autoOptIn;
      expect(optIn).toEqual({
        userId: 'u1',
        email: 'u1@example.com',
        at: expect.any(Number),
        policyVersion: 0,
        host: '10.0.0.1',
        port: 7001,
      });
      expect(optIn?.at).toBeGreaterThanOrEqual(before);
      expect(status).toMatchObject({
        mode: 'auto',
        effectiveMode: 'auto',
        autoOptIn: optIn,
        autoDrop: null,
      });
    });

    it('answers a conflict when the policy is saved after Auto read its version', async () => {
      const { service, storage, webhooks } = await setup();
      const read = storage.getPlacementPolicy.bind(storage);
      jest.spyOn(storage, 'getPlacementPolicy').mockImplementationOnce(async (id) => {
        const policy = await read(id);
        await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, sustainMinutes: 45 }, 0);
        return policy;
      });

      await expect(service.setMode('seed', 'auto', admin, 'seed')).rejects.toBeInstanceOf(
        PlacementPolicyConflictError,
      );

      const stored = await storage.getPlacementPolicy('seed');
      expect(stored?.mode).not.toBe('auto');
      expect(stored?.autoOptIn).toBeUndefined();
      expect(stored?.version).toBe(1);
      expect(webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('sends placement.mode.changed with reason admin', async () => {
      const { service, webhooks } = await setup();

      await service.setMode('seed', 'auto', admin, 'seed');

      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith({
        connectionId: 'seed',
        from: 'observe',
        to: 'auto',
        reason: 'admin',
        actor: { via: 'session', userId: 'u1', email: 'u1@example.com' },
        detail: null,
        timestamp: expect.any(Number),
        instance: { host: '10.0.0.1', port: 7001 },
      });
    });

    it('sends a null email for a change made without sign-in', async () => {
      const { service, webhooks } = await setup();

      await service.setMode('seed', 'approve', ANONYMOUS_PLACEMENT_ACTOR);

      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: { via: 'anonymous', userId: 'anonymous', email: null },
        }),
      );
    });

    it('clears the opt-in when an admin moves off Auto', async () => {
      const { service, storage, webhooks } = await setup();
      await service.setMode('seed', 'auto', admin, 'seed');

      const status = await service.setMode('seed', 'approve', admin);

      expect((await storage.getPlacementPolicy('seed'))?.autoOptIn).toBeUndefined();
      expect(status.autoOptIn).toBeNull();
      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: 'auto', to: 'approve', reason: 'admin' }),
      );
    });

    it('names the mode each write replaced when two admins change the mode at once', async () => {
      const { service, storage, webhooks } = await setup();
      await service.setMode('seed', 'approve', admin);
      webhooks.dispatchPlacementModeChanged.mockClear();
      const save = storage.savePlacementMode.bind(storage);
      let autoSaved!: () => void;
      const autoDone = new Promise<void>((resolve) => (autoSaved = resolve));
      jest.spyOn(storage, 'savePlacementMode').mockImplementation(async (write) => {
        if (write.mode === 'approve') await autoDone;
        const saved = await save(write);
        if (write.mode === 'auto') autoSaved();
        return saved;
      });

      await Promise.all([
        service.setMode('seed', 'approve', admin),
        service.setMode('seed', 'auto', admin, 'seed'),
      ]);

      expect((await storage.getPlacementPolicy('seed'))?.mode).toBe('approve');
      expect(
        webhooks.dispatchPlacementModeChanged.mock.calls.map((call) => {
          const [change] = call as unknown as [{ from: string; to: string }];
          return [change.from, change.to];
        }),
      ).toEqual([
        ['approve', 'auto'],
        ['auto', 'approve'],
      ]);
    });

    it('sends no webhook when the mode stays the same', async () => {
      const { service, webhooks } = await setup();
      await service.setMode('seed', 'recommend', admin);
      webhooks.dispatchPlacementModeChanged.mockClear();

      await service.setMode('seed', 'recommend', admin);

      expect(webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });
  });

  describe('dropping Auto', () => {
    afterEach(() => jest.restoreAllMocks());
    const admin = { userId: 'u1', email: 'u1@example.com', via: 'session' as const, tokenId: null };
    const optedIn = async (options: Setup = {}) => {
      const t = await setup(options);
      await t.service.setMode('seed', 'auto', admin, 'seed');
      t.webhooks.dispatchPlacementModeChanged.mockClear();
      t.activity.record.mockClear();
      return t;
    };
    const tickOf = (runner: Awaited<ReturnType<typeof setup>>['runner']) =>
      (runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>)[0][0];
    it('drops Auto to Approve when a saved policy loosens a rule', async () => {
      const { service, storage, webhooks, activity } = await optedIn();

      const saved = await service.setSettings(
        'seed',
        { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6, triggerRatio: 2.5 },
        0,
      );

      expect(saved).toMatchObject({
        mode: 'approve',
        autoOptIn: null,
        autoDrop: {
          reason: 'policy_loosened',
          detail: 'A policy save that loosens maxMigrationsPerHour was started.',
        },
      });
      expect((await storage.getPlacementPolicy('seed'))?.settings.maxMigrationsPerHour).toBe(6);
      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          from: 'auto',
          to: 'approve',
          reason: 'policy_loosened',
          actor: { via: 'system', userId: 'system:placement', email: null },
          detail: 'A policy save that loosens maxMigrationsPerHour was started.',
        }),
      );
      expect(activity.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'placement.mode.dropped',
          connectionId: 'seed',
          details: {
            from: 'auto',
            to: 'approve',
            reason: 'policy_loosened',
            detail: 'A policy save that loosens maxMigrationsPerHour was started.',
          },
        }),
      );
    });

    it('keeps Auto when a saved policy only tightens', async () => {
      const { service, webhooks } = await optedIn();

      const saved = await service.setSettings(
        'seed',
        { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 2, triggerRatio: 2.5 },
        0,
      );

      expect(saved).toMatchObject({ mode: 'auto', autoDrop: null });
      expect(saved.autoOptIn).not.toBeNull();
      expect(webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('keeps the shared opt-in and runs as Approve on a monitor that reaches the cluster at another address', async () => {
      const t = await optedIn();
      const other = await setup({
        storage: t.storage,
        configs: { seed: { id: 'seed', host: 'cluster.internal', port: 7001 } },
      });

      const status = await other.service.getStatus('seed');

      expect(status).toMatchObject({ mode: 'auto', effectiveMode: 'approve', autoDrop: null });
      expect(status.support.modes.auto.blockedBy).toBe('host_changed');
      await tickOf(other.runner)();
      expect((await t.storage.getPlacementPolicy('seed'))?.autoOptIn).toBeTruthy();
      expect(other.webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
      expect(await t.service.getStatus('seed')).toMatchObject({ mode: 'auto', effectiveMode: 'auto' });
    });

    it('keeps Auto on one monitor whose connection is pointed at another cluster and back', async () => {
      const configs = { seed: { id: 'seed', host: '10.0.0.1', port: 7001 } };
      const t = await optedIn({ configs });

      configs.seed.host = '10.0.0.5';
      const moved = await t.service.getStatus('seed');
      await tickOf(t.runner)();
      configs.seed.host = '10.0.0.1';

      expect(moved).toMatchObject({ mode: 'auto', effectiveMode: 'approve', autoDrop: null });
      expect(moved.support.modes.auto.blockedBy).toBe('host_changed');
      expect(await t.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'auto',
        autoOptIn: expect.objectContaining({ host: '10.0.0.1', port: 7001 }),
      });
      expect(t.webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('keeps Auto when the cluster probe failed at connect', async () => {
      const t = await optedIn();
      const probed = await setup({
        storage: t.storage,
        clusterEnabled: false,
        clusterProbeFailed: true,
      });

      expect(await probed.service.getStatus('seed')).toMatchObject({ mode: 'auto', autoDrop: null });
      expect(probed.webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('answers a status read with Auto kept when the drop write fails', async () => {
      const t = await optedIn();
      const { service, storage, webhooks } = await setup({ storage: t.storage, clusterEnabled: false });
      jest.spyOn(storage, 'dropPlacementAuto').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const status = await service.getStatus('seed');

      expect(status).toMatchObject({ mode: 'auto', autoDrop: null });
      expect(webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('Could not check Auto on seed: SQLITE_BUSY');
    });

    it('keeps the shared opt-in and runs as Approve on a monitor whose licence lapses to Pro', async () => {
      const t = await optedIn();
      const lapsed = await setup({ storage: t.storage, enterprise: false });

      expect(await lapsed.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'approve',
        autoDrop: null,
      });
      await (lapsed.runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>)[0][0]();
      expect((await t.storage.getPlacementPolicy('seed'))?.autoOptIn).toBeTruthy();
      expect(lapsed.webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
      expect(await t.service.getStatus('seed')).toMatchObject({ mode: 'auto', effectiveMode: 'auto' });
    });

    it('runs as Approve on the same monitor as soon as its licence lapses to Pro', async () => {
      const t = await optedIn();
      expect(await t.service.getStatus('seed')).toMatchObject({ effectiveMode: 'auto' });

      t.license.hasFeature.mockReturnValue(false);

      expect(await t.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'approve',
      });
    });

    it('keeps the shared opt-in on a monitor with BETTERDB_PLACEMENT_AUTO off', async () => {
      const t = await optedIn();
      const off = await setup({
        storage: t.storage,
        env: { BETTERDB_PLACEMENT_AUTO: 'false' },
      });

      expect(await off.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'approve',
        autoDrop: null,
      });
      expect((await t.storage.getPlacementPolicy('seed'))?.autoOptIn).toBeTruthy();
    });

    it('offers Auto again when the licence is validated as Enterprise between two status reads', async () => {
      const t = await optedIn();
      const restarted = await setup({
        storage: t.storage,
        enterprise: false,
        licenceValidated: false,
      });
      expect(await restarted.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'approve',
      });

      restarted.license.isValidationComplete.mockReturnValue(true);
      restarted.license.hasFeature.mockReturnValue(true);

      expect(await restarted.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'auto',
        autoDrop: null,
      });
      expect(restarted.webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('offers Auto again once a failed licence check is followed by one that succeeds', async () => {
      const t = await optedIn();
      const fallback = await setup({ storage: t.storage, enterprise: false, licenceFailed: true });
      expect(await fallback.service.getStatus('seed')).toMatchObject({ effectiveMode: 'approve' });

      fallback.license.lastValidationFailed.mockReturnValue(false);
      fallback.license.hasFeature.mockReturnValue(true);

      expect(await fallback.service.getStatus('seed')).toMatchObject({
        mode: 'auto',
        effectiveMode: 'auto',
      });
    });

    it('drops Auto before a loosening save, so a save that fails leaves Auto off', async () => {
      const { service, storage, webhooks } = await optedIn();
      jest.spyOn(storage, 'savePlacementSettings').mockRejectedValue(new Error('disk full'));

      await expect(
        service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6 }, 0),
      ).rejects.toThrow('disk full');

      expect(await storage.getPlacementPolicy('seed')).toMatchObject({
        mode: 'approve',
        autoDrop: { reason: 'policy_loosened' },
      });
      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'policy_loosened' }),
      );
    });

    it('refuses a loosening save read in Approve when Auto was turned on before it landed', async () => {
      const t = await setup();
      await t.service.setMode('seed', 'approve', admin);
      const save = t.storage.savePlacementSettings.bind(t.storage);
      jest.spyOn(t.storage, 'savePlacementSettings').mockImplementationOnce(async (...args) => {
        await t.service.setMode('seed', 'auto', admin, 'seed');
        return save(...args);
      });

      await expect(
        t.service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6 }, 0),
      ).rejects.toBeInstanceOf(PlacementPolicyConflictError);

      expect(await t.storage.getPlacementPolicy('seed')).toMatchObject({
        mode: 'auto',
        settings: { maxMigrationsPerHour: DEFAULT_PLACEMENT_SETTINGS.maxMigrationsPerHour },
      });
    });

    it('refuses a loosening save when Auto was turned on again after it was read', async () => {
      const { service, storage } = await optedIn();
      const drop = storage.dropPlacementAuto.bind(storage);
      jest.spyOn(storage, 'dropPlacementAuto').mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        await service.setMode('seed', 'auto', admin, 'seed');
        return drop(...args);
      });

      await expect(
        service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6 }, 0),
      ).rejects.toBeInstanceOf(PlacementPolicyConflictError);

      expect(await storage.getPlacementPolicy('seed')).toMatchObject({
        mode: 'auto',
        settings: { maxMigrationsPerHour: DEFAULT_PLACEMENT_SETTINGS.maxMigrationsPerHour },
      });
    });

    it('refuses an Auto opt-in read before a loosening save dropped Auto and landed', async () => {
      const { service, storage } = await optedIn();
      const write = storage.savePlacementMode.bind(storage);
      jest.spyOn(storage, 'savePlacementMode').mockImplementationOnce(async (each) => {
        await service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6 }, 0);
        return write(each);
      });

      await expect(service.setMode('seed', 'auto', admin, 'seed')).rejects.toBeInstanceOf(
        PlacementPolicyConflictError,
      );

      const stored = await storage.getPlacementPolicy('seed');
      expect(stored).toMatchObject({
        mode: 'approve',
        version: 1,
        settings: { maxMigrationsPerHour: 6 },
        autoDrop: { reason: 'policy_loosened' },
      });
      expect(stored?.autoOptIn).toBeUndefined();
    });

    it('keeps Auto when a loosening save is at a version that is no longer stored', async () => {
      const { service, storage } = await optedIn();

      await expect(
        service.setSettings('seed', { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6 }, 7),
      ).rejects.toBeInstanceOf(PlacementPolicyConflictError);

      expect((await storage.getPlacementPolicy('seed'))?.mode).toBe('auto');
    });

    it('keeps Auto when a tightening save lands while a loosening save reads the shard nodes', async () => {
      const { service, storage, registry, webhooks, activity } = await optedIn();
      const client = registry.get();
      registry.get.mockReturnValue({
        ...client,
        getClusterNodes: async () => {
          await storage.savePlacementSettings(
            {
              connectionId: 'seed',
              settings: { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 2 },
              updatedAt: Date.now(),
              modeIfNew: 'auto',
            },
            0,
          );
          return [];
        },
      } as never);

      await expect(
        service.setSettings(
          'seed',
          { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 6, excludedShardIds: ['c'] },
          0,
        ),
      ).rejects.toBeInstanceOf(PlacementPolicyConflictError);

      const stored = await storage.getPlacementPolicy('seed');
      expect(stored).toMatchObject({ mode: 'auto', settings: { maxMigrationsPerHour: 2 } });
      expect(stored?.autoOptIn).toBeTruthy();
      expect(stored?.autoDrop).toBeUndefined();
      expect(webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
      expect(activity.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'placement.mode.dropped' }),
      );
    });

    it('keeps the shared opt-in on a monitor pointed at another endpoint that is not a cluster', async () => {
      const t = await optedIn();
      const moved = await setup({
        storage: t.storage,
        clusterEnabled: false,
        configs: { seed: { id: 'seed', host: '10.0.0.9', port: 6379 } },
      });

      await tickOf(moved.runner)();
      await moved.service.getStatus('seed');

      const stored = await t.storage.getPlacementPolicy('seed');
      expect(stored).toMatchObject({ mode: 'auto' });
      expect(stored?.autoOptIn).toMatchObject({ host: '10.0.0.1', port: 7001 });
      expect(moved.webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('drops on the tick without a status read, after two bad Auto moves', async () => {
      const { storage, runner, webhooks } = await optedIn();
      const optIn = (await storage.getPlacementPolicy('seed'))!.autoOptIn!;
      await badMove(storage, 'm1', optIn.at + 1);
      await badMove(storage, 'm2', optIn.at + 2);

      await tickOf(runner)();

      expect((await storage.getPlacementPolicy('seed'))?.autoDrop?.reason).toBe('circuit_breaker');
      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'circuit_breaker' }),
      );
    });

    it('lists the placement policies once per tick and checks each Auto cluster', async () => {
      const { storage, runner } = await optedIn();
      const list = jest.spyOn(storage, 'listPlacementPolicies');

      await tickOf(runner)();

      expect(list).toHaveBeenCalledTimes(1);
    });

    it('two services drop once', async () => {
      const first = await optedIn();
      const one = await setup({ storage: first.storage, clusterEnabled: false });
      const two = await setup({ storage: first.storage, clusterEnabled: false });

      await Promise.all([one.service.getStatus('seed'), two.service.getStatus('seed')]);

      const sent =
        one.webhooks.dispatchPlacementModeChanged.mock.calls.length +
        two.webhooks.dispatchPlacementModeChanged.mock.calls.length;
      const recorded = [...one.activity.record.mock.calls, ...two.activity.record.mock.calls]
        .map((call) => ((call as unknown[])[0] as { action: string }).action)
        .filter((action) => action === 'placement.mode.dropped');
      expect(sent).toBe(1);
      expect(recorded).toHaveLength(1);
      expect((await first.storage.getPlacementPolicy('seed'))?.mode).toBe('approve');
    });

    const pauseRequest = { actor: admin, ip: '10.9.9.9', source: 'ui' as const };

    it('Pause in Auto keeps the opt-in and blocks new actions', async () => {
      const { service, storage } = await optedIn();
      const optIn = (await storage.getPlacementPolicy('seed'))?.autoOptIn;

      const status = await service.pause('seed', pauseRequest);

      expect(status).toMatchObject({ mode: 'auto', autoOptIn: optIn, pausedAt: expect.any(Number) });
      const gate = await service.gateFor(
        'seed',
        { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 },
        'auto',
      );
      expect(gate.blockers).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'paused' })]),
      );
    });

    it('sends one paused webhook when two admins pause Auto at once', async () => {
      const first = await optedIn();
      const second = await setup({ storage: first.storage, configs: first.configs });

      await Promise.all([
        first.service.pause('seed', pauseRequest),
        second.service.pause('seed', pauseRequest),
      ]);

      const paused = [
        ...first.webhooks.dispatchPlacementModeChanged.mock.calls,
        ...second.webhooks.dispatchPlacementModeChanged.mock.calls,
      ].filter((call) => ((call as unknown[])[0] as { reason: string }).reason === 'paused');
      expect(paused).toHaveLength(1);
    });

    it('Resume in Auto needs no name', async () => {
      const { service, storage } = await optedIn();
      const optIn = (await storage.getPlacementPolicy('seed'))?.autoOptIn;
      await service.pause('seed', pauseRequest);

      expect(await service.resume('seed', pauseRequest)).toMatchObject({
        mode: 'auto',
        autoOptIn: optIn,
        pausedAt: null,
      });
    });

    it('Pause in Auto by an admin sends placement.mode.changed with reason paused', async () => {
      const { service, webhooks } = await optedIn();

      await service.pause('seed', pauseRequest);
      await service.pause('seed', pauseRequest);
      await service.resume('seed', pauseRequest);

      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledTimes(1);
      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          from: 'auto',
          to: 'auto',
          reason: 'paused',
          actor: { via: 'session', userId: 'u1', email: 'u1@example.com' },
          detail: null,
        }),
      );
    });

    it('sends a null email for a Pause in Auto made without sign-in', async () => {
      const { service, webhooks } = await optedIn();

      await service.pause('seed', { ...pauseRequest, actor: ANONYMOUS_PLACEMENT_ACTOR });

      expect(webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'paused',
          actor: { via: 'anonymous', userId: 'anonymous', email: null },
        }),
      );
    });

    it('sends no mode webhook for a pause outside Auto', async () => {
      const { service, webhooks } = await setup();
      await service.setMode('seed', 'approve', admin);
      webhooks.dispatchPlacementModeChanged.mockClear();

      await service.pause('seed', pauseRequest);

      expect(webhooks.dispatchPlacementModeChanged).not.toHaveBeenCalled();
    });

    it('shows the last drop until an admin picks a mode again', async () => {
      const t = await optedIn();
      const off = await setup({ storage: t.storage, clusterEnabled: false });
      expect((await off.service.getStatus('seed')).autoDrop).not.toBeNull();
      expect((await t.service.getStatus('seed')).autoDrop).not.toBeNull();

      expect((await t.service.setMode('seed', 'recommend', admin)).autoDrop).toBeNull();
    });
  });

  it('refuses Recommend where the support verdict blocks it, naming the reason', async () => {
    const { service } = await setup({ clusterEnabled: false, primaries: null });
    await expect(service.setMode('seed', 'recommend')).rejects.toMatchObject({ blockedBy: 'not_cluster' });
  });

  it('shows Observe as the effective mode when Recommend is no longer supported', async () => {
    const { service, storage, prometheus } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    prometheus.collectsClusterSlotStats.mockReturnValue(false);
    const status = await service.getStatus('seed');
    expect(status).toMatchObject({ mode: 'recommend', effectiveMode: 'observe', selectableModes: ['observe'] });
    expect(status.support.modes.recommend.blockedBy).toBe('slot_stats_off');
  });

  it('keeps a clean Recommend on memory storage and without sign-in', async () => {
    const { service } = await setup({ env: { STORAGE_TYPE: 'memory' }, signIn: false });
    const status = await service.getStatus('seed');
    expect(status.support.modes.recommend).toEqual({ available: true, blockedBy: null });
    expect(status.support.modes.approve.blockedBy).toBe('memory_storage');
    expect(status.support.modes.auto.blockedBy).toBe('memory_storage');
  });

  it('marks the slot migration flag, a managed host and a per-node registration', async () => {
    const { service, clusterMetrics } = await setup({
      env: { BETTERDB_SLOT_MIGRATION: 'false' },
      configs: { seed: { id: 'seed', host: 'cfg.abc.use1.cache.amazonaws.com', port: 6379 } },
    });
    clusterMetrics.usesClusterWideSlotStats.mockResolvedValue(false);
    const reasons = (await service.getStatus('seed')).support.issues.map((issue) => issue.reason);
    expect(reasons).toEqual(['provider_managed', 'per_node_connections', 'flag_off']);
  });

  it('reads no nodes for an agent connection', async () => {
    const { service, anomaly } = await setup({
      configs: { seed: { id: 'seed', host: 'agent', port: 0, connectionType: 'agent' } as never },
    });
    const status = await service.getStatus('seed');
    expect(anomaly.readPlacementPrimaries).not.toHaveBeenCalled();
    expect(status.support.modes.recommend.blockedBy).toBe('not_dialed');
  });

  describe('running a plan', () => {
    const moves = [{ targetShardId: 'b', ranges: [[0, 10]] as [number, number][] }];
    const actor = { userId: 'u1', email: 'u1@example.com', via: 'session' as const, tokenId: null };
    const noperm = 'NOPERM User monitor has no permissions to run the cluster|migrateslots command';

    it('runs no plan in Observe', async () => {
      const { service, anomaly, runner } = await setup();
      await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'observe_mode',
      });
      expect(runner.run).not.toHaveBeenCalled();
    });

    it('passes the run on in Recommend', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({ status: 'blocked', blockedBy: 'flag_off' });
      await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'flag_off',
      });
      expect(runner.run).toHaveBeenCalledWith(
        'seed',
        'a',
        moves,
        actor,
        expect.objectContaining({ mode: 'recommend' }),
      );
    });

    it('passes the PING times the gate read on the source and target shards to the run', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      const facts = healthyNodes();
      facts.nodes.push({
        id: 'b2',
        address: 'b2:7000',
        role: 'replica',
        state: 'healthy',
        shardId: 'b',
        collected: true,
        configEpoch: 1,
      });
      facts.pingP50Ms = { a: 1.5, b: 2, b2: 3, c: 9 };
      facts.persistence.b2 = { forkRunning: false };
      anomaly.readPlacementNodeFacts.mockResolvedValue(facts);
      runner.run.mockResolvedValue({ status: 'started', run: {} });

      await service.runRebalance('seed', 'a', moves, actor);

      expect(runner.run).toHaveBeenCalledWith(
        'seed',
        'a',
        moves,
        actor,
        expect.objectContaining({
          pingBaseline: [
            { nodeId: 'a', shardId: 'a', p50Ms: 1.5 },
            { nodeId: 'b', shardId: 'b', p50Ms: 2 },
            { nodeId: 'b2', shardId: 'b', p50Ms: 3 },
          ],
        }),
      );
    });

    it('runs no plan once another instance stored Observe, though the cache still says Recommend', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      expect((await service.getStatus('seed')).mode).toBe('recommend');
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'observe', updatedAt: 2 });
      await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'observe_mode',
      });
      expect(runner.run).not.toHaveBeenCalled();
    });

    describe('the gate', () => {
      const failover = { metricType: 'failover_churn', nodeId: 'b', openedAt: Date.now() };

      it('blocks the run while an event is open on a target node, and runs it once it closes', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        anomaly.placementOpenEvents.mockResolvedValue([failover]);
        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [expect.objectContaining({ kind: 'failover', scope: 'target', nodeId: 'b' })],
        });
        expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledWith('seed', ['a', 'b']);
        expect(runner.run).not.toHaveBeenCalled();

        anomaly.placementOpenEvents.mockResolvedValue([]);
        runner.run.mockResolvedValue({ status: 'started', run: {} });
        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toMatchObject({
          status: 'started',
        });
        expect(runner.run).toHaveBeenCalledWith(
          'seed',
          'a',
          moves,
          actor,
          expect.objectContaining({ mode: 'recommend' }),
        );
      });

      it('blocks the first step of a run when one of its slots cannot move to its target', async () => {
        const { service, storage, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.cooldownOf.mockResolvedValue({
          cooldown: new Set<number>(),
          noReturn: new Map([[4, new Set(['b'])]]),
        });

        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [expect.objectContaining({ kind: 'no_return', scope: 'target' })],
        });
        expect(runner.run).not.toHaveBeenCalled();
      });

      it('gates each later step of an action as one move over the slots of that step', async () => {
        const { storage, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        const [gate] = runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
        const action = { connectionId: 'seed', modeAtCreation: 'approve' } as PlacementAction;
        const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;
        const cooled = (slots: number[], noReturn: Array<[number, string]> = []) =>
          runner.cooldownOf.mockResolvedValue({
            cooldown: new Set(slots),
            noReturn: new Map(noReturn.map(([slot, target]) => [slot, new Set([target])])),
          });

        cooled([1]);
        await expect(gate(action, step)).resolves.toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'cooldown', scope: 'source' })],
        });
        cooled([], [[2, 'b']]);
        await expect(gate(action, step)).resolves.toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'no_return', scope: 'target' })],
        });
        cooled([5], [[2, 'c']]);
        await expect(gate(action, step)).resolves.toMatchObject({ allowed: true });
        expect(runner.cooldownOf).toHaveBeenCalledWith(
          'seed',
          expect.any(Object),
          expect.any(Number),
        );
      });

      it.each(['approve', 'auto'] as const)(
        'blocks a later step of an %s action while running slot moves is off',
        async (modeAtCreation) => {
          const { storage, runner } = await setup({ env: { BETTERDB_SLOT_MIGRATION: 'false' } });
          await storage.savePlacementMode({
            connectionId: 'seed',
            mode: 'recommend',
            updatedAt: 1,
          });
          const [gate] = runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
          const action = {
            id: 'action-1',
            connectionId: 'seed',
            modeAtCreation,
          } as PlacementAction;
          const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;

          await expect(gate(action, step)).resolves.toMatchObject({
            allowed: false,
            blockers: [
              expect.objectContaining({
                kind: 'unsupported',
                detail: 'Running slot moves is off on this install (BETTERDB_SLOT_MIGRATION).',
              }),
            ],
          });
        },
      );

      it.each(['approve', 'auto'] as const)(
        'stops a later step of an %s action once the cluster is set to Observe',
        async (modeAtCreation) => {
          const { storage, runner } = await setup();
          await storage.savePlacementMode({ connectionId: 'seed', mode: 'observe', updatedAt: 1 });
          const [gate, policyOf] = runner.setGate.mock.calls[0] as unknown as [
            PlacementStepGate,
            PlacementPolicyOf,
          ];
          const action = {
            id: 'action-1',
            connectionId: 'seed',
            modeAtCreation,
          } as PlacementAction;
          const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;
          const stopped = {
            allowed: false,
            blockers: [
              expect.objectContaining({
                kind: 'mode',
                detail: 'Slot moves are off while the cluster is in Observe mode.',
              }),
            ],
          };

          await expect(gate(action, step)).resolves.toMatchObject(stopped);
          await expect(gate(action, step, await policyOf('seed'))).resolves.toMatchObject(stopped);
        },
      );

      it.each(['approve', 'recommend'] as const)(
        'holds a later step of an Auto action once the cluster is set to %s',
        async (mode) => {
          const { storage, runner } = await setup();
          await storage.savePlacementMode({ connectionId: 'seed', mode, updatedAt: 1 });
          const [gate, policyOf] = runner.setGate.mock.calls[0] as unknown as [
            PlacementStepGate,
            PlacementPolicyOf,
          ];
          const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;
          const auto = { id: 'action-1', connectionId: 'seed', modeAtCreation: 'auto' } as PlacementAction;
          const held = {
            allowed: false,
            blockers: [
              expect.objectContaining({
                kind: 'mode',
                detail: 'Auto is no longer on, so the steps of this Auto move that have not started are held.',
              }),
            ],
          };

          await expect(gate(auto, step)).resolves.toMatchObject(held);
          await expect(gate(auto, step, await policyOf('seed'))).resolves.toMatchObject(held);
          await expect(
            gate({ ...auto, kind: 'rollback' } as PlacementAction, step),
          ).resolves.not.toMatchObject(held);
        },
      );

      it('blocks a later step whose own bytes do not fit in the bytes left this hour', async () => {
        const { storage, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        const [gate] = runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
        const action = { connectionId: 'seed', modeAtCreation: 'approve' } as PlacementAction;
        const step = {
          sourceNodeId: 'a',
          targetNodeId: 'b',
          ranges: [[0, 2]],
          bytesEstimated: 100,
        } as PlacementStep;
        const max = DEFAULT_PLACEMENT_SETTINGS.maxBytesPerHour;

        runner.budgetOf.mockResolvedValue({ jobsUsed: 0, bytesUsed: max - 99 });
        await expect(gate(action, step)).resolves.toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'budget' })],
        });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 0, bytesUsed: max - 100 });
        await expect(gate(action, step)).resolves.toMatchObject({ allowed: true });
      });

      it('recounts a claimed step against the hourly limits the gate reads', async () => {
        const { storage, runner } = await setup();
        await storage.savePlacementSettings(
          {
            connectionId: 'seed',
            settings: {
              ...DEFAULT_PLACEMENT_SETTINGS,
              maxMigrationsPerHour: 7,
              maxBytesPerHour: 9,
            },
            updatedAt: 2,
            modeIfNew: 'recommend',
          },
          0,
        );
        const [, policyOf] = runner.setGate.mock.calls[0] as unknown as [
          PlacementStepGate,
          PlacementPolicyOf,
        ];

        await expect(policyOf('seed')).resolves.toMatchObject({
          settings: { maxMigrationsPerHour: 7, maxBytesPerHour: 9 },
        });
      });

      it('lets a later step through the traffic its own running action caused', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        const [gate] = runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
        const action = {
          id: 'action-1',
          connectionId: 'seed',
          modeAtCreation: 'approve',
        } as PlacementAction;
        const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;
        const sentAt = Date.now() - 60_000;
        anomaly.placementIncidents.mockResolvedValue({
          incidents: [
            {
              recovery: 'active',
              patterns: [],
              signals: [{ metricType: 'ops_per_sec', nodeId: 'b', openedAt: sentAt + 1 }],
            },
          ],
          historyFrom: null,
        } as never);

        await expect(gate(action, step)).resolves.toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'incident', nodeId: 'b' })],
        });
        runner.movesOf.mockReturnValue([
          { nodeId: 'a', sentAt },
          { nodeId: 'b', sentAt },
        ]);
        await expect(gate(action, step)).resolves.toMatchObject({ allowed: true });
        expect(runner.movesOf).toHaveBeenCalledWith('seed', 'action-1');
        runner.movesOf.mockClear();
        await expect(
          service.gateFor(
            'seed',
            { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 },
            'approve',
          ),
        ).resolves.toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'incident', nodeId: 'b' })],
        });
        expect(runner.movesOf).not.toHaveBeenCalled();
      });

      const listing = (sourceShardId: string, targetShardId: string) => [
        {
          eventId: 'evt',
          shardId: sourceShardId,
          nodeAddr: `${sourceShardId}:7000`,
          rebalance: {
            kind: 'plan',
            sourceShardId,
            moves: [{ targetShardId, ranges: [[0, 10]] }],
            execution: { available: true },
          },
        } as unknown as ServedHotShardDetail,
      ];

      it.each([
        ['the same connection', 'seed'],
        ['a member', 'member'],
      ])(
        'drops the listed gate of a plan once a run of it was refused, also when listed through %s',
        async (_, listedThrough) => {
          const { service, storage, anomaly } = await setup({ configs: withMember });
          await storage.savePlacementMode({
            connectionId: 'seed',
            mode: 'recommend',
            updatedAt: 1,
          });
          const listed = listing('a', 'b');
          const [before] = await service.withPlacementBlocker(listedThrough, listed);
          expect(before.rebalance).toMatchObject({ execution: { available: true } });

          anomaly.placementOpenEvents.mockResolvedValue([failover]);
          await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toMatchObject({
            status: 'blocked',
            blockedBy: 'gate',
          });

          const [after] = await service.withPlacementBlocker(listedThrough, listed);
          expect(after.rebalance).toMatchObject({
            execution: { available: false, blockedBy: 'gate' },
            gate: {
              allowed: false,
              blockers: [expect.objectContaining({ kind: 'failover', nodeId: 'b' })],
            },
          });
        },
      );

      it('keeps the listed gates of another shard and of another cluster when a run is refused', async () => {
        const { service, storage, anomaly } = await setup({
          configs: { ...withMember, other: { id: 'other', host: '10.0.0.9', port: 7009 } },
        });
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        await storage.savePlacementMode({ connectionId: 'other', mode: 'recommend', updatedAt: 1 });
        await service.withPlacementBlocker('seed', listing('c', 'd'));
        await service.withPlacementBlocker('other', listing('a', 'b'));
        anomaly.placementOpenEvents.mockResolvedValue([failover]);
        await service.runRebalance('seed', 'a', moves, actor);
        const reads = anomaly.readPlacementNodeFacts.mock.calls.length;
        await service.withPlacementBlocker('seed', listing('c', 'd'));
        await service.withPlacementBlocker('other', listing('a', 'b'));
        expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(reads);
      });

      it.each([
        ['moves to the refused target', 'c', 'b'],
        ['moves from the refused target', 'b', 'c'],
        ['moves to the refused source', 'c', 'a'],
      ])(
        'drops the listed gate of a plan that %s once a run is refused',
        async (_, sourceShardId, targetShardId) => {
          const { service, storage, anomaly } = await setup();
          await storage.savePlacementMode({
            connectionId: 'seed',
            mode: 'recommend',
            updatedAt: 1,
          });
          const listed = listing(sourceShardId, targetShardId);
          await service.withPlacementBlocker('seed', listed);
          anomaly.placementOpenEvents.mockResolvedValue([failover]);
          await service.runRebalance('seed', 'a', moves, actor);
          const reads = anomaly.readPlacementNodeFacts.mock.calls.length;

          await service.withPlacementBlocker('seed', listed);

          expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(reads + 1);
        },
      );

      it('keeps a list read that started before a refused run out of the cache', async () => {
        const { service, storage, anomaly } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        let finish: (facts: PlacementNodeFacts) => void = () => {};
        anomaly.readPlacementNodeFacts.mockReturnValueOnce(
          new Promise<PlacementNodeFacts>((resolve) => {
            finish = resolve;
          }),
        );
        const early = service.withPlacementBlocker('seed', listing('a', 'b'));
        await settled();
        anomaly.placementOpenEvents.mockResolvedValue([failover]);
        await service.runRebalance('seed', 'a', moves, actor);
        finish(healthyNodes());
        await early;

        const [after] = await service.withPlacementBlocker('seed', listing('a', 'b'));
        expect(after.rebalance).toMatchObject({
          execution: { available: false, blockedBy: 'gate' },
        });
      });

      it('gates a run started through a member on the events and the budget of its seed', async () => {
        const { service, storage, anomaly, runner } = await setup({ configs: withMember });
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        anomaly.placementOpenEvents.mockImplementation(async (...args: unknown[]) =>
          args[0] === 'seed' ? [failover] : [],
        );
        await expect(service.runRebalance('member', 'a', moves, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [expect.objectContaining({ kind: 'failover', scope: 'target', nodeId: 'b' })],
        });
        expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledWith('seed', ['a', 'b']);
        expect(runner.budgetOf).toHaveBeenCalledWith('seed', expect.any(Number));
        expect(runner.movedShardsSince).toHaveBeenCalledWith('seed', expect.any(Number));
        expect(runner.run).not.toHaveBeenCalled();
      });

      it('counts the slot jobs of the last hour against the budget', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 4, bytesUsed: 0 });
        const result = await service.runRebalance('seed', 'a', moves, actor);
        expect(result).toMatchObject({ status: 'blocked', blockedBy: 'gate' });
        expect(runner.budgetOf).toHaveBeenCalledWith('seed', expect.any(Number));
      });

      it('counts every move against the budget, even two to one target', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 3, bytesUsed: 0 });
        runner.run.mockResolvedValue({ status: 'started', run: {} });
        const one = [{ targetShardId: 'b', ranges: [[0, 10]] as [number, number][] }];
        const two = [...one, { targetShardId: 'b', ranges: [[20, 30]] as [number, number][] }];
        await expect(service.runRebalance('seed', 'a', one, actor)).resolves.toMatchObject({
          status: 'started',
        });
        await expect(service.runRebalance('seed', 'a', two, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [expect.objectContaining({ kind: 'budget', scope: 'cluster' })],
        });
      });

      it('gates the moves it was asked to run, not the plan it holds', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        anomaly.placementPlans.mockReturnValue([
          { kind: 'plan', sourceShardId: 'a', moves } as unknown as RebalancePlan,
        ]);
        anomaly.placementOpenEvents.mockResolvedValue([{ ...failover, nodeId: 'c' }]);
        const toC = [{ targetShardId: 'c', ranges: [[0, 10]] as [number, number][] }];
        await expect(service.runRebalance('seed', 'a', toC, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [expect.objectContaining({ kind: 'failover', scope: 'target', nodeId: 'c' })],
        });
        expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledWith('seed', ['a', 'c']);
        expect(runner.run).not.toHaveBeenCalled();
      });

      it('holds a run back while the stored policy does not validate', async () => {
        const { service, storage, anomaly, runner } = await setup();
        jest.spyOn(storage, 'getPlacementPolicy').mockResolvedValue({
          connectionId: 'seed',
          mode: 'recommend',
          settings: DEFAULT_PLACEMENT_SETTINGS,
          version: 5,
          updatedAt: 1,
          invalid: { problems: ['maintenanceWindows: expected array'], exclusionsReadable: true },
        });
        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [
            { kind: 'unknown', scope: 'cluster', detail: 'Could not read the placement policy.' },
          ],
        });
        expect(runner.run).not.toHaveBeenCalled();
      });

      it('answers an unknown gate and runs nothing when the safety checks cannot be read', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        runner.budgetOf.mockRejectedValue(new Error('db down'));
        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [
            { kind: 'unknown', scope: 'cluster', detail: 'Could not run the safety checks.' },
          ],
        });
        expect(runner.run).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
      });

      it.each([
        [
          'an unreadable part of the cluster',
          ({ anomaly }: Awaited<ReturnType<typeof setup>>) =>
            anomaly.placementIncidents.mockRejectedValue(new Error('timed out')),
          'Could not read the open incidents of',
        ],
        [
          'safety checks that cannot run',
          ({ runner }: Awaited<ReturnType<typeof setup>>) =>
            runner.budgetOf.mockRejectedValue(new Error('db down')),
          'Could not run the placement safety checks of',
        ],
      ])('warns of %s at most once a minute for each connection', async (_, fail, prefix) => {
        const mocks = await setup({
          configs: { ...withMember, other: { id: 'other', host: '10.0.0.9', port: 7009 } },
        });
        const { service, storage } = mocks;
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        await storage.savePlacementMode({ connectionId: 'other', mode: 'recommend', updatedAt: 1 });
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        fail(mocks);
        const warned = () =>
          warn.mock.calls.map(([message]) => String(message)).filter((m) => m.startsWith(prefix));
        jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate'] });
        try {
          await service.runRebalance('seed', 'a', moves, actor);
          await service.runRebalance('seed', 'a', moves, actor);
          await service.runRebalance('other', 'a', moves, actor);
          expect(warned()).toEqual([
            expect.stringContaining(' seed: '),
            expect.stringContaining(' other: '),
          ]);

          jest.setSystemTime(Date.now() + 59_999);
          await service.runRebalance('seed', 'a', moves, actor);
          expect(warned()).toHaveLength(2);
          jest.setSystemTime(Date.now() + 1);
          await service.runRebalance('seed', 'a', moves, actor);
          expect(warned()).toHaveLength(3);
        } finally {
          jest.useRealTimers();
          warn.mockRestore();
        }
      });

      it('warns of each unreadable part of the cluster on its own', async () => {
        const { service, storage, anomaly } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        anomaly.placementOpenEvents.mockRejectedValue(new Error('timed out'));
        anomaly.readPlacementNodeFacts.mockRejectedValue(new Error('refused'));
        try {
          await service.runRebalance('seed', 'a', moves, actor);
          expect(warn.mock.calls.map(([message]) => message)).toEqual(
            expect.arrayContaining([
              'Could not read the open events of seed: timed out',
              'Could not read the cluster nodes of seed: refused',
            ]),
          );
        } finally {
          warn.mockRestore();
        }
      });

      it('reads the placement policy once for a run', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.run.mockResolvedValue({ status: 'started', run: {} });
        const read = jest.spyOn(storage, 'getPlacementPolicy');
        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toMatchObject({
          status: 'started',
        });
        expect(read).toHaveBeenCalledTimes(1);
      });

      it('refuses a run without a gate when the placement policy cannot be read', async () => {
        const { service, storage, anomaly, runner } = await setup();
        jest.spyOn(storage, 'getPlacementPolicy').mockRejectedValue(new Error('db down'));
        await expect(service.runRebalance('seed', 'a', moves, actor)).rejects.toThrow('db down');
        expect(anomaly.readPlacementNodeFacts).not.toHaveBeenCalled();
        expect(runner.run).not.toHaveBeenCalled();
      });

      it('checks a run against the hourly limit saved on another instance', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 1, bytesUsed: 0 });
        await service.getStatus('seed');
        await storage.savePlacementSettings(
          {
            connectionId: 'seed',
            settings: { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 1 },
            updatedAt: 2,
            modeIfNew: 'recommend',
          },
          0,
        );
        await expect(service.runRebalance('seed', 'a', moves, actor)).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [expect.objectContaining({ kind: 'budget', scope: 'cluster' })],
        });
        expect(runner.run).not.toHaveBeenCalled();
      });

      it('reads the gate again once the policy is saved, not the verdict from before', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 1, bytesUsed: 0 });
        anomaly.placementPlans.mockReturnValue([
          { kind: 'plan', sourceShardId: 'a', moves } as unknown as RebalancePlan,
        ]);
        const before = await service.getStatus('seed');
        expect(before.recommendations[0].gate.allowed).toBe(true);
        const saved = await service.setSettings(
          'seed',
          { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 1 },
          0,
        );
        expect(saved.recommendations[0].gate).toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'budget' })],
        });
      });

      it('reads the status gates again once another instance saves the policy', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 1, bytesUsed: 0 });
        anomaly.placementPlans.mockReturnValue([
          { kind: 'plan', sourceShardId: 'a', moves } as unknown as RebalancePlan,
        ]);
        expect((await service.getStatus('seed')).recommendations[0].gate.allowed).toBe(true);
        await storage.savePlacementSettings(
          {
            connectionId: 'seed',
            settings: { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 1 },
            updatedAt: 2,
            modeIfNew: 'recommend',
          },
          0,
        );

        const status = await service.getStatus('seed');

        expect(status.policyVersion).toBe(1);
        expect(status.recommendations[0].gate).toMatchObject({
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'budget' })],
        });
      });

      it('judges the status gates under the policy the status reports', async () => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        runner.budgetOf.mockResolvedValue({ jobsUsed: 1, bytesUsed: 0 });
        anomaly.placementPlans.mockReturnValue([
          { kind: 'plan', sourceShardId: 'a', moves } as unknown as RebalancePlan,
        ]);
        jest.spyOn(service, 'settingsOf').mockResolvedValue({
          settings: { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 1 },
          version: 2,
          invalid: null,
        });

        const status = await service.getStatus('seed');

        expect(status.policyVersion).toBe(0);
        expect(status.recommendations[0].gate.allowed).toBe(true);
      });

      it('takes the trigger time of a stored action over the live trigger', async () => {
        const { service, anomaly } = await setup();
        const now = Date.now();
        anomaly.placementOpenEvents.mockResolvedValue([
          { metricType: 'command_p99', nodeId: 'a', openedAt: now - 1_000 },
        ]);
        const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
        const live = await service.gateFor('seed', subject, 'approve', { now });
        expect(live.blockers).toEqual([
          expect.objectContaining({ kind: 'latency', scope: 'source', nodeId: 'a' }),
        ]);
        const pinned = await service.gateFor('seed', subject, 'approve', {
          now,
          sourceTriggerFiredAt: now - 60_000,
        });
        expect(pinned.allowed).toBe(true);
      });

      it('dates a config epoch raise by the poll that saw it', async () => {
        const { service, anomaly } = await setup();
        const now = Date.now();
        const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(1));
        await service.gateFor('seed', subject, 'approve', { now: now - 30 * 60_000 });
        const observe = anomaly.setClusterNodesObserver.mock.calls[0][0] as (
          connectionId: string,
          nodes: ClusterNode[],
          at: number,
        ) => void;
        observe('seed', polledNodes(1), now - 25 * 60_000);
        observe('seed', polledNodes(2), now - 19 * 60_000);

        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(2));
        const later = await service.gateFor('seed', subject, 'approve', { now });
        expect(later.blockers).toEqual([]);
      });

      it('dates a config epoch raise read through a member by the poll of its seed', async () => {
        const { service, anomaly } = await setup({ configs: withMember });
        const now = Date.now();
        const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(1));
        await service.gateFor('member', subject, 'approve', { now: now - 30 * 60_000 });
        const observe = anomaly.setClusterNodesObserver.mock.calls[0][0] as (
          connectionId: string,
          nodes: ClusterNode[],
          at: number,
        ) => void;
        observe('seed', polledNodes(1), now - 25 * 60_000);
        observe('seed', polledNodes(2), now - 19 * 60_000);

        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(2));
        const later = await service.gateFor('member', subject, 'approve', { now });
        expect(later.blockers).toEqual([]);
      });

      it('follows no polls of a connection whose checks were never read', async () => {
        const { service, anomaly } = await setup();
        const now = Date.now();
        const observe = anomaly.setClusterNodesObserver.mock.calls[0][0] as (
          connectionId: string,
          nodes: ClusterNode[],
          at: number,
        ) => void;
        observe('seed', polledNodes(1), now - 10 * 60_000);
        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(1));
        const first = await service.gateFor(
          'seed',
          { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 },
          'approve',
          { now },
        );
        expect(first.blockers).toEqual([
          expect.objectContaining({ kind: 'unknown', scope: 'target', nodeId: 'b2' }),
        ]);
      });

      it('reads a config epoch our own slot move raised as no failover', async () => {
        const { service, anomaly, runner } = await setup();
        const now = Date.now();
        const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(1));
        await service.gateFor('seed', subject, 'approve', { now: now - 10 * 60_000 });

        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(2));
        runner.movedShardsSince.mockReturnValue(['a', 'b']);
        const ours = await service.gateFor('seed', subject, 'approve', { now });
        expect(ours.blockers).toEqual([]);
        expect(runner.movedShardsSince).toHaveBeenLastCalledWith('seed', now - 5 * 60_000);

        anomaly.readPlacementNodeFacts.mockResolvedValue(withUncollectedReplica(3));
        runner.movedShardsSince.mockReturnValue([]);
        const theirs = await service.gateFor('seed', subject, 'approve', { now: now + 60_000 });
        expect(theirs.blockers).toEqual([
          expect.objectContaining({ kind: 'failover', scope: 'target', nodeId: 'b2' }),
        ]);
      });
    });

    it('records a NOPERM reply of the server as acl', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({
        status: 'refused',
        message: noperm,
        serverReply: true,
      });
      await service.runRebalance('seed', 'a', moves, actor);
      expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe('acl');
    });

    it('records no acl for a NOPERM met before the slot move', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({
        status: 'refused',
        message: `Could not re-check the cluster: ${noperm}`,
      });
      await service.runRebalance('seed', 'a', moves, actor);
      expect(
        (await service.getStatus('seed')).support.issues.map((issue) => issue.reason),
      ).not.toContain('acl');
    });

    it.each(Array.from({ length: 12 }, (_, ticks) => ticks))(
      'keeps acl from a refusal that lands %i ticks after the primaries of a status read',
      async (ticks) => {
        const { service, storage, anomaly, runner } = await setup();
        await storage.savePlacementMode({
          connectionId: 'seed',
          mode: 'recommend',
          updatedAt: 1,
        });
        let answerPrimaries: (value: PlacementPrimaryRead[]) => void = () => {};
        anomaly.readPlacementPrimaries.mockReturnValueOnce(
          new Promise<PlacementPrimaryRead[]>((resolve) => {
            answerPrimaries = resolve;
          }),
        );
        let refuse: (value: unknown) => void = () => {};
        runner.run.mockReturnValueOnce(
          new Promise((resolve) => {
            refuse = resolve;
          }),
        );
        const run = service.runRebalance('seed', 'a', moves, actor);
        await new Promise((resolve) => setImmediate(resolve));
        const read = service.getStatus('seed');
        await new Promise((resolve) => setImmediate(resolve));
        answerPrimaries(primaries());
        for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
        refuse({ status: 'refused', message: noperm, serverReply: true });
        await Promise.all([run, read]);
        expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe('acl');
      },
    );

    it('records a module the server named when it refused the slot move', async () => {
      const { service, storage, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      const status = await service.getStatus('seed');
      expect(status.support.modes.approve.blockedBy).toBe('module_unsupported');
      expect(status.support.issues.find((issue) => issue.reason === 'module_unsupported')?.detail).toContain(
        'ldap',
      );
    });

    it('drops a refused module once a read finds every module of every primary able to migrate', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
        'module_unsupported',
      );
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
          'module_unsupported',
        );
        anomaly.readPlacementPrimaries.mockResolvedValue(
          primaries().map((primary) => ({ ...primary, modulesBlockingMigration: [] })),
        );
        jest.setSystemTime(Date.now() + 31_000);
        expect(
          (await service.getStatus('seed')).support.issues.map((issue) => issue.reason),
        ).not.toContain('module_unsupported');
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a refused module while a primary still loads one', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        anomaly.readPlacementPrimaries.mockResolvedValue(
          primaries().map((primary, index) => ({
            ...primary,
            modulesBlockingMigration: index === 0 ? ['ldap'] : [],
          })),
        );
        jest.setSystemTime(Date.now() + 31_000);
        const named = await service.getStatus('seed');
        expect(named.support.modes.approve.blockedBy).toBe('module_unsupported');
        expect(
          named.support.issues.find((issue) => issue.reason === 'module_unsupported')?.detail,
        ).toContain('ldap');

        anomaly.readPlacementPrimaries.mockResolvedValue(
          primaries().map((primary) => ({ ...primary, modulesBlockingMigration: null })),
        );
        jest.setSystemTime(Date.now() + 31_000);
        expect(
          (await service.getStatus('seed')).support.issues.find(
            (issue) => issue.reason === 'module_unsupported',
          )?.detail,
        ).toContain('was refused because the module ldap');
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops a refused module when the primaries change, even if their modules cannot be read', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        anomaly.readPlacementPrimaries.mockResolvedValue([
          ...primaries().map((primary) => ({ ...primary, modulesBlockingMigration: null })),
          {
            address: '10.0.0.4:7004',
            server: valkey9,
            migrateSlotsCommand: true,
            modulesBlockingMigration: null,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect(
          (await service.getStatus('seed')).support.issues.find(
            (issue) => issue.reason === 'module_unsupported',
          ),
        ).toEqual({
          reason: 'module_unsupported',
          detail:
            'Whether the loaded modules support atomic slot migration could not be read on 10.0.0.1:7001, 10.0.0.2:7002, 10.0.0.3:7003, 10.0.0.4:7004.',
          unread: true,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops a refusal with no topology once the checked primaries read clean, even when an empty primary could not', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      anomaly.readPlacementPrimaries.mockRejectedValueOnce(new Error('boom'));
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        anomaly.readPlacementPrimaries.mockResolvedValue([
          ...primaries().map((primary) => ({ ...primary, modulesBlockingMigration: [] })),
          {
            address: '10.0.0.4:7004',
            server: null,
            migrateSlotsCommand: null,
            ownsNoSlots: true,
            modulesUnreadable: true,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect(
          (await service.getStatus('seed')).support.issues.map((issue) => issue.reason),
        ).not.toContain('module_unsupported');
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops a refusal with no topology once the checked primaries read clean, even when an empty primary is down', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      anomaly.readPlacementPrimaries.mockRejectedValueOnce(new Error('boom'));
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        anomaly.readPlacementPrimaries.mockResolvedValue([
          ...primaries().map((primary) => ({ ...primary, modulesBlockingMigration: [] })),
          {
            address: '10.0.0.4:7004',
            server: null,
            migrateSlotsCommand: null,
            ownsNoSlots: true,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect(
          (await service.getStatus('seed')).support.issues.map((issue) => issue.reason),
        ).not.toContain('module_unsupported');
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a refused module when a primary that owns slots could not be read, beside a down empty primary', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      anomaly.readPlacementPrimaries.mockRejectedValueOnce(new Error('boom'));
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        anomaly.readPlacementPrimaries.mockResolvedValue([
          ...primaries().map((primary, index) => ({
            ...primary,
            modulesBlockingMigration: index === 0 ? null : [],
          })),
          {
            address: '10.0.0.4:7004',
            server: null,
            migrateSlotsCommand: null,
            ownsNoSlots: true,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
          'module_unsupported',
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not attach a later topology to a refusal whose primaries could not be read', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      anomaly.readPlacementPrimaries.mockRejectedValueOnce(new Error('boom'));
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      await service.runRebalance('seed', 'a', moves, actor);
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const refusedDetail = async () =>
          (await service.getStatus('seed')).support.issues.find(
            (issue) => issue.reason === 'module_unsupported',
          )?.detail;
        anomaly.readPlacementPrimaries.mockResolvedValue([
          {
            address: '10.9.9.9:1',
            server: valkey9,
            migrateSlotsCommand: true,
            modulesBlockingMigration: null,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect(await refusedDetail()).toContain('was refused because the module ldap');
        anomaly.readPlacementPrimaries.mockResolvedValue([
          {
            address: '10.8.8.8:1',
            server: valkey9,
            migrateSlotsCommand: true,
            modulesBlockingMigration: null,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect(await refusedDetail()).toContain('was refused because the module ldap');
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not wait out a topology read that never finishes', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      let releaseTopology: (value: PlacementPrimaryRead[]) => void = () => undefined;
      anomaly.readPlacementPrimaries.mockReturnValueOnce(
        new Promise<PlacementPrimaryRead[]>((resolve) => {
          releaseTopology = resolve;
        }),
      );
      runner.run.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });
      const refused = () =>
        (service as unknown as { moduleRefused: Map<string, { module: string; topology: string | null }> })
          .moduleRefused.get('seed');

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const run = service.runRebalance('seed', 'a', moves, actor);
        await settled();
        await jest.advanceTimersByTimeAsync(MODULE_REFUSAL_TOPOLOGY_MS);
        await run;

        expect(refused()).toEqual({ module: 'ldap', topology: null });
        releaseTopology(primaries());
        await settled();
        expect(refused()).toEqual({ module: 'ldap', topology: null });

        anomaly.readPlacementPrimaries.mockResolvedValue([
          {
            address: '10.9.9.9:1',
            server: valkey9,
            migrateSlotsCommand: true,
            modulesBlockingMigration: null,
          },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
          'module_unsupported',
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('records a module refusal before it reads which primaries it belongs to', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      let releaseTopology: (value: PlacementPrimaryRead[]) => void = () => undefined;
      runner.run.mockImplementationOnce(async () => {
        anomaly.readPlacementPrimaries.mockReturnValueOnce(
          new Promise<PlacementPrimaryRead[]>((resolve) => {
            releaseTopology = resolve;
          }),
        );
        return { status: 'refused', message: moduleRefusal, serverReply: true };
      });

      const run = service.runRebalance('seed', 'a', moves, actor);
      for (let i = 0; i < 50 && anomaly.readPlacementPrimaries.mock.calls.length < 1; i += 1) {
        await settled();
      }
      // The topology read is in flight and the refusal is already recorded.
      expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(1);
      expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
        'module_unsupported',
      );
      releaseTopology(primaries());
      await run;
      expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
        'module_unsupported',
      );
    });

    it('keeps a refused module when a status read started before the refusal returns clean', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      let answerPrimaries: (value: PlacementPrimaryRead[]) => void = () => {};
      anomaly.readPlacementPrimaries.mockReturnValueOnce(
        new Promise<PlacementPrimaryRead[]>((resolve) => {
          answerPrimaries = resolve;
        }),
      );
      let refuse: (value: unknown) => void = () => {};
      runner.run.mockReturnValueOnce(
        new Promise((resolve) => {
          refuse = resolve;
        }),
      );
      const run = service.runRebalance('seed', 'a', moves, actor);
      await settled();
      const read = service.getStatus('seed');
      for (let i = 0; i < 20 && anomaly.readPlacementPrimaries.mock.calls.length === 0; i += 1) {
        await settled();
      }
      expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(1);
      refuse({ status: 'refused', message: moduleRefusal, serverReply: true });
      await run;
      answerPrimaries(primaries().map((primary) => ({ ...primary, modulesBlockingMigration: [] })));
      await read;
      expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe(
        'module_unsupported',
      );
    });

    it('keeps acl until the primaries of the cluster change', async () => {
      const { service, storage, anomaly, runner } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      runner.run.mockResolvedValue({
        status: 'refused',
        message: noperm,
        serverReply: true,
      });
      await service.runRebalance('seed', 'a', moves, actor);
      expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe('acl');
      jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        expect((await service.getStatus('seed')).support.modes.approve.blockedBy).toBe('acl');
        anomaly.readPlacementPrimaries.mockResolvedValue([
          ...primaries(),
          { address: '10.0.0.4:7004', server: valkey9, migrateSlotsCommand: true },
        ]);
        jest.setSystemTime(Date.now() + 31_000);
        expect(
          (await service.getStatus('seed')).support.issues.map((issue) => issue.reason),
        ).not.toContain('acl');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('keeps a cluster the monitor has not connected to on Observe instead of failing', async () => {
    const { service, registry } = await setup();
    registry.get.mockReturnValue({
      getCapabilities: () => {
        throw new Error('Capabilities not yet detected');
      },
    });
    const status = await service.getStatus('seed');
    expect(status.effectiveMode).toBe('observe');
    expect(status.support.modes.recommend.blockedBy).toBe('not_connected');
    await expect(service.allowsRun('seed')).resolves.toBe(false);
  });

  it('reads the support again once the monitor has connected', async () => {
    const { service, registry, anomaly } = await setup();
    const connected = registry.get.getMockImplementation();
    registry.get.mockReturnValueOnce({
      getCapabilities: () => {
        throw new Error('Capabilities not yet detected');
      },
    });
    await service.getStatus('seed');
    registry.get.mockImplementation(connected!);
    expect(
      (await service.getStatus('seed')).support.issues.map((issue) => issue.reason),
    ).not.toContain('not_connected');
    expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(1);
  });

  it('reads no primaries to answer whether a plan may run', async () => {
    const { service, storage, anomaly } = await setup();
    expect(await service.allowsRun('seed')).toBe(false);
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    expect(await service.allowsRun('seed')).toBe(true);
    expect(anomaly.readPlacementPrimaries).not.toHaveBeenCalled();
  });

  it('forgets the support of a removed connection', async () => {
    const { service, anomaly, configs } = await setup({
      configs: {
        seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
        other: { id: 'other', host: '10.0.0.9' },
      },
    });
    await service.getStatus('seed');
    delete configs.seed;
    await service.getStatus('other');
    configs.seed = { id: 'seed', host: '10.0.0.1', port: 7001 };
    await service.getStatus('seed');
    expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(3);
  });

  it('warns again for a connection removed and added back within the minute', async () => {
    const { service, storage, anomaly, configs, runner } = await setup({
      configs: {
        seed: { id: 'seed', host: '10.0.0.1', port: 7001 },
        other: { id: 'other', host: '10.0.0.9' },
      },
    });
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    runner.budgetOf.mockRejectedValue(new Error('db down'));
    const moves = [{ targetShardId: 'b', ranges: [[0, 10]] as [number, number][] }];
    const actor = { userId: 'u1', email: 'u1@example.com', via: 'session' as const, tokenId: null };
    try {
      await service.runRebalance('seed', 'a', moves, actor);
      delete configs.seed;
      await service.getStatus('other');
      configs.seed = { id: 'seed', host: '10.0.0.1', port: 7001 };
      await service.runRebalance('seed', 'a', moves, actor);
      expect(
        warn.mock.calls.filter(([message]) => String(message).includes('db down')),
      ).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('caches the node reads for a short while', async () => {
    const { service, anomaly } = await setup();
    await service.getStatus('seed');
    await service.getStatus('seed');
    expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(1);
  });

  it('tells whether plans may run on a connection', async () => {
    const { service, storage } = await setup();
    expect(await service.allowsRun('seed')).toBe(false);
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    expect(await service.allowsRun('seed')).toBe(true);
  });

  it('keeps a cluster on Recommend without a stored policy on memory storage', async () => {
    const { service } = await setup({ env: { STORAGE_TYPE: 'memory' } });
    expect((await service.getStatus('seed')).mode).toBe('recommend');
    expect(await service.allowsRun('seed')).toBe(true);
  });

  it('starts a standalone connection in Observe on memory storage', async () => {
    const { service } = await setup({ env: { STORAGE_TYPE: 'memory' }, clusterEnabled: false, primaries: null });
    expect((await service.getStatus('seed')).mode).toBe('observe');
  });

  it('keeps a stored Observe on memory storage', async () => {
    const { service, storage } = await setup({ env: { STORAGE_TYPE: 'memory' } });
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'observe', updatedAt: 1 });
    expect(await service.allowsRun('seed')).toBe(false);
  });

  it('lets no plan run while the cluster runs as Observe', async () => {
    const { service, storage, prometheus } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    prometheus.collectsClusterSlotStats.mockReturnValue(false);
    expect(await service.allowsRun('seed')).toBe(false);
  });

  it('shares a support read already in flight', async () => {
    const { service, anomaly } = await setup();
    let release: (value: PlacementPrimaryRead[]) => void = () => undefined;
    anomaly.readPlacementPrimaries.mockImplementationOnce(
      () => new Promise<PlacementPrimaryRead[]>((resolve) => (release = resolve)),
    );
    const first = service.getStatus('seed');
    const second = service.getStatus('seed');
    await new Promise((resolve) => setImmediate(resolve));
    release(primaries());
    await Promise.all([first, second]);
    expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(1);
  });

  it('reads the nodes again after a failed support read', async () => {
    const { service, anomaly } = await setup();
    anomaly.readPlacementPrimaries.mockRejectedValueOnce(new Error('boom'));
    await expect(service.getStatus('seed')).rejects.toThrow('boom');
    await service.getStatus('seed');
    expect(anomaly.readPlacementPrimaries).toHaveBeenCalledTimes(2);
  });

  describe('marking plans by the placement mode', () => {
    const shard = (rebalance: ServedHotShardDetail['rebalance']) =>
      ({ eventId: 'evt', shardId: 'a', nodeAddr: 'a:7000', rebalance }) as ServedHotShardDetail;
    const plan = (execution: RebalancePlan['execution']) =>
      ({ kind: 'plan', sourceShardId: 'a', moves: [], execution }) as unknown as RebalancePlan;

    it('leaves every plan out in Observe and keeps verdicts that name no plan', async () => {
      const { service, anomaly } = await setup();
      const none: RebalanceNoPlan = { kind: 'no_plan', action: 'spread', reason: 'key_level', pinnedSlots: [] };
      const other = [{ shardId: 'a', nodeAddr: 'a:7000' }];
      const marked = await service.withPlacementBlocker('seed', [
        shard(plan({ available: true })),
        shard(plan({ available: false, blockedBy: 'flag_off' })),
        shard(none),
        shard({ ...none, reason: 'covered_by_other_plan', coveredBy: other }),
        shard({ ...none, reason: 'conflicts_with_other_plan', conflictsWith: other }),
        shard(undefined),
      ]);
      expect(marked.map((each: ServedHotShardDetail) => each.rebalance)).toEqual([
        undefined,
        undefined,
        none,
        undefined,
        undefined,
        undefined,
      ]);
      expect(marked[0]).toMatchObject({ eventId: 'evt', shardId: 'a', nodeAddr: 'a:7000' });
      expect(anomaly.readPlacementPrimaries).not.toHaveBeenCalled();
    });

    it('keeps a runnable plan runnable in Recommend and attaches the gate', async () => {
      const { service, storage } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      const [marked] = await service.withPlacementBlocker('seed', [
        shard(plan({ available: true })),
      ]);
      expect(marked.rebalance).toMatchObject({
        execution: { available: true },
        gate: { allowed: true, blockers: [], warnings: [] },
      });
    });

    it('marks a plan the gate blocks as not runnable, and reuses the gate for 10 seconds', async () => {
      const { service, storage, anomaly } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      anomaly.placementOpenEvents.mockResolvedValue([
        { metricType: 'persistence_child', nodeId: 'a', openedAt: Date.now() },
      ]);
      const shards = [shard(plan({ available: true }))];
      const [marked] = await service.withPlacementBlocker('seed', shards);
      expect(marked.rebalance).toMatchObject({
        execution: { available: false, blockedBy: 'gate' },
        gate: {
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'fork', scope: 'source' })],
        },
      });
      await service.withPlacementBlocker('seed', shards);
      expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(1);
    });

    it('answers an unknown gate when the safety checks throw, and reads the gate once for calls at the same time', async () => {
      const { service, storage, anomaly } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      const shards = [shard(plan({ available: true }))];
      const [first, second] = await Promise.all([
        service.withPlacementBlocker('seed', shards),
        service.withPlacementBlocker('seed', shards),
      ]);
      expect(first).toEqual(second);
      expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(1);

      const later = await setup();
      await later.storage.savePlacementMode({
        connectionId: 'seed',
        mode: 'recommend',
        updatedAt: 1,
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      later.runner.budgetOf.mockRejectedValue(new Error('storage is down'));
      const [marked] = await later.service.withPlacementBlocker('seed', shards);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage is down'));
      expect(marked.rebalance).toMatchObject({
        execution: { available: false, blockedBy: 'gate' },
        gate: {
          allowed: false,
          blockers: [
            { kind: 'unknown', scope: 'cluster', detail: 'Could not run the safety checks.' },
          ],
        },
      });
    });

    it.each([
      ['finishes', healthyNodes],
      [
        'fails',
        () =>
          ({
            get nodes(): never {
              throw new Error('torn read');
            },
          }) as unknown as PlacementNodeFacts,
      ],
    ])(
      'keeps the gate of the newer plan when the read of the plan before it %s later',
      async (_, late) => {
        const { service, storage, anomaly } = await setup();
        await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
        const to = (targetShardId: string) =>
          shard({
            kind: 'plan',
            sourceShardId: 'a',
            moves: [{ targetShardId, ranges: [[0, 3]] }],
            execution: { available: true },
          } as unknown as RebalancePlan);
        let finish: (facts: PlacementNodeFacts) => void = () => {};
        anomaly.readPlacementNodeFacts.mockReturnValueOnce(
          new Promise<PlacementNodeFacts>((resolve) => {
            finish = resolve;
          }),
        );
        const older = service.withPlacementBlocker('seed', [to('b')]);
        await settled();
        await service.withPlacementBlocker('seed', [to('c')]);
        finish(late());
        await older;

        await service.withPlacementBlocker('seed', [to('c')]);
        expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(2);
      },
    );

    it('reads the gate of a plan listed through a member from its seed', async () => {
      const { service, storage, anomaly } = await setup({ configs: withMember });
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      await service.withPlacementBlocker('member', [shard(plan({ available: true }))]);
      expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledWith('seed', ['a']);
    });

    it('leaves a plan that is not runnable for another reason without a gate', async () => {
      const { service, storage, anomaly } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      const shards = [shard(plan({ available: false, blockedBy: 'flag_off' }))];
      expect(await service.withPlacementBlocker('seed', shards)).toEqual(shards);
      expect(anomaly.readPlacementNodeFacts).not.toHaveBeenCalled();
    });

    it('keeps the plan, not runnable, when the client of the seed is gone', async () => {
      const { service, storage, registry } = await setup();
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
      registry.get.mockImplementation(() => {
        throw new Error("Connection 'seed' not found");
      });
      const [marked] = await service.withPlacementBlocker('seed', [shard(plan({ available: true }))]);
      expect(marked.rebalance).toMatchObject({ kind: 'plan', execution: { available: false } });
      expect((marked.rebalance as RebalancePlan).execution?.blockedBy).toBeUndefined();
    });

    it('leaves the plan out on memory storage when the client of the seed is gone', async () => {
      const { service, registry } = await setup({ env: { STORAGE_TYPE: 'memory' } });
      registry.get.mockImplementation(() => {
        throw new Error("Connection 'seed' not found");
      });
      const [marked] = await service.withPlacementBlocker('seed', [
        shard(plan({ available: true })),
      ]);
      expect(marked.rebalance).toBeUndefined();
    });

    it('keeps the plan, not runnable, when the mode cannot be read', async () => {
      const { service, storage } = await setup();
      jest.spyOn(storage, 'getPlacementPolicy').mockRejectedValue(new Error('db down'));
      const [marked] = await service.withPlacementBlocker('seed', [shard(plan({ available: true }))]);
      expect(marked.rebalance).toMatchObject({ kind: 'plan', execution: { available: false } });
    });

    it('keeps the plan, not runnable, when the seed is being removed', async () => {
      const { service } = await setup({ configs: {} });
      const [marked] = await service.withPlacementBlocker('seed', [shard(plan({ available: true }))]);
      expect(marked.rebalance).toMatchObject({ kind: 'plan', execution: { available: false } });
    });

    it('keeps an earlier blocker when the mode cannot be read', async () => {
      const { service, storage } = await setup();
      jest.spyOn(storage, 'getPlacementPolicy').mockRejectedValue(new Error('db down'));
      const blocked = plan({ available: false, blockedBy: 'flag_off' });
      const [marked] = await service.withPlacementBlocker('seed', [shard(blocked)]);
      expect(marked.rebalance).toEqual(blocked);
    });

    it('reads no support when there is no plan to mark', async () => {
      const { service, anomaly } = await setup();
      await service.withPlacementBlocker('seed', []);
      expect(anomaly.readPlacementPrimaries).not.toHaveBeenCalled();
    });
  });

  it('runs no plan when the client of the seed is gone after support was read', async () => {
    const { service, registry } = await setup({ env: { STORAGE_TYPE: 'memory' } });
    await service.getStatus('seed');
    registry.get.mockImplementation(() => {
      throw new Error("Connection 'seed' not found");
    });
    await expect(service.allowsRun('seed')).resolves.toBe(false);
  });

  it('fails for an unknown connection', async () => {
    const { service } = await setup();
    await expect(service.getStatus('nope')).rejects.toThrow('nope');
  });
});

describe('PlacementService in Approve mode', () => {
  const moves = [{ targetShardId: 'b', ranges: [[0, 10]] as [number, number][] }];
  const actor = { userId: 'u1', email: 'u1@example.com', via: 'session' as const, tokenId: null };
  const request = { actor, ip: '10.9.9.9', source: 'ui' as const };

  const proposalPlan = (targets = moves) =>
    ({
      kind: 'plan',
      action: 'spread',
      effect: 'resolves',
      sourceShardId: 'a',
      moves: targets.map((move) => ({
        ...move,
        targetAddr: `${move.targetShardId}:7000`,
        slotCount: 11,
        keyCount: 100,
        cpuUsecPerSecond: 1000,
        shareOfShard: 0.1,
      })),
      pinnedSlots: [],
      projection: [
        {
          shardId: 'a',
          nodeAddr: 'a:7000',
          role: 'source',
          before: { cpuUsecPerSecond: 900_000, share: 0.6, ratio: 3 },
          after: { cpuUsecPerSecond: 400_000, share: 0.3, ratio: 1.2 },
        },
      ],
      medianBefore: 300_000,
      medianAfter: 300_000,
      warnings: [],
      plannedAfter: [],
      support: 'valkey_atomic',
    }) as unknown as RebalancePlan;

  async function storeStaleMove(
    storage: Awaited<ReturnType<typeof setup>>['storage'],
    now: number,
  ) {
    await propose(storage, { id: 's1', createdAt: now - 2 * 60 * 60_000 });
    await storage.transitionPlacementAction('s1', ['proposed'], {
      state: 'succeeded',
      verifiedAt: now - 60 * 60_000,
      verdict: {
        verdict: 'pass',
        projectedDrop: 1,
        actualDrop: 1,
        nodeRatioBefore: 2,
        projectedNodeRatio: 1,
        measuredNodeRatio: 1,
        worse: [],
        carried: [],
        explanation: 'stale_slot_maps',
        redirects: [
          {
            nodeId: 'a',
            movedPerSecond: 500,
            beforePerSecond: 0,
            commandsPerSecond: 20000,
            shareOfRequests: 0.024,
            lastThirdPerSecond: 500,
            sustained: true,
          },
        ],
      },
    });
  }

  async function propose(
    storage: Awaited<ReturnType<typeof setup>>['storage'],
    {
      id = 'p1',
      connectionId = 'seed',
      createdAt = Date.now(),
      targets = moves,
      plan = proposalPlan(targets),
    }: {
      id?: string;
      connectionId?: string;
      createdAt?: number;
      targets?: typeof moves;
      plan?: ReturnType<typeof proposalPlan>;
    } = {},
    stepBytes: number[] = [],
  ): Promise<PlacementAction> {
    const action: PlacementAction = {
      id,
      connectionId,
      clusterNodes: ['a', ...new Set(plan.moves.map((move) => move.targetShardId))],
      kind: 'spread',
      state: 'proposed',
      modeAtCreation: 'approve',
      plan,
      settingsSnapshot: { ...DEFAULT_PLACEMENT_SETTINGS },
      policyVersion: 1,
      gateDecisions: [],
      approvedBy: null,
      proposedBy: null,
      loadBefore: null,
      loadProjected: { projectedRatio: 1.2 },
      loadMeasured: null,
      verdict: null,
      sourceShardId: 'a',
      rollbackOf: null,
      rolledBackBy: null,
      createdAt,
      approvedAt: null,
      startedAt: null,
      endedAt: null,
      verifiedAt: null,
      anomalyEventIds: [],
      message: null,
    };
    return storage.createPlacementAction(
      action,
      stepsOf(id, plan, (move) => stepBytes[plan.moves.indexOf(move)] ?? 1000),
    );
  }

  async function approving(options: Setup = {}) {
    const t = await setup(options);
    await t.service.setMode('seed', 'approve');
    return t;
  }

  it('can be selected where slot moves can run', async () => {
    const { service } = await setup();
    await expect(service.setMode('seed', 'approve')).resolves.toMatchObject({
      mode: 'approve',
      effectiveMode: 'approve',
    });
  });

  it('can be selected without sign-in', async () => {
    const { service } = await setup({ signIn: false });
    await expect(service.setMode('seed', 'approve')).resolves.toMatchObject({ mode: 'approve' });
  });

  it('cannot be selected on memory storage', async () => {
    const { service } = await setup({ env: { STORAGE_TYPE: 'memory' } });
    expect((await service.getStatus('seed')).selectableModes).not.toContain('approve');
    await expect(service.setMode('seed', 'approve')).rejects.toMatchObject({
      blockedBy: 'memory_storage',
    });
  });

  it('cannot be selected in a cloud workspace', async () => {
    const { service } = await setup({ signIn: false, cloud: true });
    await expect(service.setMode('seed', 'approve')).rejects.toMatchObject({
      blockedBy: 'no_sign_in',
    });
  });

  it('runs the cluster as Recommend once the server refuses an approved move for a module', async () => {
    const { service, storage, runner } = await approving();
    await propose(storage);
    runner.approve.mockResolvedValue({ status: 'refused', message: moduleRefusal, serverReply: true });

    await service.approveAction('seed', 'p1', moves, request);

    const status = await service.getStatus('seed');
    expect(status.support.modes.approve.blockedBy).toBe('module_unsupported');
    expect(status.effectiveMode).toBe('recommend');
  });

  it('starts a proposal approved with the moves it showed and records who approved it', async () => {
    const { service, storage, runner, activity } = await approving();
    await propose(storage);
    runner.approve.mockResolvedValue({ status: 'started', run: { id: 'p1' } });

    await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toEqual({
      status: 'started',
      run: { id: 'p1' },
    });

    expect(runner.approve).toHaveBeenCalledWith(
      'p1',
      moves,
      actor,
      'ui',
      expect.objectContaining({
        mode: 'approve',
        pingBaseline: [
          { nodeId: 'a', shardId: 'a', p50Ms: 1 },
          { nodeId: 'b', shardId: 'b', p50Ms: 1 },
        ],
      }),
      expect.objectContaining({ action: expect.objectContaining({ id: 'p1' }) }),
    );
    expect(runner.checkProposal).toHaveBeenCalledTimes(1);
    expect(activity.record).toHaveBeenCalledWith({
      actor,
      action: 'placement.action.approve',
      statusCode: 200,
      ip: '10.9.9.9',
      connectionId: 'seed',
      targetType: 'placement_action',
      targetId: 'p1',
      details: { before: 3, projected: 1.2 },
    });
  });

  it('tells the caller it wrote the activity row', async () => {
    const { service, storage, runner } = await approving();
    await propose(storage);
    runner.approve.mockResolvedValue({ status: 'changed', reason: 'plan_changed' });
    const recorded = jest.fn();
    await service.approveAction('seed', 'p1', moves, { ...request, recorded });
    await service.approveAction('seed', 'gone', moves, { ...request, recorded });
    expect(recorded).toHaveBeenCalledTimes(1);
  });

  it('records an approval without sign-in as anonymous with the address it came from', async () => {
    const { service, storage, runner, activity } = await approving({ signIn: false });
    await propose(storage);
    runner.approve.mockResolvedValue({ status: 'started', run: { id: 'p1' } });

    await service.approveAction('seed', 'p1', moves, {
      actor: ANONYMOUS_PLACEMENT_ACTOR,
      ip: '10.9.9.9',
      source: 'ui',
    });

    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: ANONYMOUS_PLACEMENT_ACTOR,
        ip: '10.9.9.9',
        statusCode: 200,
      }),
    );
  });

  it('refuses moves that differ from the proposal', async () => {
    const { service, storage, runner, activity } = await approving();
    await propose(storage);

    await expect(
      service.approveAction('seed', 'p1', [{ targetShardId: 'c', ranges: [[0, 10]] }], request),
    ).resolves.toEqual({ status: 'changed', reason: 'plan_changed' });

    expect(runner.approve).not.toHaveBeenCalled();
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'placement.action.approve', statusCode: 409 }),
    );
  });

  it.each([
    ['while slot moves are paused', moves, true],
    ['with moves that changed since', [{ targetShardId: 'c', ranges: [[0, 10]] }], false],
  ] as Array<[string, typeof moves, boolean]>)(
    'expires a proposal past its 30 minutes when approved %s',
    async (_when, confirmed, paused) => {
      const { service, storage, runner, activity } = await approving();
      await propose(storage, { createdAt: Date.now() - 31 * 60_000 });
      if (paused) await service.pause('seed', request);

      await expect(service.approveAction('seed', 'p1', confirmed, request)).resolves.toEqual({
        status: 'not_proposed',
        state: 'expired',
      });

      expect(runner.approve).not.toHaveBeenCalled();
      const read = await storage.getPlacementAction('p1');
      expect(read?.action).toMatchObject({
        state: 'expired',
        message: 'Not approved within 30 minutes.',
      });
      expect(read?.steps.every((step) => step.state === 'cancelled')).toBe(true);
      expect(activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'placement.action.approve', statusCode: 409 }),
      );
    },
  );

  it('does not approve a proposal of another cluster', async () => {
    const { service, storage, runner, activity } = await approving({ configs: withMember });
    await propose(storage, { connectionId: 'other' });

    await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toEqual({
      status: 'not_found',
    });
    expect(runner.approve).not.toHaveBeenCalled();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it('does not approve outside Approve mode', async () => {
    const { service, storage, runner } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    await propose(storage);

    await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toMatchObject({
      status: 'blocked',
      blockedBy: 'gate',
      blockers: [
        { kind: 'mode', scope: 'cluster', detail: 'Approving needs the cluster in Approve mode.' },
      ],
    });
    expect(runner.approve).not.toHaveBeenCalled();
  });

  it.each([
    [
      'slot moves are off on this install',
      { env: { BETTERDB_SLOT_MIGRATION: 'false' } },
      'Running slot moves is off on this install (BETTERDB_SLOT_MIGRATION).',
    ],
    [
      'the server versions cannot be read',
      { primaries: null },
      'The server versions of the primaries could not be read.',
    ],
  ] as Array<[string, Setup, string]>)(
    'names why Approve is unavailable when it is stored but %s',
    async (_why, options, reason) => {
      const { service, storage, runner } = await setup(options);
      await storage.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: 1 });
      await propose(storage);

      await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          {
            kind: 'mode',
            scope: 'cluster',
            detail: `The cluster is set to Approve, but Approve is unavailable: ${reason}`,
          },
        ],
      });
      expect(runner.approve).not.toHaveBeenCalled();
    },
  );

  it('does not approve while slot moves are paused, and does again once resumed', async () => {
    const { service, storage, runner } = await approving();
    await propose(storage);
    await service.pause('seed', request);

    await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toMatchObject({
      status: 'blocked',
      blockedBy: 'gate',
      blockers: [
        expect.objectContaining({ kind: 'paused', detail: 'An admin paused slot moves.' }),
      ],
    });
    expect(runner.approve).not.toHaveBeenCalled();

    await service.resume('seed', request);
    runner.approve.mockResolvedValue({ status: 'started', run: { id: 'p1' } });
    await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toMatchObject({
      status: 'started',
    });
  });

  it('rejects a proposal and records who rejected it', async () => {
    const { service, storage, runner, activity } = await approving();
    const proposal = await propose(storage);
    runner.reject.mockResolvedValue({
      status: 'rejected',
      action: { ...proposal, state: 'rejected' },
    });

    await expect(service.rejectAction('seed', 'p1', request)).resolves.toMatchObject({
      status: 'rejected',
    });

    expect(runner.reject).toHaveBeenCalledWith('p1');
    expect(activity.record).toHaveBeenCalledWith({
      actor,
      action: 'placement.action.reject',
      statusCode: 200,
      ip: '10.9.9.9',
      connectionId: 'seed',
      targetType: 'placement_action',
      targetId: 'p1',
      details: { before: 3, projected: 1.2 },
    });
  });

  it('cancels a running action of the cluster only', async () => {
    const { service, storage, runner } = await approving({ configs: withMember });
    await propose(storage, { id: 'p1' });
    await propose(storage, { id: 'p2', connectionId: 'other' });
    runner.cancelAction.mockResolvedValue({ status: 'not_running' });

    await expect(service.cancelAction('seed', 'p1', request)).resolves.toEqual({
      status: 'not_running',
    });
    expect(runner.cancelAction).toHaveBeenCalledWith('p1', actor);
    await expect(service.cancelAction('seed', 'p2', request)).resolves.toEqual({
      status: 'not_found',
    });
    expect(runner.cancelAction).toHaveBeenCalledTimes(1);
  });

  it('records who cancelled an action', async () => {
    const { service, storage, runner, activity } = await approving();
    await propose(storage);
    runner.cancelAction.mockResolvedValue({ status: 'not_running' });

    await service.cancelAction('seed', 'p1', request);

    expect(activity.record).toHaveBeenCalledWith({
      actor,
      action: 'placement.action.cancel',
      statusCode: 409,
      ip: '10.9.9.9',
      connectionId: 'seed',
      targetType: 'placement_action',
      targetId: 'p1',
      details: { before: 3, projected: 1.2 },
    });
  });

  it('rolls back an action of the cluster only and records who asked', async () => {
    const { service, storage, runner, activity } = await approving({ configs: withMember });
    await propose(storage, { id: 'p1' });
    await propose(storage, { id: 'p2', connectionId: 'other' });
    runner.rollbackAction.mockResolvedValue({ status: 'cannot_roll_back', reason: 'too_old' });

    await expect(service.rollbackAction('seed', 'p1', request)).resolves.toEqual({
      status: 'cannot_roll_back',
      reason: 'too_old',
    });
    expect(runner.rollbackAction).toHaveBeenCalledWith('p1', actor, 'ui');
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor,
        action: 'placement.action.rollback',
        statusCode: 409,
        targetType: 'placement_action',
        targetId: 'p1',
      }),
    );
    await expect(service.rollbackAction('seed', 'p2', request)).resolves.toEqual({
      status: 'not_found',
    });
    expect(runner.rollbackAction).toHaveBeenCalledTimes(1);
  });

  it('previews the rollback of an action of the cluster only', async () => {
    const { service, storage, runner } = await approving({ configs: withMember });
    await propose(storage, { id: 'p1' });
    await propose(storage, { id: 'p2', connectionId: 'other' });
    runner.previewRollback.mockResolvedValue({ status: 'ready', plan: { moves: [] } });

    await expect(service.previewRollback('seed', 'p1')).resolves.toEqual({
      status: 'ready',
      plan: { moves: [] },
    });
    expect(runner.previewRollback).toHaveBeenCalledWith('p1');
    await expect(service.previewRollback('seed', 'p2')).resolves.toEqual({
      status: 'not_found',
    });
    expect(runner.previewRollback).toHaveBeenCalledTimes(1);
    expect(runner.settledRollbacks).not.toHaveBeenCalled();
  });

  it('lists and reads the actions of the cluster only', async () => {
    const { service, storage } = await approving({ configs: withMember });
    await propose(storage, { id: 'p1' });
    await propose(storage, { id: 'p2', connectionId: 'other' });

    const page = await service.listActions('member', {});
    expect(page.items.map((action) => action.id)).toEqual(['p1']);
    expect((await service.getAction('seed', 'p1'))?.steps).toHaveLength(1);
    expect(await service.getAction('seed', 'p2')).toBeNull();
  });

  it('lists and reads each action as its rollback ended', async () => {
    const { service, storage, runner } = await approving();
    await propose(storage, { id: 'p1' });
    runner.settledRollbacks.mockImplementation(async (actions: PlacementAction[]) =>
      actions.map((action) => ({ ...action, state: 'rolled_back' as const })),
    );

    const page = await service.listActions('seed', {});

    expect(page.items.map((action) => action.state)).toEqual(['rolled_back']);
    expect((await service.getAction('seed', 'p1'))?.action.state).toBe('rolled_back');
  });

  it('shows the safety checks an approval of a proposed action would meet', async () => {
    const { service, storage } = await approving();
    const later = new Date(Date.now() + 12 * 60 * 60_000);
    const start = `${String(later.getUTCHours()).padStart(2, '0')}:00`;
    await service.setSettings(
      'seed',
      {
        ...DEFAULT_PLACEMENT_SETTINGS,
        maintenanceWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], start, durationMinutes: 60 }],
      },
      (await service.getStatus('seed')).policyVersion,
    );
    await propose(storage, { id: 'p1' });
    const outside = expect.objectContaining({ kind: 'outside_window' });

    const page = await service.listActions('seed', {});
    expect(page.items[0].gate).toEqual({ allowed: true, blockers: [], warnings: [outside] });
    expect((await service.getAction('seed', 'p1'))?.action.gate?.warnings).toEqual([outside]);
  });

  it.each([
    [
      'cooldown',
      (t: Awaited<ReturnType<typeof approving>>) =>
        t.runner.cooldownOf.mockResolvedValue({
          cooldown: new Set([3]),
          noReturn: new Map<number, Set<string>>(),
        }),
    ],
    [
      'no_return',
      (t: Awaited<ReturnType<typeof approving>>) =>
        t.runner.cooldownOf.mockResolvedValue({
          cooldown: new Set<number>(),
          noReturn: new Map([[3, new Set(['b'])]]),
        }),
    ],
    [
      'budget',
      (t: Awaited<ReturnType<typeof approving>>) =>
        t.runner.budgetOf.mockResolvedValue({
          jobsUsed: 0,
          bytesUsed: DEFAULT_PLACEMENT_SETTINGS.maxBytesPerHour - 500,
        }),
    ],
  ] as const)('shows the %s blocker of a proposal an approval would meet', async (kind, change) => {
    const t = await approving();
    await propose(t.storage, { id: 'p1' });
    change(t);
    const blocked = {
      allowed: false,
      blockers: [expect.objectContaining({ kind })],
      warnings: expect.any(Array),
    };

    expect((await t.service.listActions('seed', {})).items[0].gate).toEqual(blocked);
    expect((await t.service.getAction('seed', 'p1'))?.action.gate).toEqual(blocked);
  });

  it('adds no step bytes to a target in the memory check of a proposal it shows', async () => {
    const t = await approving();
    // Two targets, 1000 bytes per step. b has 9500 of 10 000 bytes: room for b's own
    // step only if no other step's bytes are counted against it.
    await propose(t.storage, {
      id: 'p1',
      targets: [
        { targetShardId: 'b', ranges: [[0, 10]] },
        { targetShardId: 'c', ranges: [[11, 20]] },
      ],
    });
    const facts = healthyNodes();
    facts.memory.b = { usedBytes: 9_500, maxBytes: 10_000, policy: 'noeviction' };
    t.anomaly.readPlacementNodeFacts.mockResolvedValue(facts);

    const shown = (await t.service.listActions('seed', {})).items[0].gate;

    expect(shown?.allowed).toBe(true);
    expect([...(shown?.blockers ?? []), ...(shown?.warnings ?? [])]).not.toContainEqual(
      expect.objectContaining({ kind: 'target_memory' }),
    );
  });

  it('counts a step bytes against its own target in the step gate', async () => {
    const { anomaly, runner, storage } = await setup();
    await storage.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: 1 });
    const [gate] = runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
    const facts = healthyNodes();
    facts.memory.b = { usedBytes: 9_500, maxBytes: 10_000, policy: 'noeviction' };
    anomaly.readPlacementNodeFacts.mockResolvedValue(facts);
    const action = { id: 'action-1', connectionId: 'seed', modeAtCreation: 'approve' };
    const step = {
      sourceNodeId: 'a',
      targetNodeId: 'b',
      ranges: [[0, 2]],
      bytesEstimated: 1_000,
    } as PlacementStep;

    await expect(gate(action as PlacementAction, step)).resolves.toMatchObject({
      allowed: false,
      blockers: [expect.objectContaining({ kind: 'target_memory', nodeId: 'b' })],
    });
  });

  it('runs the safety checks again on approval instead of reusing the listed ones', async () => {
    const { service, storage, runner, anomaly } = await approving();
    await propose(storage, { id: 'p1' });
    expect((await service.listActions('seed', {})).items[0].gate?.allowed).toBe(true);
    anomaly.placementOpenEvents.mockResolvedValue([
      { metricType: 'persistence_child', nodeId: 'b', openedAt: Date.now() },
    ]);

    await expect(service.approveAction('seed', 'p1', moves, request)).resolves.toMatchObject({
      status: 'blocked',
      blockedBy: 'gate',
      blockers: [expect.objectContaining({ kind: 'fork', nodeId: 'b' })],
    });
    expect(runner.approve).not.toHaveBeenCalled();
  });

  it('shows no safety checks on actions past their proposal', async () => {
    const { service, storage } = await approving();
    const action = await propose(storage, { id: 'p1' });
    await storage.transitionPlacementAction(action.id, ['proposed'], { state: 'rejected' });

    expect((await service.listActions('seed', {})).items[0].gate).toBeUndefined();
    expect((await service.getAction('seed', 'p1'))?.action.gate).toBeUndefined();
  });

  it('keeps the listed safety checks of a proposal across list polls', async () => {
    const { service, storage, anomaly } = await approving();
    await propose(storage, { id: 'p1' });
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    await service.listActions('seed', {});
    const reads = anomaly.readPlacementNodeFacts.mock.calls.length;

    now.mockReturnValue(start + 15_000);
    await service.listActions('seed', {});
    now.mockReturnValue(start + 29_000);
    await service.getAction('seed', 'p1');

    expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(reads);
    now.mockRestore();
  });

  it('keeps the hot-shard safety checks of a shard while its proposal is listed', async () => {
    const { service, storage, anomaly } = await approving();
    await propose(storage, { id: 'p1' });
    const listed = [
      {
        eventId: 'evt',
        shardId: 'a',
        nodeAddr: 'a:7000',
        rebalance: {
          kind: 'plan',
          sourceShardId: 'a',
          moves: [{ targetShardId: 'c', ranges: [[20, 30]] }],
          execution: { available: true },
        },
      } as unknown as ServedHotShardDetail,
    ];
    await service.withPlacementBlocker('seed', listed);
    await service.listActions('seed', {});
    const reads = anomaly.readPlacementNodeFacts.mock.calls.length;

    await service.withPlacementBlocker('seed', listed);
    await service.listActions('seed', {});

    expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(reads);
  });

  it('reads no listed safety checks to approve, reject or cancel an action', async () => {
    const { service, storage, runner, anomaly } = await approving();
    await propose(storage, { id: 'p1' });
    runner.reject.mockResolvedValue({ status: 'not_proposed' });
    runner.cancelAction.mockResolvedValue({ status: 'not_running' });
    runner.approve.mockResolvedValue({ status: 'not_proposed' });

    await service.rejectAction('seed', 'p1', request);
    await service.cancelAction('seed', 'p1', request);
    expect(anomaly.readPlacementNodeFacts).not.toHaveBeenCalled();
    await service.approveAction('seed', 'p1', moves, request);

    expect(anomaly.readPlacementNodeFacts).toHaveBeenCalledTimes(1);
  });

  it('pauses and resumes slot moves on the policy row and records both', async () => {
    const { service, storage, activity } = await approving();

    const paused = await service.pause('seed', request);
    expect(paused.pausedAt).toEqual(expect.any(Number));
    expect((await storage.getPlacementPolicy('seed'))?.pausedAt).toBe(paused.pausedAt);
    expect(activity.record).toHaveBeenCalledWith({
      actor,
      action: 'placement.paused',
      statusCode: 200,
      ip: '10.9.9.9',
      connectionId: 'seed',
      targetType: 'connection',
      targetId: 'seed',
      details: { pausedAt: paused.pausedAt },
    });
    const gate = await service.gateFor(
      'seed',
      { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 },
      'approve',
    );
    expect(gate.blockers).toEqual([expect.objectContaining({ kind: 'paused' })]);

    const resumed = await service.resume('seed', request);
    expect(resumed.pausedAt).toBeNull();
    expect(activity.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'placement.resumed', details: { pausedAt: null } }),
    );
  });

  it('records a failed request against the seed of the cluster', async () => {
    const { service, activity } = await approving({ configs: withMember });
    const recorded = jest.fn();

    service.recordFailure(
      { ...request, recorded },
      {
        action: 'placement.action.approve',
        statusCode: 404,
        connectionId: 'member',
        targetType: 'placement_action',
        targetId: 'p9',
      },
    );

    expect(activity.record).toHaveBeenCalledWith({
      actor,
      action: 'placement.action.approve',
      statusCode: 404,
      ip: '10.9.9.9',
      connectionId: 'seed',
      targetType: 'placement_action',
      targetId: 'p9',
    });
    expect(recorded).toHaveBeenCalled();
  });

  it('records a saved pause even when the status after it cannot be read', async () => {
    const { service, activity } = await approving();
    jest
      .spyOn(service as unknown as { statusOf: () => Promise<never> }, 'statusOf')
      .mockRejectedValue(new Error('support unreadable'));

    const recorded = jest.fn();
    await expect(service.pause('seed', { ...request, recorded })).rejects.toThrow(
      'support unreadable',
    );

    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'placement.paused', statusCode: 200 }),
    );
    expect(recorded).toHaveBeenCalled();
  });

  it('proposes the plan of a shard that stayed over the trigger and sends the proposal webhook', async () => {
    const { service, storage, anomaly, runner, feed } = await approving();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);
    anomaly.placementPlans.mockClear();
    anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    const [[tick]] = runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>;

    await tick();

    const [proposal] = await storage.listOpenPlacementActions();
    expect(proposal).toMatchObject({
      connectionId: 'seed',
      state: 'proposed',
      sourceShardId: 'a',
      proposedBy: 'monitor-1',
      loadBefore: null,
    });
    expect(anomaly.bytesPerKeyOf).toHaveBeenCalledWith('seed', 'a');
    expect(anomaly.placementActionProposed).toHaveBeenCalledWith('seed', proposal);

    jest.useFakeTimers({ now: Date.now() + 31_000, doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await tick();
    } finally {
      jest.useRealTimers();
    }
    expect(anomaly.placementPlans).toHaveBeenCalledTimes(2);
    expect(anomaly.bytesPerKeyOf).toHaveBeenCalledTimes(1);
    expect(await storage.listOpenPlacementActions()).toEqual([proposal]);
    expect(anomaly.placementActionProposed).toHaveBeenCalledTimes(1);
  });

  it('proposes for a person to approve, and approves it as Approve, while Auto is set but a lapsed licence runs it as Approve', async () => {
    const first = await setup();
    await first.service.setMode('seed', 'auto', actor, 'seed');
    const { service, storage, anomaly, runner, feed } = await setup({
      storage: first.storage,
      enterprise: false,
    });
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);
    anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    const [[tick]] = runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>;

    await tick();

    const [proposal] = await storage.listOpenPlacementActions();
    expect(proposal).toMatchObject({ state: 'proposed', modeAtCreation: 'approve', approvedBy: null });
    expect(anomaly.placementActionProposed).toHaveBeenCalledWith('seed', proposal);
    runner.approve.mockResolvedValue({ status: 'started', run: { id: proposal.id } });
    await service.approveAction('seed', proposal.id, moves, request);
    expect(runner.approve).toHaveBeenCalledWith(
      proposal.id,
      moves,
      actor,
      'ui',
      expect.objectContaining({ mode: 'approve' }),
      expect.anything(),
    );
  });

  it('gates a rollback step with the rollback purpose, so the cooldown does not hold it', async () => {
    const { runner } = await approving();
    const [gate] = runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
    const step = { sourceNodeId: 'b', targetNodeId: 'a', ranges: [[0, 2]] } as PlacementStep;
    runner.cooldownOf.mockResolvedValue({ cooldown: new Set([1]), noReturn: new Map() });

    await expect(
      gate({ connectionId: 'seed', modeAtCreation: 'approve' } as PlacementAction, step),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      gate(
        { connectionId: 'seed', modeAtCreation: 'approve', kind: 'rollback' } as PlacementAction,
        step,
      ),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('holds Auto after a move whose clients did not follow it, and only warns in Approve', async () => {
    const { service, storage } = await approving();
    const now = Date.now();
    await storeStaleMove(storage, now);
    const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
    const stale = expect.objectContaining({ kind: 'stale_clients', scope: 'cluster' });

    const approve = await service.gateFor('seed', subject, 'approve', { now });
    const auto = await service.gateFor('seed', subject, 'auto', { now });
    const rollback = await service.gateFor('seed', subject, 'rollback', { now });

    expect(approve.warnings).toContainEqual(stale);
    expect(approve.blockers).not.toContainEqual(stale);
    expect(auto.blockers).toContainEqual(stale);
    expect([...rollback.blockers, ...rollback.warnings]).not.toContainEqual(stale);
  });

  it('quarantines the source of a move found ineffective in the last 24 hours', async () => {
    const { service, storage } = await approving();
    const now = Date.now();
    await propose(storage, { id: 'q1', createdAt: now - 2 * 60 * 60_000 });
    await storage.transitionPlacementAction('q1', ['proposed'], {
      state: 'ineffective',
      verifiedAt: now - 60 * 60_000,
    });
    const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
    const quarantined = expect.objectContaining({ kind: 'quarantined', scope: 'source' });

    const approve = await service.gateFor('seed', subject, 'approve', { now });
    const auto = await service.gateFor('seed', subject, 'auto', { now });
    const other = await service.gateFor(
      'seed',
      { ...subject, sourceShardId: 'b', targetShardIds: ['a'] },
      'auto',
      { now },
    );

    expect(approve.warnings).toContainEqual(quarantined);
    expect(approve.blockers).not.toContainEqual(quarantined);
    expect(auto.blockers).toContainEqual(quarantined);
    expect(other.blockers).not.toContainEqual(quarantined);
  });

  it('quarantines the source of a move created days ago whose verdict came in the last 24 hours', async () => {
    const { service, storage } = await approving();
    const now = Date.now();
    await propose(storage, { id: 'q1', createdAt: now - 50 * 60 * 60_000 });
    await storage.transitionPlacementAction('q1', ['proposed'], {
      state: 'ineffective',
      verifiedAt: now - 60 * 60_000,
    });
    const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };

    const auto = await service.gateFor('seed', subject, 'auto', { now });

    expect(auto.blockers).toContainEqual(
      expect.objectContaining({ kind: 'quarantined', scope: 'source' }),
    );
  });

  it('reads the recent placement actions again only once one of them changes', async () => {
    const { service, storage, runner } = await approving();
    const now = Date.now();
    await propose(storage, { id: 'q1', createdAt: now - 2 * 60 * 60_000 });
    const listed = jest.spyOn(storage, 'listPlacementActions');
    const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };
    const quarantined = expect.objectContaining({ kind: 'quarantined', scope: 'source' });

    await service.gateFor('seed', subject, 'auto', { now });
    await storage.transitionPlacementAction('q1', ['proposed'], {
      state: 'ineffective',
      verifiedAt: now - 60 * 60_000,
    });
    const unchanged = await service.gateFor('seed', subject, 'auto', { now: now + 1000 });
    runner.revisionOf.mockReturnValue(1);
    const changed = await service.gateFor('seed', subject, 'auto', { now: now + 2000 });

    expect(listed).toHaveBeenCalledTimes(4);
    expect(unchanged.blockers).not.toContainEqual(quarantined);
    expect(changed.blockers).toContainEqual(quarantined);
  });

  it('reads the recent placement actions again after ten seconds', async () => {
    const { service, storage } = await approving();
    const now = Date.now();
    const listed = jest.spyOn(storage, 'listPlacementActions');
    const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };

    await service.gateFor('seed', subject, 'auto', { now });
    await service.gateFor('seed', subject, 'auto', { now: now + 10_000 });

    expect(listed).toHaveBeenCalledTimes(4);
  });

  it('reads the recent placement actions again after a failed read', async () => {
    const { service, storage } = await approving();
    const now = Date.now();
    const listed = jest
      .spyOn(storage, 'listPlacementActions')
      .mockRejectedValueOnce(new Error('down'));
    const subject = { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 };

    const failed = await service.gateFor('seed', subject, 'auto', { now });
    const read = await service.gateFor('seed', subject, 'auto', { now: now + 1000 });

    expect(listed).toHaveBeenCalledTimes(3);
    const unread = expect.objectContaining({
      kind: 'unknown',
      detail: 'Could not read the recent placement actions.',
    });
    expect([...failed.blockers, ...failed.warnings]).toContainEqual(unread);
    expect([...read.blockers, ...read.warnings]).not.toContainEqual(unread);
  });

  it('proposes nothing for a plan whose slots are in their cooldown', async () => {
    const { service, storage, anomaly, runner, feed } = await approving();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);
    anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    runner.cooldownOf.mockResolvedValue({
      cooldown: new Set([3]),
      noReturn: new Map<number, Set<string>>(),
    });
    const [[tick]] = runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>;

    await tick();

    expect(await storage.listOpenPlacementActions()).toEqual([]);
    expect(anomaly.placementActionProposed).not.toHaveBeenCalled();
  });

  it('ends a proposal once its hot shard holds a definitive no-plan verdict', async () => {
    const { service, storage, anomaly, runner, feed } = await approving();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);
    anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    const [[tick]] = runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>;
    await tick();
    const [proposal] = await storage.listOpenPlacementActions();

    anomaly.placementPlans.mockReturnValue([]);
    anomaly.placementNoPlan.mockReturnValue('cluster_hot');
    await tick();

    expect(anomaly.placementNoPlan).toHaveBeenCalledWith('seed', 'a');
    expect(await storage.listOpenPlacementActions()).toEqual([]);
    expect((await storage.getPlacementAction(proposal.id))?.action).toMatchObject({
      state: 'expired',
      message: 'The hot shard has no plan any more, so this proposal ended.',
    });
  });

  it('ends a proposal once a node excluded after the save leads its source', async () => {
    const { service, storage, anomaly, runner, feed } = await approving();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);
    anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    const [[tick]] = runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>;
    await tick();
    const [proposal] = await storage.listOpenPlacementActions();
    const { policyVersion } = await service.getStatus('seed');
    await service.setSettings(
      'seed',
      { ...DEFAULT_PLACEMENT_SETTINGS, excludedShardIds: ['a-old'] },
      policyVersion,
    );
    const observe = anomaly.setClusterNodesObserver.mock.calls[0][0] as (
      connectionId: string,
      nodes: ClusterNode[],
      at: number,
    ) => void;
    observe(
      'seed',
      [
        { id: 'a', master: '-', flags: ['master'] },
        { id: 'a-old', master: 'a', flags: ['slave'] },
      ] as ClusterNode[],
      Date.now(),
    );

    await tick();

    expect(await storage.listOpenPlacementActions()).toEqual([]);
    expect((await storage.getPlacementAction(proposal.id))?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
  });

  it('keeps a proposal while the plans are gone and ends it once its source owns no slots', async () => {
    const { service, storage, anomaly, runner, feed, shardLoad } = await approving();
    const now = Date.now();
    await service.settingsOf('seed');
    feed('seed', now - 30 * 60_000, now);
    anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    const [[tick]] = runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>;
    await tick();
    const [proposal] = await storage.listOpenPlacementActions();

    anomaly.placementPlans.mockReturnValue([]);
    await tick();
    expect(await storage.listOpenPlacementActions()).toEqual([proposal]);

    shardLoad.getLatest.mockReturnValue({
      ...sample,
      timestamp: Date.now(),
      shards: sample.shards.map((shard) =>
        shard.nodeId === 'a' ? { ...shard, nodeId: 'a2', address: 'a2:7000' } : shard,
      ),
    });
    await tick();

    expect(await storage.listOpenPlacementActions()).toEqual([]);
    expect((await storage.getPlacementAction(proposal.id))?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
  });

  describe('in Auto', () => {
    const admin = { userId: 'u1', email: 'u1@example.com', via: 'session' as const, tokenId: null };

    async function automatic(options: Setup = {}) {
      const t = await setup(options);
      await t.service.setMode('seed', 'auto', admin, 'seed');
      return t;
    }

    async function warm(t: Awaited<ReturnType<typeof automatic>>) {
      const now = Date.now();
      await t.service.settingsOf('seed');
      t.feed('seed', now - 31 * 60_000, now);
      t.anomaly.placementPlans.mockReturnValue([proposalPlan()]);
    }

    const tickOf = (t: Awaited<ReturnType<typeof automatic>>) =>
      (t.runner.setProposer.mock.calls as unknown as Array<[() => Promise<void>]>)[0][0];

    const pauseOf = (t: Awaited<ReturnType<typeof automatic>>) =>
      (
        t.runner.setAutoPause.mock.calls as unknown as Array<
          [(seedId: string, jobName: string) => Promise<boolean>]
        >
      )[0][0];

    const outsideEveryWindow = async (t: Awaited<ReturnType<typeof automatic>>) => {
      const later = new Date(Date.now() + 12 * 60 * 60_000);
      const start = `${String(later.getUTCHours()).padStart(2, '0')}:00`;
      await t.service.setSettings(
        'seed',
        {
          ...DEFAULT_PLACEMENT_SETTINGS,
          maintenanceWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], start, durationMinutes: 60 }],
        },
        (await t.service.getStatus('seed')).policyVersion,
      );
    };

    it('gates each step of an Auto action with purpose auto', async () => {
      const t = await automatic();
      await outsideEveryWindow(t);
      const [gate] = t.runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
      const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;

      await expect(
        gate({ connectionId: 'seed', modeAtCreation: 'auto' } as PlacementAction, step),
      ).resolves.toMatchObject({
        allowed: false,
        blockers: [expect.objectContaining({ kind: 'outside_window' })],
      });
      await expect(
        gate({ connectionId: 'seed', modeAtCreation: 'approve' } as PlacementAction, step),
      ).resolves.toMatchObject({ allowed: true });
    });

    it('holds the Auto steps on a monitor that reaches the cluster at another address than the opt-in', async () => {
      const t = await automatic();
      const other = await setup({
        storage: t.storage,
        configs: { seed: { id: 'seed', host: 'cluster.internal', port: 7001 } },
      });
      const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;
      const auto = { id: 'action-1', connectionId: 'seed', modeAtCreation: 'auto' } as PlacementAction;
      const elsewhere = expect.objectContaining({
        kind: 'mode',
        detail: expect.stringContaining('this monitor connects to cluster.internal:7001'),
      });
      const [otherGate] = other.runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
      const [gate] = t.runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];

      await expect(otherGate(auto, step)).resolves.toMatchObject({
        allowed: false,
        blockers: expect.arrayContaining([elsewhere]),
      });
      expect((await gate(auto, step)).blockers).not.toContainEqual(elsewhere);
    });

    it('stores an approved action by the system and launches it from the proposer tick', async () => {
      const t = await automatic();
      await warm(t);

      await tickOf(t)();

      const [action] = await t.storage.listOpenPlacementActions();
      expect(action).toMatchObject({
        connectionId: 'seed',
        state: 'approved',
        modeAtCreation: 'auto',
        sourceShardId: 'a',
        approvedBy: expect.objectContaining({ source: 'system', userId: 'system:placement' }),
      });
      expect(action.loadBefore).toEqual({ pings: [], monitorId: 'monitor-1' });
      expect(t.runner.launchApproved).toHaveBeenCalledWith(action, expect.any(Array));
      expect(t.anomaly.placementActionProposed).not.toHaveBeenCalled();
    });

    it('counts the churn of an Auto plan once per pass', async () => {
      const t = await automatic();
      await warm(t);
      t.runner.cooldownOf.mockClear();

      await tickOf(t)();

      expect(t.runner.launchApproved).toHaveBeenCalled();
      expect(t.runner.cooldownOf).toHaveBeenCalledTimes(1);
    });

    it('starts nothing when the fresh topology no longer matches the plan', async () => {
      const t = await automatic();
      await warm(t);
      t.anomaly.prepareSlotMove.mockResolvedValue({ status: 'changed', reason: 'slots_moved' });

      await tickOf(t)();

      expect(t.anomaly.prepareSlotMove).toHaveBeenCalledWith(
        'seed',
        'a',
        [{ targetShardId: 'b', ranges: [[0, 10]] }],
        { part: true },
      );
      expect(await t.storage.listOpenPlacementActions()).toEqual([]);
      expect(t.runner.launchApproved).not.toHaveBeenCalled();
      const [shown] = (await t.service.getStatus('seed')).recommendations;
      expect(shown.autoHold).toMatchObject({
        reason: 'unavailable',
        detail: 'This plan cannot run from the monitor (slots_moved).',
      });
    });

    it('holds the next step of an Auto action after a move whose clients did not follow it, not one of an Approve action', async () => {
      const t = await automatic();
      await storeStaleMove(t.storage, Date.now());
      const [gate] = t.runner.setGate.mock.calls[0] as unknown as [PlacementStepGate];
      const step = { sourceNodeId: 'a', targetNodeId: 'b', ranges: [[0, 2]] } as PlacementStep;
      const next = (modeAtCreation: 'auto' | 'approve') =>
        ({ connectionId: 'seed', kind: 'spread', modeAtCreation }) as PlacementAction;
      const stale = expect.objectContaining({ kind: 'stale_clients' });

      const auto = await gate(next('auto'), step);
      const approve = await gate(next('approve'), step);

      expect(auto.allowed).toBe(false);
      expect(auto.blockers).toContainEqual(stale);
      expect(approve.allowed).toBe(true);
      expect(approve.warnings).toContainEqual(stale);
    });

    it('launches nothing from the proposer tick after a move whose clients did not follow it', async () => {
      const t = await automatic();
      await warm(t);
      await storeStaleMove(t.storage, Date.now());

      await tickOf(t)();

      expect(await t.storage.listOpenPlacementActions()).toEqual([]);
      expect(t.runner.launchApproved).not.toHaveBeenCalled();
      const [shown] = (await t.service.getStatus('seed')).recommendations;
      expect(shown.autoHold).toMatchObject({
        reason: 'gate',
        detail: expect.stringContaining('slot map'),
      });
    });

    it('starts nothing while the gate with purpose auto is closed', async () => {
      const t = await automatic();
      await outsideEveryWindow(t);
      await warm(t);

      await tickOf(t)();

      expect(await t.storage.listOpenPlacementActions()).toEqual([]);
      expect(t.runner.launchApproved).not.toHaveBeenCalled();
    });

    it('says in the status why Auto holds a plan', async () => {
      const t = await automatic();
      await outsideEveryWindow(t);
      await warm(t);

      await tickOf(t)();

      const [shown] = (await t.service.getStatus('seed')).recommendations;
      expect(shown.autoHold).toMatchObject({
        reason: 'gate',
        detail: expect.stringContaining('maintenance window'),
      });
    });

    it('shows no Auto hold on a plan while the cluster runs as Approve', async () => {
      const t = await setup();
      await t.service.setMode('seed', 'approve', admin, 'seed');
      await warm(t as Awaited<ReturnType<typeof automatic>>);

      await tickOf(t as Awaited<ReturnType<typeof automatic>>)();

      const [shown] = (await t.service.getStatus('seed')).recommendations;
      expect(shown.autoHold).toBeNull();
    });

    it('gates a shown plan with the Auto rules while the cluster runs in Auto', async () => {
      const t = await automatic();
      await outsideEveryWindow(t);
      await warm(t);

      const [shown] = (await t.service.getStatus('seed')).recommendations;

      expect(shown.gate).toMatchObject({
        allowed: false,
        blockers: [expect.objectContaining({ kind: 'outside_window' })],
      });
    });

    it('gates the part of a shown plan that fits in the Auto budget while the cluster runs in Auto', async () => {
      const t = await automatic();
      await t.service.setSettings(
        'seed',
        { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 2 },
        (await t.service.getStatus('seed')).policyVersion,
      );
      await warm(t);
      t.anomaly.placementPlans.mockReturnValue([
        proposalPlan([...moves, { targetShardId: 'c', ranges: [[11, 20]] }]),
      ]);

      const [shown] = (await t.service.getStatus('seed')).recommendations;

      expect(shown.targetShardIds).toEqual(['b']);
      expect(shown.gate.blockers.filter((blocker) => blocker.kind === 'budget')).toEqual([]);
    });

    it('warms up an empty primary of the cluster so Auto can move slots to it', async () => {
      const t = await automatic();
      const observe = t.anomaly.setClusterNodesObserver.mock.calls[0][0] as (
        connectionId: string,
        nodes: ClusterNode[],
        at: number,
      ) => void;
      observe(
        'seed',
        [
          { id: 'a', master: '-', flags: ['master'], slots: [[0, 10]], address: 'a:7000@17000' },
          { id: 'empty', master: '-', flags: ['master'], slots: [], address: 'e:7000@17000' },
          { id: 'gone', master: '-', flags: ['master', 'fail'], slots: [], address: 'g:7000@17000' },
        ] as unknown as ClusterNode[],
        Date.now(),
      );

      await warm(t);

      expect(t.service.triggerOf('seed', 'empty')).toMatchObject({
        state: 'under',
        firedAt: null,
        autoWarmUntil: null,
      });
      expect(t.service.triggerOf('seed', 'gone')).toMatchObject({ state: 'short_history' });
    });

    it('holds Auto launches while the drop the breaker asks for cannot be written, and tries it again', async () => {
      const t = await automatic();
      await warm(t);
      const optIn = (await t.storage.getPlacementPolicy('seed'))!.autoOptIn!;
      await badMove(t.storage, 'm1', optIn.at + 1, 'c');
      await badMove(t.storage, 'm2', optIn.at + 2, 'c');
      jest.spyOn(t.storage, 'dropPlacementAuto').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await tickOf(t)();

      expect(t.runner.launchApproved).not.toHaveBeenCalled();
      expect((await t.storage.getPlacementPolicy('seed'))?.mode).toBe('auto');

      await tickOf(t)();

      expect((await t.storage.getPlacementPolicy('seed'))?.autoDrop?.reason).toBe('circuit_breaker');
      expect(t.runner.launchApproved).not.toHaveBeenCalled();
    });

    it('keeps the Auto launch hold of a failed breaker drop while a status read tries the drop again', async () => {
      const t = await automatic();
      await warm(t);
      const optIn = (await t.storage.getPlacementPolicy('seed'))!.autoOptIn!;
      await badMove(t.storage, 'm1', optIn.at + 1, 'c');
      await badMove(t.storage, 'm2', optIn.at + 2, 'c');
      const realDrop = t.storage.dropPlacementAuto.bind(t.storage);
      let releaseDrop: () => void = () => undefined;
      const drop = jest
        .spyOn(t.storage, 'dropPlacementAuto')
        .mockRejectedValueOnce(new Error('SQLITE_BUSY'))
        .mockImplementationOnce(
          (write) =>
            new Promise((resolve) => {
              releaseDrop = () => resolve(realDrop(write));
            }),
        );
      const realOpen = t.storage.listOpenPlacementActions.bind(t.storage);
      let status: Promise<unknown> | null = null;
      jest.spyOn(t.storage, 'listOpenPlacementActions').mockImplementationOnce(async () => {
        status = t.service.getStatus('seed');
        for (let i = 0; i < 100 && drop.mock.calls.length < 2; i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        return realOpen();
      });
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await tickOf(t)();

      expect(drop).toHaveBeenCalledTimes(2);
      expect(t.runner.launchApproved).not.toHaveBeenCalled();
      releaseDrop();
      await status;
      expect((await t.storage.getPlacementPolicy('seed'))?.autoDrop?.reason).toBe('circuit_breaker');
    });

    it('holds Auto launches for a pass whose action history cannot be read for the breaker', async () => {
      const t = await automatic();
      await warm(t);
      jest.spyOn(t.storage, 'listPlacementActions').mockRejectedValueOnce(new Error('down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await tickOf(t)();

      expect(t.runner.launchApproved).not.toHaveBeenCalled();
      expect((await t.service.getStatus('seed')).recommendations[0].autoHold).toMatchObject({
        reason: 'gate',
      });

      await tickOf(t)();

      expect(t.runner.launchApproved).toHaveBeenCalled();
    });

    it('blocks a shown plan whose move is bigger than the Auto byte limit while the cluster runs in Auto', async () => {
      const t = await automatic();
      await warm(t);
      t.anomaly.bytesPerKeyOf.mockResolvedValue(DEFAULT_PLACEMENT_SETTINGS.maxBytesPerHour);

      const [shown] = (await t.service.getStatus('seed')).recommendations;

      expect(shown.gate.allowed).toBe(false);
      expect(shown.gate.blockers).toContainEqual(
        expect.objectContaining({ kind: 'budget', detail: expect.stringContaining('in Auto') }),
      );
    });

    it('answers a committed settings save in Auto when the budget cannot be read for the plans', async () => {
      const t = await automatic();
      await warm(t);
      const { policyVersion } = await t.service.getStatus('seed');
      t.runner.budgetOf.mockRejectedValue(new Error('down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const saved = await t.service.setSettings(
        'seed',
        { ...DEFAULT_PLACEMENT_SETTINGS, maxMigrationsPerHour: 2 },
        policyVersion,
      );

      expect(saved.policyVersion).toBe(policyVersion + 1);
      expect(saved.recommendations[0].gate.allowed).toBe(false);
    });

    it('shows a plan as unreadable when its Auto budget cannot be read, even with its gate cached', async () => {
      const t = await automatic();
      await warm(t);
      expect((await t.service.getStatus('seed')).recommendations[0].gate.allowed).toBe(true);
      t.runner.budgetOf.mockRejectedValueOnce(new Error('down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const [shown] = (await t.service.getStatus('seed')).recommendations;

      expect(shown.gate.allowed).toBe(false);
      expect(shown.gate.blockers).toContainEqual(
        expect.objectContaining({ kind: 'unknown', detail: 'Could not run the safety checks.' }),
      );
    });

    it('blocks a shown plan of which no part that helps fits in the Auto budget', async () => {
      const t = await automatic();
      await t.service.setSettings(
        'seed',
        { ...DEFAULT_PLACEMENT_SETTINGS, maxBytesPerHour: 3000 },
        (await t.service.getStatus('seed')).policyVersion,
      );
      await warm(t);
      const plan = proposalPlan([...moves, { targetShardId: 'c', ranges: [[11, 20]] }]);
      plan.moves[1].cpuUsecPerSecond = 400_000;
      plan.projection = [
        {
          shardId: 'a',
          nodeAddr: 'a:7000',
          role: 'source',
          before: { cpuUsecPerSecond: 900_000, share: 0.6, ratio: 3 },
          after: { cpuUsecPerSecond: 499_000, share: 0.33, ratio: 1.2 },
        },
        {
          shardId: 'b',
          nodeAddr: 'b:7000',
          role: 'target',
          before: { cpuUsecPerSecond: 300_000, share: 0.2, ratio: 1 },
          after: { cpuUsecPerSecond: 301_000, share: 0.2, ratio: 1 },
        },
        {
          shardId: 'c',
          nodeAddr: 'c:7000',
          role: 'target',
          before: { cpuUsecPerSecond: 300_000, share: 0.2, ratio: 1 },
          after: { cpuUsecPerSecond: 700_000, share: 0.47, ratio: 1.4 },
        },
      ] as RebalancePlan['projection'];
      t.anomaly.placementPlans.mockReturnValue([plan]);

      const [shown] = (await t.service.getStatus('seed')).recommendations;

      expect(shown.gate.allowed).toBe(false);
      expect(shown.gate.blockers).toContainEqual(expect.objectContaining({ kind: 'budget' }));
    });

    it('blocks a shown plan whose key size cannot be read while the cluster runs in Auto', async () => {
      const t = await automatic();
      await warm(t);
      t.anomaly.bytesPerKeyOf.mockResolvedValue(null);

      const [shown] = (await t.service.getStatus('seed')).recommendations;

      expect(shown.gate.allowed).toBe(false);
    });

    it('records placement.paused with the system actor and sends placement.mode.changed with reason foreign_job', async () => {
      const t = await automatic();
      t.webhooks.dispatchPlacementModeChanged.mockClear();

      await pauseOf(t)('seed', 'theirs');

      const pausedAt = (await t.storage.getPlacementPolicy('seed'))?.pausedAt;
      expect(pausedAt).toEqual(expect.any(Number));
      expect((await t.storage.getPlacementPolicy('seed'))?.mode).toBe('auto');
      expect(t.activity.record).toHaveBeenLastCalledWith({
        actor: SYSTEM_PLACEMENT_ACTOR,
        action: 'placement.paused',
        statusCode: 200,
        ip: '',
        connectionId: 'seed',
        targetType: 'connection',
        targetId: 'seed',
        details: { pausedAt, jobName: 'theirs' },
      });
      expect(t.webhooks.dispatchPlacementModeChanged).toHaveBeenCalledWith({
        connectionId: 'seed',
        from: 'auto',
        to: 'auto',
        reason: 'foreign_job',
        actor: { via: 'system', userId: 'system:placement', email: null },
        detail: 'Auto paused: slot migration job theirs is not ours.',
        timestamp: expect.any(Number),
        instance: { host: '10.0.0.1', port: 7001 },
      });
    });

    it('pauses once while the same foreign job stays listed', async () => {
      const t = await automatic();
      t.webhooks.dispatchPlacementModeChanged.mockClear();
      t.activity.record.mockClear();

      await expect(pauseOf(t)('seed', 'theirs')).resolves.toBe(true);
      await expect(pauseOf(t)('seed', 'theirs')).resolves.toBe(false);

      expect(t.webhooks.dispatchPlacementModeChanged).toHaveBeenCalledTimes(1);
      expect(t.activity.record).toHaveBeenCalledTimes(1);
    });

    it('does not pause a cluster that left Auto', async () => {
      const t = await automatic();
      await t.service.setMode('seed', 'approve', admin);

      await expect(pauseOf(t)('seed', 'theirs')).resolves.toBe(false);

      expect((await t.storage.getPlacementPolicy('seed'))?.pausedAt).toBeUndefined();
    });

    it('takes no new Auto action once paused', async () => {
      const t = await automatic();
      await warm(t);
      await pauseOf(t)('seed', 'theirs');

      await tickOf(t)();

      expect(await t.storage.listOpenPlacementActions()).toEqual([]);
      expect(t.runner.launchApproved).not.toHaveBeenCalled();
    });
  });

  describe('the slot export buffer', () => {
    const MIB = 1024 ** 2;
    const subject = (sourceShardId = 'a', targetShardId = 'b') => ({
      sourceShardId,
      targetShardIds: [targetShardId],
      moveCount: 1,
      moveBytes: 4096 * MIB,
      moves: [{ targetShardId, ranges: [[0, 9]] as Array<[number, number]> }],
    });

    const stepped = async (
      storage: Awaited<ReturnType<typeof setup>>['storage'],
      id: string,
      now: number,
      patch: Partial<PlacementStep>,
    ) => {
      await propose(storage, { id, createdAt: now - 3 * 60 * 60_000 });
      await storage.transitionPlacementAction(id, ['proposed'], {
        state: 'failed',
        startedAt: now - 2 * 60 * 60_000,
        endedAt: patch.endedAt ?? now - 60 * 60_000,
      });
      await storage.updatePlacementStep(id, 0, ['planned'], {
        state: patch.state ?? 'failed',
        job: patch.job ?? null,
        startedAt: patch.startedAt ?? now - 2 * 60 * 60_000,
        endedAt: patch.endedAt ?? now - 60 * 60_000,
      });
    };

    const overrun = (hardBytes: number | null = 256 * MIB): PlacementStep['job'] => ({
      state: 'failed',
      message: 'Connection lost to target.',
      exportOverrun: { evidence: 'counter', hardBytes, peakBytes: 100 * MIB },
    });

    const moves = [
      { targetShardId: 'b', ranges: [[0, 9]] as Array<[number, number]> },
      { targetShardId: 'c', ranges: [[10, 19]] as Array<[number, number]> },
    ];
    const twoMoves = { sourceShardId: 'a', targetShardIds: ['b', 'c'], moveCount: 2, moves };
    const exportRows = (gate: PlacementGateResult) =>
      [...gate.blockers, ...gate.warnings].filter((each) => each.kind.startsWith('export_buffer'));

    it('forecasts each of several moves on its own bytes', async () => {
      const { service, anomaly } = await approving();
      anomaly.slotBytesInOf.mockReturnValue(4 * MIB);

      const result = await service.gateFor(
        'seed',
        { ...twoMoves, moveBytes: 1024 * MIB, moveBytesEach: [1024 * MIB, 3072 * MIB] },
        'auto',
        { now: Date.now() },
      );

      const rows = exportRows(result);
      expect(rows).toHaveLength(1);
      expect(rows[0].detail).toContain('copies about 3072 MiB');
    });

    it('warns for each move and holds nothing when several moves have no bytes of their own', async () => {
      const { service, anomaly } = await approving();
      anomaly.slotBytesInOf.mockReturnValue(4 * MIB);

      const result = await service.gateFor(
        'seed',
        { ...twoMoves, moveBytes: 4096 * MIB },
        'auto',
        { now: Date.now() },
      );

      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
      expect(exportRows(result).map((each) => each.detail)).toEqual(
        ['b', 'c'].map((target) => expect.stringContaining(`The size of the move to ${target}`)),
      );
    });

    it.each([
      [undefined, 1],
      [0, 0],
    ])('for a single move of %s bytes gives %i size warnings', async (moveBytes, count) => {
      const { service, anomaly } = await approving();
      anomaly.slotBytesInOf.mockReturnValue(4 * MIB);

      const result = await service.gateFor('seed', { ...subject(), moveBytes }, 'approve', {
        now: Date.now(),
      });

      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
      const rows = exportRows(result);
      expect(rows).toHaveLength(count);
      for (const row of rows) {
        expect(row).toMatchObject({ kind: 'export_buffer_estimate' });
        expect(row.detail).toContain('The size of the move to b is not known yet');
      }
    });

    it('passes the stored bytes of each step to the gate of a listed proposal', async () => {
      const { service, storage, anomaly } = await approving();
      anomaly.slotBytesInOf.mockReturnValue(4 * MIB);
      await propose(storage, { id: 'two', plan: { ...proposalPlan(), moves } as never }, [
        1024 * MIB,
        3072 * MIB,
      ]);

      const [listed] = (await service.listActions('seed', {})).items;

      const rows = exportRows(listed.gate!);
      expect(rows).toHaveLength(1);
      expect(rows[0].detail).toContain('copies about 3072 MiB');
    });

    it('builds the forecast from the limit, the slot traffic and the stored snapshot rate', async () => {
      const { service, storage, anomaly } = await approving();
      const now = Date.now();
      await stepped(storage, 'timed', now, {
        state: 'done',
        job: { state: 'succeeded', snapshotMs: 40_000 },
      });
      anomaly.slotBytesInOf.mockReturnValue(4 * MIB);

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(anomaly.readExportLimit).toHaveBeenCalledWith('seed', 'a');
      expect(anomaly.slotBytesInOf).toHaveBeenCalledWith('seed', 'a', [[0, 9]]);
      const held = [...result.blockers, ...result.warnings].filter((each) =>
        each.kind.startsWith('export_buffer'),
      );
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ scope: 'source', nodeId: 'a' });
      expect(held[0].detail).toContain('(measured on this cluster)');
    });

    it('holds no rollback on ingress while the source write stream is not measured', async () => {
      const { service, storage, anomaly } = await approving();
      const now = Date.now();
      await stepped(storage, 'timed', now, {
        state: 'done',
        job: { state: 'succeeded', snapshotMs: 40_000 },
      });
      anomaly.slotBytesInOf.mockReturnValue(40 * MIB);
      anomaly.readReplicationRate.mockResolvedValue(null);

      const result = await service.gateFor(
        'seed',
        { ...subject(), moveBytes: 4096 * MIB },
        'rollback',
        { now },
      );

      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
    });

    it('holds Auto as unmeasured when the source backlog is inactive', async () => {
      const { service, storage, anomaly } = await approving();
      const now = Date.now();
      await stepped(storage, 'timed', now, {
        state: 'done',
        job: { state: 'succeeded', snapshotMs: 40_000 },
      });
      anomaly.slotBytesInOf.mockReturnValue(40 * MIB);
      anomaly.readReplicationRate.mockResolvedValue(null);
      anomaly.writeStreamUnavailable.mockReturnValue(true);

      const auto = await service.gateFor(
        'seed',
        { ...subject(), moveBytes: 4096 * MIB },
        'auto',
        { now },
      );

      expect(auto.allowed).toBe(false);
      expect(auto.blockers.map((each) => each.kind)).toContain('export_buffer_unmeasured');
    });

    it('holds a move off the source of a step that failed on its export buffer', async () => {
      const { service, storage } = await approving();
      const now = Date.now();
      await stepped(storage, 'failed', now, { job: overrun() });

      const same = await service.gateFor('seed', subject('a', 'b'), 'auto', { now });
      const other = await service.gateFor('seed', subject('b', 'a'), 'auto', { now });

      expect(same.allowed).toBe(false);
      expect(same.blockers).toContainEqual(
        expect.objectContaining({ kind: 'export_buffer', scope: 'source', nodeId: 'a' }),
      );
      expect(other.blockers.map((each) => each.kind)).not.toContain('export_buffer');
    });

    it('holds nothing for a close that could not be tied to the move', async () => {
      const { service, storage } = await approving();
      const now = Date.now();
      const job = overrun()!;
      await stepped(storage, 'failed', now, {
        job: { ...job, exportOverrun: { ...job.exportOverrun!, evidence: 'unconfirmed' } },
      });

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
    });

    it('lifts the hold once the hard limit is raised', async () => {
      const { service, storage, anomaly } = await approving();
      const now = Date.now();
      await stepped(storage, 'failed', now, { job: overrun() });
      anomaly.readExportLimit.mockResolvedValue({
        hardBytes: 1024 * MIB,
        softBytes: 512 * MIB,
        softSeconds: 60,
      });

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
    });

    it('keeps the hold of a source when 25 newer actions on other sources follow the overrun', async () => {
      const { service, storage } = await approving();
      const now = Date.now();
      await stepped(storage, 'old-overrun', now, {
        job: overrun(),
        endedAt: now - 6 * 60 * 60_000,
      });
      for (let i = 0; i < 25; i += 1) {
        await stepped(storage, `newer-${i}`, now, {
          state: 'done',
          job: { state: 'succeeded' },
          endedAt: now - 30 * 60_000,
        });
        await storage.transitionPlacementAction(`newer-${i}`, ['failed'], {
          state: 'succeeded',
          startedAt: now - 60 * 60_000 + i,
        });
      }

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers).toContainEqual(
        expect.objectContaining({ kind: 'export_buffer', scope: 'source', nodeId: 'a' }),
      );
    });

    it('holds the plan back as unknown when a failed action of the history cannot be read', async () => {
      const { service, storage } = await approving();
      const now = Date.now();
      await stepped(storage, 'failed', now, { job: overrun() });
      const read = storage.getPlacementAction.bind(storage);
      jest.spyOn(storage, 'getPlacementAction').mockImplementation(async (id) => {
        if (id === 'failed') throw new Error('row is unreadable');
        return read(id);
      });

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers).toContainEqual(
        expect.objectContaining({ kind: 'unknown', detail: 'Could not read the slot move history.' }),
      );
    });

    it('keeps the hold of an action created before the window whose step overran inside it', async () => {
      const { service, storage } = await approving();
      const now = Date.now();
      await propose(storage, { id: 'late', createdAt: now - 30 * 60 * 60_000 });
      await storage.transitionPlacementAction('late', ['proposed'], {
        state: 'failed',
        startedAt: now - 29 * 60 * 60_000,
        endedAt: now - 2 * 60 * 60_000,
      });
      await storage.updatePlacementStep('late', 0, ['planned'], {
        state: 'failed',
        job: overrun(),
        endedAt: now - 2 * 60 * 60_000,
      });

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers).toContainEqual(
        expect.objectContaining({ kind: 'export_buffer', scope: 'source', nodeId: 'a' }),
      );
    });

    it('does not hold a plan back for a history that is readable and has no overrun', async () => {
      const { service, storage } = await approving();
      const now = Date.now();
      await stepped(storage, 'plain', now, { job: { state: 'failed', message: 'target refused' } });

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers.map((each) => each.kind)).not.toContain('unknown');
      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
    });

    it('skips the check when the gate is asked about no moves', async () => {
      const { service, anomaly } = await approving();

      await service.gateFor('seed', { sourceShardId: 'a', targetShardIds: ['b'], moveCount: 1 }, 'auto', {
        now: Date.now(),
      });

      expect(anomaly.readExportLimit).not.toHaveBeenCalled();
    });

    it('treats an unreadable history as no measured rate and an unknown hold', async () => {
      const { service, storage, anomaly } = await approving();
      const now = Date.now();
      jest.spyOn(storage, 'listPlacementActions').mockRejectedValue(new Error('down'));
      anomaly.slotBytesInOf.mockReturnValue(4 * MIB);

      const result = await service.gateFor('seed', subject(), 'auto', { now });

      expect(result.blockers.map((each) => each.kind)).not.toContain('export_buffer');
      expect(result.warnings.map((each) => each.kind)).toContain('export_buffer_estimate');
      expect(result.blockers).toContainEqual(
        expect.objectContaining({ kind: 'unknown', detail: 'Could not read the slot move history.' }),
      );
    });
  });
});
