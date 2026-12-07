import { DAY, HOUR, MINUTE, T0, ModelReader, flat, shards, type ModelCluster } from './scale-model';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import { DEFAULT_SCALE_RECOMMENDATION_SETTINGS, type ScaleRecommendation } from '@betterdb/shared';
import {
  ScaleRecommendationConflict,
  ScaleRecommendationService,
} from '../scale-recommendation.service';
import { notSupportedEvaluation } from '../scale-evaluator';

const busy: ModelCluster = {
  shards: shards(3),
  cpu: flat(0.75),
  memory: flat(0.3),
  policy: 'allkeys-lru',
  server: 'valkey-9.1',
  ioThreads: false,
};

const cluster = (id: string, host = '10.0.0.1') => ({
  id,
  name: id,
  host,
  port: 6379,
  isConnected: true,
  capabilities: { dbType: 'valkey', version: '9.1.0', clusterEnabled: true },
});

async function service(
  list: ReturnType<typeof cluster>[],
  options: {
    usesClusterWideSlotStats?: (id: string) => Promise<boolean | null>;
    storageType?: string;
    storage?: MemoryAdapter;
  } = {},
) {
  let clock = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  const storage = options.storage ?? new MemoryAdapter();
  if (!options.storage) await storage.initialize();
  const built = new ScaleRecommendationService(
    storage,
    {
      list: () => list,
      getConfig: (id: string) => list.find((each) => each.id === id) ?? null,
      get: () => ({ getCapabilities: () => ({ hasClusterSlotStats: false }) }),
      listMembers: () => [],
    } as never,
    undefined,
    {
      usesClusterWideSlotStats: options.usesClusterWideSlotStats ?? (async () => true),
    } as never,
    undefined,
    undefined,
    undefined,
    { hasFeature: () => true } as never,
    undefined,
    { get: () => options.storageType } as never,
    new ModelReader(busy, () => clock),
  );
  return {
    service: built,
    storage,
    tick: async () => {
      clock += MINUTE;
      await built.tick(clock);
    },
  };
}

const rowsOf = async (storage: MemoryAdapter, clusterId: string) =>
  storage.getClusterNodeLoadSamples({ clusterId, from: 0, to: Number.MAX_SAFE_INTEGER });

afterEach(() => {
  jest.restoreAllMocks();
  ScaleRecommendationService.CALL_TIMEOUT_MS = 5_000;
});

