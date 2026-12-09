import type {
  ConnectionStatus,
  ScaleRecommendationClearedWebhookData,
  ScaleRecommendationWebhookData,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { ShardLoadSample, SlotLoadRate } from '@app/cluster/shard-load';
import type { PlacementSupport } from '@betterdb/shared';
import { DEFAULT_REBALANCE_POLICY } from '../../anomaly-detection/rebalance-planner';
import { ScaleRecommendationService } from '../scale-recommendation.service';
import {
  slotOwningPrimaries,
  type ScaleNodeReader,
  type ScalePrimaryNode,
} from '../scale-node-reader';
import type { DiscoveredNode } from '@app/cluster/cluster-discovery.service';

// A modelled cluster for the scaling recommendation scenarios. Each primary has a CPU
// busy fraction and a memory share as functions of time; the reader turns them into the
// cumulative INFO counters a real node reports, and the real collector, evaluator,
// lifetime and memory storage run on them through the service's own tick.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const T0 = Date.UTC(2026, 11, 1);
export const CLUSTER_ID = 'seed';
const SLOTS = 16384;
const MAXMEMORY = 1_000_000_000;

export type ModelServer = 'valkey-9.1' | 'valkey-9.0' | 'redis-6.0';

export interface ModelCluster {
  // Slot-owning primaries at a moment; the shard count may change over time.
  shards: (t: number) => number;
  cpu: (node: number, t: number, shards: number) => number;
  memory: (node: number, t: number, shards: number) => number;
  // The eviction policy, or the policy at a moment.
  policy: string | ((t: number) => string);
  server: ModelServer;
  ioThreads: boolean;
  // A primary that does not answer INFO at this moment.
  down?: (node: number, t: number) => boolean;
  // A primary the cluster flags `fail`: it keeps its slots, and its INFO still answers.
  failed?: (node: number, t: number) => boolean;
  evictionsPerSec?: number;
  // The share of a primary's slot CPU on its single hottest slot; with per-slot stats.
  hotSlotShare?: (node: number) => number;
  // A primary's maxmemory in bytes; 1 GB when not set.
  maxmemory?: (node: number, t: number) => number;
}

export const nodeIdOf = (node: number) => `node-${String(node).padStart(2, '0')}`;
const addressOf = (node: number) => `10.0.0.${node + 1}:6379`;

function slotRangesOf(shards: number): Array<[number, number]> {
  const size = Math.floor(SLOTS / shards);
  return Array.from({ length: shards }, (_, i) => [
    i * size,
    i === shards - 1 ? SLOTS - 1 : (i + 1) * size - 1,
  ]);
}

export class ModelReader implements ScaleNodeReader {
  private readonly counters = new Map<number, { at: number; cpu: number; evicted: number }>();

  constructor(
    private readonly model: ModelCluster,
    private readonly clock: () => number,
  ) {}

  // Discovery's view of the cluster, through the same filter the dialing reader uses.
  async primaries(): Promise<ScalePrimaryNode[] | null> {
    const t = this.clock();
    const nodes: DiscoveredNode[] = slotRangesOf(this.model.shards(t)).map(([from, to], node) => {
      const failed = this.model.failed?.(node, t) === true;
      return {
        id: nodeIdOf(node),
        address: `${addressOf(node)}@16379`,
        role: 'master',
        slots: [[from, to]],
        configEpoch: 1,
        state: failed ? 'failed' : 'healthy',
        flags: failed ? ['master', 'fail'] : ['master'],
      };
    });
    return slotOwningPrimaries(nodes);
  }

  async info(_clusterId: string, primary: ScalePrimaryNode) {
    const t = this.clock();
    const node = Number(primary.nodeId.slice(5));
    if (this.model.down?.(node, t)) return null;
    const shards = this.model.shards(t);
    const last = this.counters.get(node) ?? { at: t - MINUTE, cpu: 1_000, evicted: 0 };
    const busy = this.busyOf(node, t, shards);
    const maxmemory = this.model.maxmemory?.(node, t) ?? MAXMEMORY;
    const policy = this.model.policy;
    const seconds = (t - last.at) / 1000;
    const next = {
      at: t,
      cpu: last.cpu + busy * seconds,
      evicted: last.evicted + (this.model.evictionsPerSec ?? 0) * seconds,
    };
    this.counters.set(node, next);
    const cpu: Record<string, string> = {
      used_cpu_sys: String(next.cpu * 0.6),
      used_cpu_user: String(next.cpu * 0.4),
    };
    if (this.model.server !== 'redis-6.0') {
      cpu.used_cpu_sys_main_thread = String(next.cpu * 0.6);
      cpu.used_cpu_user_main_thread = String(next.cpu * 0.4);
    }
    if (this.model.server === 'valkey-9.1') {
      cpu.used_active_time_main_thread = String(next.cpu);
    }
    return {
      server: {
        run_id: `run-${node}`,
        io_threads_active: this.model.ioThreads ? '1' : '0',
      },
      clients: { connected_clients: '40' },
      memory: {
        used_memory: String(Math.round(this.model.memory(node, t, shards) * maxmemory)),
        maxmemory: String(maxmemory),
        maxmemory_policy: typeof policy === 'function' ? policy(t) : policy,
      },
      stats: {
        instantaneous_ops_per_sec: '1000',
        evicted_keys: String(Math.round(next.evicted)),
        instantaneous_eventloop_cycles_per_sec: '1000',
        instantaneous_eventloop_duration_usec: String(Math.round(busy * 1000)),
      },
      cpu,
    };
  }

  // Before Valkey 9.1, I/O threads busy-wait, so CPU time reads near 100% whatever
  // the load; Valkey 9.1's active time still reads the real load.
  private busyOf(node: number, t: number, shards: number): number {
    const real = this.model.cpu(node, t, shards);
    return this.model.ioThreads && this.model.server !== 'valkey-9.1' ? 1 : real;
  }

  slotRates(node: number, t: number, shards: number): SlotLoadRate[] {
    const [from, to] = slotRangesOf(shards)[node];
    const total = this.model.cpu(node, t, shards) * 1_000_000;
    const hot = this.model.hotSlotShare?.(node) ?? 0;
    const count = to - from + 1;
    return Array.from({ length: count }, (_, i) => ({
      slot: from + i,
      cpuUsecPerSecond:
        i === 0 ? total * hot + (total * (1 - hot)) / count : (total * (1 - hot)) / count,
      networkBytesInPerSecond: 0,
      networkBytesOutPerSecond: 0,
      keyCount: 100,
    }));
  }
}

export interface Harness {
  service: ScaleRecommendationService;
  storage: MemoryAdapter;
  reader: ModelReader;
  webhooks: {
    recommended: ScaleRecommendationWebhookData[];
    cleared: ScaleRecommendationClearedWebhookData[];
  };
  now: () => number;
  // Runs every monitor's tick once a minute, at once, up to and including `until`.
  runUntil: (until: number) => Promise<void>;
  // Collects every minute up to and including `until` without evaluating it: the same
  // reader, collector and sample writes as a tick, but no evaluation, lifetime or
  // webhook. For quiet stretches only, where a tick would change nothing but the samples.
  seedUntil: (until: number) => Promise<void>;
  // A second monitor on the same storage; its webhooks land in the same lists.
  addMonitor: () => ScaleRecommendationService;
  shardLoad: {
    getLatest: () => ShardLoadSample | null;
    reportsUsage: () => boolean | null;
    getSlots: (clusterId: string, nodeId: string) => SlotLoadRate[];
  };
}

// The service's own per-minute collection, which seedUntil runs without the evaluation.
interface CollectingService {
  observeShardLoad(clusterId: string, now: number): unknown;
  collect(clusterId: string, now: number, observation: unknown): Promise<void>;
}

export interface HarnessOptions {
  slotStats?: 'on' | 'off';
  // Per-slot stats from this moment on; before it they read as off.
  slotStatsFrom?: number;
  // The shard load is settling (after a restart, a slot move or a failover).
  settling?: (t: number) => boolean;
  // The placement policy read never answers.
  policyHangs?: (t: number) => boolean;
  managed?: boolean;
  storage?: MemoryAdapter;
  start?: number;
  // STORAGE_TYPE as the monitor reads it; memory when not set.
  storageType?: string;
  // The cluster's host, which decides the scale-in floor of a managed service.
  host?: string;
  // The days of history the retention window keeps; none when not set.
  retentionDays?: number;
}

export async function harness(model: ModelCluster, options: HarnessOptions = {}): Promise<Harness> {
  let clock = options.start ?? T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  const storage = options.storage ?? new MemoryAdapter();
  if (!options.storage) await storage.initialize();
  const reader = new ModelReader(model, () => clock);
  const status: ConnectionStatus = {
    id: CLUSTER_ID,
    name: 'orders',
    host: options.host ?? '10.0.0.1',
    port: 6379,
    isConnected: true,
    capabilities: {
      dbType: 'valkey',
      version: '9.1.0',
      clusterEnabled: true,
    } as ConnectionStatus['capabilities'],
  };
  const registry = {
    list: () => [status],
    getConfig: (id: string) => (id === CLUSTER_ID ? { ...status, createdAt: 0 } : null),
    // The server supports per-slot stats whenever a scenario sets them on or off.
    get: () => ({
      getCapabilities: () => ({
        hasClusterSlotStats: options.slotStats !== undefined || options.slotStatsFrom !== undefined,
      }),
    }),
    listMembers: () => [],
  };
  const slotStatsOn = () =>
    options.slotStatsFrom !== undefined
      ? clock >= options.slotStatsFrom
      : options.slotStats === 'on';
  const shardLoad = {
    getLatest: (): ShardLoadSample | null => {
      if (!slotStatsOn()) return null;
      const shards = model.shards(clock);
      return {
        timestamp: clock,
        settling: options.settling?.(clock) === true,
        shards: slotRangesOf(shards).map(([from, to], node) => {
          const cpu = model.cpu(node, clock, shards) * 1_000_000;
          return {
            nodeId: nodeIdOf(node),
            address: addressOf(node),
            slotCount: to - from + 1,
            measuredSlots: to - from + 1,
            cpuUsecPerSecond: cpu,
            sustainCpuUsecPerSecond: cpu,
            baselineCpuUsecPerSecond: cpu,
            sustainReset: false,
            networkBytesInPerSecond: 0,
            networkBytesOutPerSecond: 0,
            cpuShare: null,
            networkShare: null,
          };
        }),
      };
    },
    reportsUsage: (): boolean | null =>
      slotStatsOn()
        ? true
        : options.slotStats === 'off' || options.slotStatsFrom !== undefined
          ? false
          : null,
    getSlots: (_clusterId: string, nodeId: string) =>
      slotStatsOn() ? reader.slotRates(Number(nodeId.slice(5)), clock, model.shards(clock)) : [],
  };
  const support: PlacementSupport = {
    issues: options.managed
      ? [{ reason: 'provider_managed', detail: 'AWS ElastiCache', provider: 'AWS ElastiCache' }]
      : [],
    modes: {
      observe: { available: true, blockedBy: null },
      recommend: {
        available: options.slotStats === 'on',
        blockedBy: options.slotStats === 'on' ? null : 'slot_stats_off',
      },
      approve: { available: false, blockedBy: 'flag_off' },
      auto: { available: false, blockedBy: 'flag_off' },
    },
  };
  const placement = {
    supportOf: async () => support,
    rebalancePolicyFor: () =>
      options.policyHangs?.(clock)
        ? new Promise<never>(() => undefined)
        : Promise.resolve(DEFAULT_REBALANCE_POLICY),
  };
  const webhooks: Harness['webhooks'] = { recommended: [], cleared: [] };
  const monitor = (nodeReader: ScaleNodeReader) =>
    new ScaleRecommendationService(
      storage,
      registry as never,
      undefined,
      { usesClusterWideSlotStats: async () => true } as never,
      shardLoad as never,
      placement as never,
      undefined,
      { hasFeature: () => true } as never,
      {
        dispatchScaleRecommended: async (data: ScaleRecommendationWebhookData) => {
          webhooks.recommended.push(data);
        },
        dispatchScaleRecommendationCleared: async (data: ScaleRecommendationClearedWebhookData) => {
          webhooks.cleared.push(data);
        },
      },
      { get: (key: string) => (key === 'STORAGE_TYPE' ? options.storageType : undefined) } as never,
      nodeReader,
      { getRetentionDays: () => options.retentionDays ?? null } as never,
    );
  const service = monitor(reader);
  const services = [service];
  return {
    service,
    storage,
    reader,
    shardLoad,
    webhooks,
    now: () => clock,
    runUntil: async (until: number) => {
      while (clock + MINUTE <= until) {
        clock += MINUTE;
        await Promise.all(services.map((each) => each.tick(clock)));
      }
    },
    seedUntil: async (until: number) => {
      // A tick reacts to a shard count change, and a turned-off monitor collects nothing,
      // so a stretch with either has to be ticked through instead.
      if (!(await service.getSettings(CLUSTER_ID)).enabled) {
        throw new Error('seedUntil: scaling recommendations are off, so a tick would not collect');
      }
      const shardsBefore = model.shards(clock);
      while (clock + MINUTE <= until) {
        clock += MINUTE;
        if (model.shards(clock) !== shardsBefore) {
          throw new Error(
            `seedUntil: the shard count changes at T0 + ${(clock - T0) / MINUTE} minutes; tick through it`,
          );
        }
        for (const each of services) {
          const collecting = each as unknown as CollectingService;
          await collecting.collect(
            CLUSTER_ID,
            clock,
            collecting.observeShardLoad(CLUSTER_ID, clock),
          );
        }
      }
    },
    addMonitor: () => {
      const second = monitor(new ModelReader(model, () => clock));
      services.push(second);
      return second;
    },
  };
}

export const flat = (value: number) => (): number => value;

export const shards = (count: number) => (): number => count;
