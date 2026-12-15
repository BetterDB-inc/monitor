import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { THROTTLER_LIMIT, THROTTLER_TTL } from '@nestjs/throttler/dist/throttler.constants';
import { LicenseGuard } from '@proprietary/licenses';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { DAY_MS } from '@app/mcp/mcp-helpers';
import { McpKvCacheController } from '../mcp-kv-cache.controller';
import { KvCacheSamplesService } from '../kv-cache-samples.service';
import { KvCacheStatusService } from '../kv-cache-status.service';

const NOW = 1_700_000_000_000;

const publicEngine = {
  id: 'e1', connectionId: 'inst1', name: 'vllm-a', source: 'scrape',
  scrapeUrl: 'https://***@vllm.internal:8000/metrics?token=***',
  hasScrapeAuth: true, otlpEngineId: null, enabled: true, createdAt: 1, lastSeenAt: 2,
  lastError: 'GET https://***@vllm.internal:8000/metrics -> 401',
};

const ZERO = {
  lookupTokens: 0, lookupHits: 0, remoteReadBytes: 0, remoteWriteBytes: 0,
  remoteReadRequests: 0, remoteWriteRequests: 0, remotePingErrors: 0,
};

describe('McpKvCacheController', () => {
  const status = { getStatus: jest.fn(), getFootprintHistory: jest.fn() };
  const samples = { getSamples: jest.fn() };
  const registry = { get: jest.fn() };
  let controller: McpKvCacheController;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
    registry.get.mockReturnValue({});
    status.getStatus.mockResolvedValue({ hasLmcache: true, latest: null, recent: [], footprintIntervalMs: 60_000, sampleKey: null, engines: [publicEngine] });
    status.getFootprintHistory.mockResolvedValue([]);
    samples.getSamples.mockResolvedValue({ buckets: [], rangeHitRate: 0.42, truncated: false, bucketMs: 60_000 });
    const mod = await Test.createTestingModule({
      controllers: [McpKvCacheController],
      providers: [
        { provide: KvCacheStatusService, useValue: status },
        { provide: KvCacheSamplesService, useValue: samples },
        { provide: ConnectionRegistry, useValue: registry },
      ],
    })
      .overrideGuard(AgentTokenGuard).useValue({ canActivate: () => true })
      .overrideGuard(LicenseGuard).useValue({ canActivate: () => true })
      .compile();
    controller = mod.get(McpKvCacheController);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('getStatus', () => {
    it('returns the status service projection (engines already masked by toPublicEngine)', async () => {
      const res = await controller.getStatus('inst1');
      expect(status.getStatus).toHaveBeenCalledWith('inst1');
      expect(res.engines).toEqual([publicEngine]);
    });

    it('returns 404 for an unknown instance', async () => {
      registry.get.mockImplementationOnce(() => { throw new NotFoundException('nope'); });
      await expect(controller.getStatus('nope')).rejects.toBeInstanceOf(NotFoundException);
      expect(status.getStatus).not.toHaveBeenCalled();
    });
  });

  describe('getHitRate', () => {
    it('defaults to the last 24 hours with no filters', async () => {
      await controller.getHitRate('inst1');
      expect(samples.getSamples).toHaveBeenCalledWith('inst1', { from: NOW - DAY_MS, to: NOW, engineId: undefined, model: undefined, points: 150 });
    });

    it('forwards range and filters', async () => {
      await controller.getHitRate('inst1', '1000', '2000', 'e1', 'llama-3');
      expect(samples.getSamples).toHaveBeenCalledWith('inst1', { from: 1000, to: 2000, engineId: 'e1', model: 'llama-3', points: 150 });
    });

    it('rejects an over-long filter', async () => {
      await expect(controller.getHitRate('inst1', undefined, undefined, 'x'.repeat(201))).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a range wider than 31 days', async () => {
      await expect(controller.getHitRate('inst1', '0', String(32 * DAY_MS))).rejects.toBeInstanceOf(BadRequestException);
      expect(samples.getSamples).not.toHaveBeenCalled();
    });
  });

  describe('getHitRate maxPoints', () => {
    // 3 engines x 2 models x 1440 one-minute buckets; one short drop in e1/m1.
    const rows = ['e1', 'e2', 'e3'].flatMap((engineId) => {
      return ['m1', 'm2'].flatMap((modelName) => {
        return Array.from({ length: 1440 }, (_, i) => {
          const drop = engineId === 'e1' && modelName === 'm1' && i === 700;
          const hitTokens = drop ? 0 : 50;
          return { engineId, modelName, connectionId: 'inst1', timestamp: i * 60_000, requestedTokens: 100, hitTokens, hitRate: hitTokens / 100, ...ZERO };
        });
      });
    });

    beforeEach(() => {
      samples.getSamples.mockResolvedValue({ buckets: rows, rangeHitRate: 0.5, truncated: false, bucketMs: 60_000 });
    });

    it('merges into at most 150 buckets, keeping every counter', async () => {
      const res = await controller.getHitRate('inst1');
      expect(res.buckets.length).toBeLessThanOrEqual(150);
      expect(res.sampling).toEqual({ originalPoints: 8640, returnedPoints: res.buckets.length, maxPoints: 150, method: 'rebucketed' });
      const sum = (list: Array<{ requestedTokens: number; hitTokens: number }>, field: 'requestedTokens' | 'hitTokens') =>
        list.reduce((total, row) => total + row[field], 0);
      expect(sum(res.buckets, 'requestedTokens')).toBe(sum(rows, 'requestedTokens'));
      expect(sum(res.buckets, 'hitTokens')).toBe(sum(rows, 'hitTokens'));
      expect(res.bucketMs % 60_000).toBe(0);
      expect(res.bucketMs).toBeGreaterThan(60_000);
      expect(res.rangeHitRate).toBe(0.5);
    });

    it('recomputes the hit rate of a merged bucket so a short drop still shows', async () => {
      const res = await controller.getHitRate('inst1');
      const e1m1 = res.buckets.filter((b) => b.engineId === 'e1' && b.modelName === 'm1');
      expect(Math.min(...e1m1.map((b) => b.hitRate ?? 1))).toBeLessThan(0.5);
      for (const bucket of res.buckets) {
        expect(bucket.hitRate).toBeCloseTo(bucket.hitTokens / bucket.requestedTokens, 4);
      }
    });

    it('returns buckets in timestamp order', async () => {
      const res = await controller.getHitRate('inst1');
      const times = res.buckets.map((b) => b.timestamp);
      expect([...times].sort((a, b) => a - b)).toEqual(times);
    });

    it('asks the service for maxPoints buckets per series', async () => {
      await controller.getHitRate('inst1', undefined, undefined, undefined, undefined, '60');
      expect(samples.getSamples).toHaveBeenCalledWith('inst1', expect.objectContaining({ points: 60 }));
    });

    it('keeps the busiest series when there are more series than maxPoints', async () => {
      const res = await controller.getHitRate('inst1', undefined, undefined, undefined, undefined, '4');
      expect(res.buckets).toHaveLength(4);
      expect(res.sampling.omittedSeries).toBe(2);
    });

    it.each(['1', '1001', 'abc'])('rejects maxPoints=%s before calling the service', async (value) => {
      await expect(controller.getHitRate('inst1', undefined, undefined, undefined, undefined, value)).rejects.toBeInstanceOf(BadRequestException);
      expect(samples.getSamples).not.toHaveBeenCalled();
    });

    it('reports none when nothing was merged', async () => {
      samples.getSamples.mockResolvedValueOnce({ buckets: rows.slice(0, 3), rangeHitRate: 0.5, truncated: false, bucketMs: 60_000 });
      const res = await controller.getHitRate('inst1');
      expect(res.sampling.method).toBe('none');
      expect(res.buckets).toHaveLength(3);
    });
  });

  describe('getFootprintHistory maxPoints', () => {
    const snapshots = Array.from({ length: 1000 }, (_, i) => ({ connectionId: 'inst1', timestamp: i }));

    beforeEach(() => {
      status.getFootprintHistory.mockResolvedValue(snapshots);
    });

    it('caps at 150 by default, keeping first and last', async () => {
      const res = await controller.getFootprintHistory('inst1');
      expect(res.snapshots).toHaveLength(150);
      expect(res.snapshots[0]).toBe(snapshots[0]);
      expect(res.snapshots[149]).toBe(snapshots[999]);
      expect(res.sampling).toEqual({ originalPoints: 1000, returnedPoints: 150, maxPoints: 150, method: 'even' });
    });

    it('honours an explicit maxPoints', async () => {
      const res = await controller.getFootprintHistory('inst1', undefined, undefined, '10');
      expect(res.snapshots).toHaveLength(10);
    });

    it('rejects an invalid maxPoints before calling the service', async () => {
      await expect(controller.getFootprintHistory('inst1', undefined, undefined, '1')).rejects.toBeInstanceOf(BadRequestException);
      expect(status.getFootprintHistory).not.toHaveBeenCalled();
    });
  });

  describe('throttling', () => {
    it.each(['getHitRate', 'getFootprintHistory'] as const)('%s is limited to 30 requests per minute', (handler) => {
      const fn = McpKvCacheController.prototype[handler];
      expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, fn)).toBe(30);
      expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, fn)).toBe(60000);
    });
  });

  describe('getFootprintHistory', () => {
    it('wraps snapshots and defaults to the last 24 hours', async () => {
      const res = await controller.getFootprintHistory('inst1');
      expect(status.getFootprintHistory).toHaveBeenCalledWith('inst1', NOW - DAY_MS, NOW);
      expect(res).toEqual({ snapshots: [], sampling: { originalPoints: 0, returnedPoints: 0, maxPoints: 150, method: 'none' } });
    });

    it('maps failures to 500', async () => {
      status.getFootprintHistory.mockRejectedValueOnce(new Error('boom'));
      await expect(controller.getFootprintHistory('inst1')).rejects.toMatchObject({ status: 500 });
    });
  });
});
