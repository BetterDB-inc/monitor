import { Controller, Get, Logger, Param, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  Feature,
  type KvCacheFootprintSnapshot,
  type KvCacheSamplesResponse,
  type KvCacheStatus,
} from '@betterdb/shared';
import { LicenseGuard } from '@proprietary/licenses';
import { RequiresFeature } from '@proprietary/licenses/requires-feature.decorator';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import {
  DAY_MS,
  type SamplingInfo,
  ValidateInstanceIdPipe,
  downsampleEvenly,
  evenSampling,
  mapMcpError,
  optionalString,
  parseMaxPoints,
  resolveTimeRange,
} from '@app/mcp/mcp-helpers';
import { KvCacheSamplesService, rebucketSamples } from './kv-cache-samples.service';
import { KvCacheStatusService } from './kv-cache-status.service';

export const MCP_KV_CACHE_DEFAULT_LOOKBACK_MS = DAY_MS;
/** Matches SAMPLES_MAX_RANGE_MS (31 d) in kv-cache-samples.service.ts. */
export const MCP_KV_CACHE_MAX_SPAN_MS = 31 * DAY_MS;
/** History routes read months of stored samples, so they get a tighter limit than plain status reads. */
const MAX_FILTER_LENGTH = 200;
const HISTORY_THROTTLE = { default: { limit: 30, ttl: 60000 } };

@Controller('mcp')
@UseGuards(AgentTokenGuard, LicenseGuard)
@RequiresFeature(Feature.KV_CACHE_MONITORING)
export class McpKvCacheController {
  private readonly logger = new Logger(McpKvCacheController.name);

  constructor(
    private readonly status: KvCacheStatusService,
    private readonly samples: KvCacheSamplesService,
    private readonly registry: ConnectionRegistry,
  ) {}

  @Get('instance/:id/kv-cache/status')
  async getStatus(@Param('id', ValidateInstanceIdPipe) id: string): Promise<KvCacheStatus> {
    try {
      this.registry.get(id);
      // Engines come from toPublicEngine: auth header dropped, credentials and query values masked.
      return await this.status.getStatus(id);
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get KV cache status');
    }
  }

  /**
   * Buckets per engine and per model, merged until at most `maxPoints` remain
   * across all series. Counters are summed and the hit rate recomputed per
   * merged bucket, so no bucket and no short drop is discarded.
   */
  @Get('instance/:id/kv-cache/hit-rate')
  @Throttle(HISTORY_THROTTLE)
  async getHitRate(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
    @Query('engineId') engineId?: string,
    @Query('model') model?: string,
    @Query('maxPoints') maxPoints?: string,
  ): Promise<KvCacheSamplesResponse & { sampling: SamplingInfo }> {
    const budget = parseMaxPoints(maxPoints);
    const range = resolveTimeRange(startTime, endTime, MCP_KV_CACHE_DEFAULT_LOOKBACK_MS, MCP_KV_CACHE_MAX_SPAN_MS);
    const engine = optionalString('engineId', engineId, MAX_FILTER_LENGTH);
    const modelFilter = optionalString('model', model, MAX_FILTER_LENGTH);
    try {
      this.registry.get(id);
      const response = await this.samples.getSamples(id, {
        ...range,
        engineId: engine,
        model: modelFilter,
        points: budget,
      });
      const merged = rebucketSamples(response.buckets, response.bucketMs, budget);
      const sampling: SamplingInfo = {
        originalPoints: response.buckets.length,
        returnedPoints: merged.buckets.length,
        maxPoints: budget,
        method: merged.buckets.length === response.buckets.length ? 'none' : 'rebucketed',
      };
      if (merged.omittedSeries > 0) {
        sampling.omittedSeries = merged.omittedSeries;
      }
      return { ...response, buckets: merged.buckets, bucketMs: merged.bucketMs, sampling };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get KV cache hit rate');
    }
  }

  @Get('instance/:id/kv-cache/footprint-history')
  @Throttle(HISTORY_THROTTLE)
  async getFootprintHistory(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
    @Query('maxPoints') maxPoints?: string,
  ): Promise<{ snapshots: KvCacheFootprintSnapshot[]; sampling: SamplingInfo }> {
    const budget = parseMaxPoints(maxPoints);
    const range = resolveTimeRange(startTime, endTime, MCP_KV_CACHE_DEFAULT_LOOKBACK_MS, MCP_KV_CACHE_MAX_SPAN_MS);
    try {
      this.registry.get(id);
      const snapshots = await this.status.getFootprintHistory(id, range.from, range.to);
      const sampled = downsampleEvenly(snapshots, budget);
      return { snapshots: sampled, sampling: evenSampling(snapshots.length, sampled.length, budget) };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get KV cache footprint history');
    }
  }
}
