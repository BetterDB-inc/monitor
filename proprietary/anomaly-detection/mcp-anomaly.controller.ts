import {
  BadRequestException,
  Controller,
  Get,
  Logger,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { LicenseGuard, RequiresFeature, Feature } from '@proprietary/licenses';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { ValidateInstanceIdPipe, mapMcpError, safeLimit, safeParseInt } from '@app/mcp/mcp-helpers';
import { AnomalyService } from './anomaly.service';
import { PlacementService } from '../placement/placement.service';
import { PlacementRunnerService } from '../placement/placement-runner.service';
import { type RebalanceRunView } from './slot-rebalance-run';
import { DISAGREEMENT_LIST_LIMIT, withDisputedShardsOnly } from './topology-disagreements';
import { capDivergenceReport } from './topology-divergence-report';
import { MetricType } from './types';

const DIVERGENCE_ENTRY_LIMIT = 50;
const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const DIVERGENCE_SERIES_LOOKBACK_MS = 60 * 60 * 1000;
const METRIC_TYPE_VALUES = new Set<string>(Object.values(MetricType));
const SHARD_LISTINGS = ['disputed', 'all'];

@Controller('mcp')
@UseGuards(AgentTokenGuard, LicenseGuard)
@RequiresFeature(Feature.ANOMALY_DETECTION)
export class McpAnomalyController {
  private readonly logger = new Logger(McpAnomalyController.name);

  constructor(
    private readonly anomalyService: AnomalyService,
    private readonly registry: ConnectionRegistry,
    private readonly placement: PlacementService,
    private readonly runner: PlacementRunnerService,
  ) {}

  @Get('instance/:id/history/anomalies')
  async getAnomalies(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('limit') limit?: string,
    @Query('metricType') metricType?: string,
    @Query('startTime') startTime?: string,
  ) {
    const hasMetricType = metricType !== undefined && metricType !== '';
    if (hasMetricType === true && METRIC_TYPE_VALUES.has(metricType) === false) {
      throw new BadRequestException(`Unknown metricType: ${metricType}`);
    }
    try {
      return await this.anomalyService.getRecentAnomalies(
        safeParseInt(startTime, Date.now() - DEFAULT_LOOKBACK_MS),
        undefined,
        undefined,
        hasMetricType === true ? (metricType as MetricType) : undefined,
        safeLimit(limit, 100),
        id,
      );
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get anomalies');
    }
  }

  @Get('instance/:id/history/incidents')
  async getIncidents(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('limit') limit?: string,
    @Query('startTime') startTime?: string,
  ) {
    try {
      return await this.anomalyService.getIncidentTimelines(
        id,
        safeParseInt(startTime, Date.now() - DEFAULT_LOOKBACK_MS),
        undefined,
        safeLimit(limit, 20),
      );
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get incident timelines');
    }
  }

  @Get('instance/:id/anomalies/retry-amplification')
  getRetryAmplification(@Param('id', ValidateInstanceIdPipe) id: string) {
    try {
      this.registry.get(id);
      return this.anomalyService.getRetryAmplificationStatus(id);
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get retry amplification status');
    }
  }

  @Get('instance/:id/anomalies/hot-shards')
  async getHotShards(@Param('id', ValidateInstanceIdPipe) id: string) {
    try {
      this.registry.get(id);
      const shards = this.anomalyService.getHotShards(id);
      return await this.placement.withPlacementBlocker(id, shards);
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get hot shards');
    }
  }

  @Get('instance/:id/anomalies/slot-rebalance')
  async getRebalanceRuns(
    @Param('id', ValidateInstanceIdPipe) id: string,
  ): Promise<RebalanceRunView[]> {
    try {
      this.registry.get(id);
      const runs = await this.runner.runsSnapshot(id);
      // An agent token is not an admin session, so the email is never shared here.
      return runs.map((run) => ({ ...run, startedBy: { ...run.startedBy, email: null } }));
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get slot rebalance runs');
    }
  }

  @Get('instance/:id/anomalies/topology-divergence')
  getTopologyDivergence(@Param('id', ValidateInstanceIdPipe) id: string) {
    try {
      this.registry.get(id);
      return capDivergenceReport(
        this.anomalyService.getTopologyDivergence(id),
        DISAGREEMENT_LIST_LIMIT,
        DIVERGENCE_ENTRY_LIMIT,
      );
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get topology divergence');
    }
  }

  @Get('instance/:id/anomalies/topology-disagreements')
  getTopologyDisagreements(@Param('id', ValidateInstanceIdPipe) id: string, @Query('shards') shards?: string) {
    if (shards !== undefined && !SHARD_LISTINGS.includes(shards)) {
      throw new BadRequestException(`shards must be one of: ${SHARD_LISTINGS.join(', ')}`);
    }
    try {
      this.registry.get(id);
      const report = this.anomalyService.getTopologyDisagreements(id);
      if (shards === 'all') return report;
      const { fullCheck } = report;
      return {
        ...withDisputedShardsOnly(report),
        fullCheck: fullCheck.summary
          ? { ...fullCheck, summary: withDisputedShardsOnly(fullCheck.summary) }
          : fullCheck,
      };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get topology disagreements');
    }
  }

  @Get('instance/:id/history/replication-divergence')
  async getReplicationDivergence(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('limit') limit?: string,
    @Query('startTime') startTime?: string,
  ) {
    const now = Date.now();
    try {
      this.registry.get(id);
      const [replicas, events] = await Promise.all([
        this.anomalyService.getReplicationDivergenceHistory(
          id,
          safeParseInt(startTime, now - DIVERGENCE_SERIES_LOOKBACK_MS),
          now,
        ),
        this.anomalyService
          .getRecentAnomalies(
            safeParseInt(startTime, now - DEFAULT_LOOKBACK_MS),
            undefined,
            undefined,
            MetricType.REPLICATION_DIVERGENCE,
            safeLimit(limit, 100),
            id,
          )
          .catch((error) => {
            this.logger.warn(
              `Failed to read divergence events: ${error instanceof Error ? error.message : String(error)}`,
            );
            return null;
          }),
      ]);
      return events ? { replicas, events } : { replicas, events: [], eventsUnavailable: true };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get replication divergence');
    }
  }
}
