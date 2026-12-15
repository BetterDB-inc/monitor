import { BadRequestException, Controller, Get, Logger, Param, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { KEY_ANALYTICS_FETCH_CAP, type KeyPatternSnapshot } from '@betterdb/shared';
import { LicenseGuard } from '@proprietary/licenses';
import { RequiresFeature } from '@proprietary/licenses/requires-feature.decorator';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import {
  DAY_MS,
  ValidateInstanceIdPipe,
  downsampleEvenly,
  evenSampling,
  mapMcpError,
  parseMaxPoints,
  parseOptionalDbIndex,
  resolveTimeRange,
  isBlank,
  optionalPattern,
  safeLimit,
  safeParseInt,
} from '@app/mcp/mcp-helpers';
import { KeyAnalyticsService } from './key-analytics.service';

export const MCP_PATTERN_TREND_DEFAULT_LOOKBACK_MS = 7 * DAY_MS;
export const MCP_PATTERN_TREND_MAX_SPAN_MS = 90 * DAY_MS;

/**
 * Optional [startTime, endTime] filter for the summary and pattern routes.
 * With neither bound the query stays open-ended. Bounds are validated (400 on
 * garbage or an inverted range) but the span is not capped: these routes read
 * one snapshot, so a wide filter costs nothing, and the REST twin accepts it.
 */
function optionalTimeRange(
  startTime: string | undefined,
  endTime: string | undefined,
): { from: number | undefined; to: number | undefined } {
  if (isBlank(startTime) && isBlank(endTime)) {
    return { from: undefined, to: undefined };
  }
  const range = resolveTimeRange(startTime, endTime, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  return {
    from: isBlank(startTime) ? undefined : range.from,
    to: isBlank(endTime) ? undefined : range.to,
  };
}

@Controller('mcp')
@UseGuards(AgentTokenGuard, LicenseGuard)
@RequiresFeature('keyAnalytics')
export class McpKeyAnalyticsController {
  private readonly logger = new Logger(McpKeyAnalyticsController.name);

  constructor(
    private readonly keyAnalytics: KeyAnalyticsService,
    private readonly registry: ConnectionRegistry,
  ) {}

  @Get('instance/:id/largest-keys')
  async getLargestKeys(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('limit') limit?: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
  ) {
    const entries = await this.keyAnalytics.getLargestKeys({
      connectionId: id,
      limit: safeLimit(limit, 50),
      startTime: safeParseInt(startTime),
      endTime: safeParseInt(endTime),
      latest: true,
    });
    return { entries };
  }

  /**
   * Keyspace summary (totals, hot/cold/stale counts, per-pattern breakdown) plus the logical
   * databases that have stored analytics. summary is null for a cluster
   * member whose analytics are collected on its seed connection.
   */
  @Get('instance/:id/key-analytics/summary')
  async getSummary(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
    @Query('db') db?: string,
  ) {
    const dbIndex = parseOptionalDbIndex(db);
    const range = optionalTimeRange(startTime, endTime);
    try {
      this.registry.get(id);
      const [summary, databases] = await Promise.all([
        this.keyAnalytics.getSummary(range.from, range.to, id, dbIndex),
        this.keyAnalytics.getDatabases(id),
      ]);
      return { summary, databases };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get key analytics summary');
    }
  }

  /**
   * Latest snapshot per logical database only, ranked by key count across all
   * of them, then cut to `limit` (max 500). Each db is read in two steps: the
   * newest snapshot timestamp (one row), then every row of that snapshot. A
   * single capped query would sort by timestamp, db and pattern name and so
   * rank an alphabetical page instead of the whole snapshot.
   */
  @Get('instance/:id/key-analytics/patterns')
  async getPatterns(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('pattern') pattern?: string,
    @Query('db') db?: string,
    @Query('limit') limit?: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
  ) {
    const resolvedPattern = optionalPattern(pattern);
    const dbIndex = parseOptionalDbIndex(db);
    const total = safeLimit(limit, 50, 500);
    const range = optionalTimeRange(startTime, endTime);
    try {
      this.registry.get(id);
      const dbs = dbIndex === undefined ? await this.keyAnalytics.getDatabases(id) : [dbIndex];
      const perDb = await Promise.all(
        dbs.map((dbNumber) => this.latestSnapshot(id, dbNumber, resolvedPattern, range)),
      );
      const snapshotTimestamps: Record<number, number> = {};
      const rows: KeyPatternSnapshot[] = [];
      perDb.forEach((snapshot, i) => {
        if (snapshot !== null) {
          snapshotTimestamps[dbs[i]] = snapshot.timestamp;
          rows.push(...snapshot.rows);
        }
      });
      const patterns = rows
        .sort((a, b) => {
          return (
            Number(b.keyCount) - Number(a.keyCount) ||
            (a.db ?? 0) - (b.db ?? 0) ||
            (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0)
          );
        })
        .slice(0, total);
      return { patterns, totalPatterns: rows.length, snapshotTimestamps };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get key patterns');
    }
  }

  private async latestSnapshot(
    connectionId: string,
    db: number,
    pattern: string | undefined,
    range: { from: number | undefined; to: number | undefined },
  ): Promise<{ timestamp: number; rows: KeyPatternSnapshot[] } | null> {
    const newest = await this.keyAnalytics.getPatternSnapshots({
      connectionId,
      db,
      pattern,
      startTime: range.from,
      endTime: range.to,
      limit: 1,
    });
    if (newest.length === 0) {
      return null;
    }
    const timestamp = newest[0].timestamp;
    const rows = await this.keyAnalytics.getPatternSnapshots({
      connectionId,
      db,
      pattern,
      startTime: timestamp,
      endTime: timestamp,
      limit: KEY_ANALYTICS_FETCH_CAP,
    });
    return { timestamp, rows };
  }

  @Get('instance/:id/key-analytics/patterns/trend')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getPatternTrend(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('pattern') pattern?: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
    @Query('db') db?: string,
    @Query('maxPoints') maxPoints?: string,
  ) {
    const resolvedPattern = optionalPattern(pattern);
    if (resolvedPattern === undefined) {
      throw new BadRequestException('pattern is required');
    }
    const budget = parseMaxPoints(maxPoints);
    const range = resolveTimeRange(startTime, endTime, MCP_PATTERN_TREND_DEFAULT_LOOKBACK_MS, MCP_PATTERN_TREND_MAX_SPAN_MS);
    const dbIndex = parseOptionalDbIndex(db);
    try {
      this.registry.get(id);
      const all = await this.keyAnalytics.getPatternTrends(resolvedPattern, range.from, range.to, id, dbIndex);
      // Trend rows are already summed per timestamp, so they form a single series.
      const points = downsampleEvenly(all, budget);
      return {
        pattern: resolvedPattern,
        startTime: range.from,
        endTime: range.to,
        points,
        sampling: evenSampling(all.length, points.length, budget),
      };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get key pattern trend');
    }
  }
}
