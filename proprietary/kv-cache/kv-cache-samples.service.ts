import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { KvCacheEngineSample, KvCacheSampleBucket, KvCacheSamplesResponse } from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { addCounters, BUCKET_MS, CounterDeltaTracker, type CounterObservation } from './counter-deltas';

export const SAMPLES_FLUSH_MS = 15_000;
export const SAMPLES_MAX_RANGE_MS = 31 * 24 * 60 * 60_000;
export const SAMPLES_LIMIT = 50_000;
export const SAMPLES_CHART_POINTS = 1440;

function chartBucketMs(from: number, to: number, points: number = SAMPLES_CHART_POINTS): number {
  const span = Math.max(0, to - from);
  return Math.max(1, Math.ceil(span / points / BUCKET_MS)) * BUCKET_MS;
}

export function hitRate(requested: number, hit: number): number | null {
  if (!(requested > 0)) return null;
  return Math.round(Math.min(1, Math.max(0, hit / requested)) * 1e4) / 1e4;
}

export function mergeBuckets(samples: KvCacheEngineSample[]): KvCacheSampleBucket[] {
  const merged = new Map<string, KvCacheEngineSample>();
  for (const row of samples) {
    const key = JSON.stringify([row.engineId, row.modelName, row.timestamp]);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...row });
      continue;
    }
    addCounters(existing, row);
  }
  return [...merged.values()]
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((row) => ({ ...row, hitRate: hitRate(row.requestedTokens, row.hitTokens) }));
}

const seriesKey = (row: KvCacheEngineSample): string => JSON.stringify([row.engineId, row.modelName]);

function mergeInto(groups: Map<string, KvCacheEngineSample>, key: string, row: KvCacheEngineSample, timestamp: number): void {
  const existing = groups.get(key);
  if (existing) {
    addCounters(existing, row);
  } else {
    const { hitRate: _hitRate, ...counters } = row as KvCacheSampleBucket;
    groups.set(key, { ...counters, timestamp });
  }
}

function finish(groups: Map<string, KvCacheEngineSample>): KvCacheSampleBucket[] {
  return [...groups.values()]
    .sort((a, b) => a.timestamp - b.timestamp || a.engineId.localeCompare(b.engineId) || a.modelName.localeCompare(b.modelName))
    .map((row) => ({ ...row, hitRate: hitRate(row.requestedTokens, row.hitTokens) }));
}

/**
 * Merge buckets into wider ones until at most `maxPoints` remain across all
 * engine x model series. Counters are summed, so each hit rate is the true rate
 * of its merged bucket. Widths are whole multiples of `bucketMs`. With more
 * series than `maxPoints`, each series collapses to one bucket for the whole
 * range and only the `maxPoints` with the most requested tokens are kept.
 */
export function rebucketSamples(
  buckets: readonly KvCacheSampleBucket[],
  bucketMs: number,
  maxPoints: number,
): { buckets: KvCacheSampleBucket[]; bucketMs: number; omittedSeries: number } {
  if (buckets.length <= maxPoints) {
    return { buckets: [...buckets], bucketMs, omittedSeries: 0 };
  }
  const series = new Set(buckets.map(seriesKey));
  if (series.size >= maxPoints) {
    const groups = new Map<string, KvCacheEngineSample>();
    const first = Math.min(...buckets.map((row) => row.timestamp));
    for (const row of buckets) mergeInto(groups, seriesKey(row), row, first);
    const kept = [...groups.values()].sort((a, b) => b.requestedTokens - a.requestedTokens).slice(0, maxPoints);
    const span = Math.max(...buckets.map((row) => row.timestamp)) - first + bucketMs;
    return { buckets: finish(new Map(kept.map((row) => [seriesKey(row), row]))), bucketMs: span, omittedSeries: series.size - kept.length };
  }
  for (let factor = Math.ceil(buckets.length / maxPoints); ; factor = Math.max(factor + 1, Math.ceil(factor * 1.25))) {
    const width = bucketMs * factor;
    const groups = new Map<string, KvCacheEngineSample>();
    for (const row of buckets) {
      const start = Math.floor(row.timestamp / width) * width;
      mergeInto(groups, JSON.stringify([row.engineId, row.modelName, start]), row, start);
    }
    if (groups.size <= maxPoints) {
      return { buckets: finish(groups), bucketMs: width, omittedSeries: 0 };
    }
  }
}

function dropOldestTimestamp(samples: KvCacheEngineSample[]): KvCacheEngineSample[] {
  const oldest = samples.reduce((min, row) => Math.min(min, row.timestamp), Infinity);
  const newer = samples.filter((row) => row.timestamp > oldest);
  return newer.length > 0 ? newer : samples.slice(-SAMPLES_LIMIT);
}

@Injectable()
export class KvCacheSamplesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KvCacheSamplesService.name);
  private readonly tracker = new CounterDeltaTracker();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(@Inject('STORAGE_CLIENT') private readonly storage: StoragePort) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.flush(), SAMPLES_FLUSH_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush(Date.now(), true);
  }

  observe(observation: CounterObservation, nowMs: number): boolean {
    return this.tracker.observe(observation, nowMs);
  }

  resetBaselines(engineId: string): void {
    this.tracker.forgetBaselines(engineId);
  }

  forgetEngine(engineId: string): void {
    this.tracker.forgetEngine(engineId);
  }

  settled(): Promise<void> {
    return this.flushing;
  }

  async deleteEngine(engineId: string): Promise<void> {
    this.forgetEngine(engineId);
    await this.flushing;
    await this.storage.deleteKvCacheEngineSamples(engineId);
  }

  flush(nowMs: number = Date.now(), includeOpen = false): Promise<void> {
    const rows = this.tracker.drain(nowMs, includeOpen);
    if (rows.length === 0) return this.flushing;
    const write = this.flushing.then(() => this.write(rows));
    this.flushing = write;
    return write;
  }

  private async write(rows: KvCacheEngineSample[]): Promise<void> {
    try {
      await this.storage.saveKvCacheEngineSamples(rows);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Could not save ${rows.length} KV cache samples: ${message}`);
    }
  }

  async getSamples(
    connectionId: string,
    query: { from: number; to: number; engineId?: string; model?: string; points?: number },
  ): Promise<KvCacheSamplesResponse> {
    const filter = {
      connectionId,
      from: Math.max(query.from, query.to - SAMPLES_MAX_RANGE_MS),
      to: query.to,
      engineId: query.engineId,
      modelName: query.model,
    };
    const bucketMs = chartBucketMs(filter.from, filter.to, query.points);
    const [fetched, totals] = await Promise.all([
      this.storage.getKvCacheEngineSamples({ ...filter, limit: SAMPLES_LIMIT + 1, bucketMs }),
      this.storage.getKvCacheSampleTotals(filter),
    ]);
    const truncated = fetched.length > SAMPLES_LIMIT;
    const rows = truncated ? dropOldestTimestamp(fetched) : fetched;
    return { buckets: mergeBuckets(rows), rangeHitRate: hitRate(totals.requestedTokens, totals.hitTokens), truncated, bucketMs };
  }
}