describe('ScaleRecommendationService', () => {
  it('keeps collecting the other clusters while one cluster check never answers', async () => {
    ScaleRecommendationService.CALL_TIMEOUT_MS = 20;
    const { storage, tick } = await service([cluster('hung'), cluster('healthy')], {
      usesClusterWideSlotStats: (id) =>
        id === 'hung' ? new Promise<boolean>(() => undefined) : Promise.resolve(true),
    });
    for (let minute = 0; minute < 5; minute++) await tick();
    expect(await rowsOf(storage, 'healthy')).toHaveLength(15);
    expect(await rowsOf(storage, 'hung')).toEqual([]);
    // Not answering in time leaves the minute unmeasured; it is not a reason the
    // cluster is unsupported.
    expect((await storage.getScaleEvaluation('hung'))?.state).toBe('collecting');
  });

  it('gives a regional ElastiCache Serverless endpoint the serverless reason', async () => {
    const { storage, tick } = await service([
      cluster('serverless', 'my-cache.serverless.use1.cache.amazonaws.com'),
    ]);
    await tick();
    expect((await storage.getScaleEvaluation('serverless'))?.reason).toBe('serverless');
  });

  it('keeps 7 days of samples on memory storage and 35 days on durable storage', async () => {
    const memory = await service([cluster('seed')]);
    expect(memory.service.sampleRetentionMs()).toBe(7 * DAY);
    const prune = jest.spyOn(memory.storage, 'pruneOldClusterNodeLoadSamples');
    await memory.tick();
    expect(prune).toHaveBeenCalledWith(T0 + MINUTE - 7 * DAY);
    jest.restoreAllMocks();

    const durable = await service([cluster('seed')], { storageType: 'sqlite' });
    expect(durable.service.sampleRetentionMs()).toBe(35 * DAY);
    const prunedDurable = jest.spyOn(durable.storage, 'pruneOldClusterNodeLoadSamples');
    await durable.tick();
    expect(prunedDurable).toHaveBeenCalledWith(T0 + MINUTE - 35 * DAY);
  });

  describe('scale in', () => {
    const turnOn = (storage: MemoryAdapter) =>
      storage.saveScaleRecommendationSettings({
        clusterId: 'seed',
        settings: { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, scaleIn: true },
        updatedAt: 0,
      });

    it('reads the 14 days once, then the last complete hour again each minute', async () => {
      const { storage, tick } = await service([cluster('seed')], { storageType: 'sqlite' });
      await turnOn(storage);
      const read = jest.spyOn(storage, 'getClusterNodeLoadSamples');
      const hourReads = () =>
        read.mock.calls
          .map(([query]) => query.to + 1 - query.from)
          .filter((span) => span === 6 * HOUR || span === HOUR);
      await tick();
      // 14 days, 6 hours at a time.
      expect(hourReads()).toHaveLength(56);
      read.mockClear();
      for (let minute = 2; minute < 60; minute++) await tick();
      // The last complete hour is read again, so a sample committed into it late is seen.
      expect(hourReads()).toEqual(Array.from({ length: 58 }, () => HOUR));
      await tick();
      // That hour once more, and the hour that just closed.
      expect(hourReads().slice(58)).toEqual([HOUR, HOUR]);
    });

    it('lets timers run while it reads the 14 days for the first time', async () => {
      const { storage, tick } = await service([cluster('seed')], { storageType: 'sqlite' });
      await turnOn(storage);
      const read = jest.spyOn(storage, 'getClusterNodeLoadSamples');
      const chunks = () =>
        read.mock.calls.filter(([query]) => query.to + 1 - query.from === 6 * HOUR).length;
      let chunksWhenTimerFired = -1;
      setTimeout(() => {
        chunksWhenTimerFired = chunks();
      }, 0);
      await tick();
      expect(chunks()).toBe(56);
      expect(chunksWhenTimerFired).toBeGreaterThan(0);
      expect(chunksWhenTimerFired).toBeLessThan(56);
    });

    it('keeps the hours it read through a spell without a connection', async () => {
      const seed = cluster('seed');
      const { storage, tick } = await service([seed], { storageType: 'sqlite' });
      await turnOn(storage);
      await tick();
      seed.isConnected = false;
      await tick();
      seed.isConnected = true;
      const read = jest.spyOn(storage, 'getClusterNodeLoadSamples');
      await tick();
      expect(read.mock.calls.filter(([query]) => query.to + 1 - query.from === 6 * HOUR)).toEqual(
        [],
      );
    });

    it('says on memory storage that scale in cannot be evaluated, and reads no history', async () => {
      const { storage, tick } = await service([cluster('seed')]);
      await turnOn(storage);
      const read = jest.spyOn(storage, 'getClusterNodeLoadSamples');
      await tick();
      expect((await storage.getScaleEvaluation('seed'))?.scaleIn).toMatchObject({
        blockers: expect.arrayContaining(['memory_storage']),
      });
      expect(read.mock.calls.every(([query]) => query.to - query.from <= 2 * HOUR)).toBe(true);
    });

    it('evaluates scale out when the scale-in history cannot be read', async () => {
      const { storage, tick } = await service([cluster('seed')], { storageType: 'sqlite' });
      await turnOn(storage);
      const read = storage.getClusterNodeLoadSamples.bind(storage);
      jest.spyOn(storage, 'getClusterNodeLoadSamples').mockImplementation(async (query) => {
        if (query.to + 1 - query.from === 6 * HOUR) throw new Error('read failed');
        return read(query);
      });
      await tick();
      const evaluation = await storage.getScaleEvaluation('seed');
      expect(evaluation?.state).toBe('collecting');
      expect(evaluation?.scaleIn).toBeNull();
    });

    it('reads the memory forecast when it judges a removal, while the forecast is on', async () => {
      const { service: built, storage } = await service([cluster('seed')], {
        storageType: 'sqlite',
      });
      const acted = T0 - 6 * HOUR;
      const pending: ScaleRecommendation = {
        id: 'rec-in',
        clusterId: 'seed',
        direction: 'in',
        status: 'acted_on',
        openedAt: acted - DAY,
        updatedAt: acted,
        lastRecommendedAt: acted,
        quietMs: 0,
        quietCountedAt: null,
        revision: 0,
        highestTarget: 4,
        highestShards: 5,
        closedAt: acted,
        currentShards: 5,
        targetShards: 4,
        uncappedTarget: 4,
        rules: ['cpu', 'memory'],
        evidence: {} as never,
        targetHistory: [],
        snooze: null,
        actedOn: {
          at: acted,
          shardsBefore: 5,
          shardsAfter: 4,
          before: { cpuAvg: 0.3, memoryAvg: 0.3 },
          topology: 't',
          stableSince: acted,
          after: null,
          verdict: 'pending',
          verdictAt: null,
          detail: null,
        },
        clearedReason: null,
        clearedBlockers: null,
      };
      const evaluation = {
        ...notSupportedEvaluation('seed', T0, 'no_primaries'),
        state: 'ok' as const,
        reason: null,
        currentShards: 4,
        topology: 't',
        latestCompleteAt: T0,
      };
      const totals = jest.spyOn(storage, 'getClusterLoadTotals');
      const follow = (forecastDays: number | null) =>
        (built as unknown as { follow: (...args: unknown[]) => Promise<unknown> }).follow(
          'seed',
          pending,
          evaluation,
          { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, scaleIn: true, forecastDays },
          T0,
        );
      await follow(null);
      expect(totals).not.toHaveBeenCalled();
      await follow(7);
      expect(totals).toHaveBeenCalledTimes(1);
    });

    it('reads nothing for scale in while it is off', async () => {
      const { storage, tick } = await service([cluster('seed')], { storageType: 'sqlite' });
      await tick();
      expect((await storage.getScaleEvaluation('seed'))?.scaleIn).toBeNull();
    });
  });

  describe('a snooze that races another monitor', () => {
    const open: ScaleRecommendation = {
      id: 'rec-1',
      clusterId: 'seed',
      direction: 'out',
      status: 'open',
      openedAt: 1,
      updatedAt: 1,
      lastRecommendedAt: 1,
      quietMs: 0,
      quietCountedAt: null,
      revision: 0,
      highestTarget: 5,
      highestShards: 3,
      closedAt: null,
      currentShards: 3,
      targetShards: 5,
      uncappedTarget: 5,
      rules: ['cpu'],
      evidence: {} as never,
      targetHistory: [],
      snooze: null,
      actedOn: null,
      clearedReason: null,
      clearedBlockers: null,
    };

    it('reads the record again and writes on the next attempt', async () => {
      const { service: built, storage } = await service([cluster('seed')]);
      await storage.createScaleRecommendation(open);
      const update = storage.updateScaleRecommendation.bind(storage);
      let first = true;
      jest.spyOn(storage, 'updateScaleRecommendation').mockImplementation(async (record) => {
        if (first) {
          first = false;
          // Another monitor writes in between.
          await update({ ...record, snooze: null, quietMs: 60_000 });
        }
        return update(record);
      });
      const snoozed = await built.snooze('seed', 7, null, null);
      expect(snoozed.revision).toBe(2);
      expect(await storage.getScaleRecommendation('rec-1')).toMatchObject({
        quietMs: 60_000,
        snooze: { target: 5 },
        revision: 2,
      });
    });

    it('gives up with a conflict after a few attempts', async () => {
      const { service: built, storage } = await service([cluster('seed')]);
      await storage.createScaleRecommendation(open);
      jest.spyOn(storage, 'updateScaleRecommendation').mockResolvedValue(false);
      await expect(built.snooze('seed', 7, null, null)).rejects.toBeInstanceOf(
        ScaleRecommendationConflict,
      );
      expect(storage.updateScaleRecommendation).toHaveBeenCalledTimes(3);
    });
  });
});
