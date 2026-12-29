import { Logger, Module } from '@nestjs/common';
import { ANOMALY_SERVICE } from '@betterdb/shared';
import { AnomalyService } from './anomaly.service';
import { ANOMALY_EVENT_SINK } from './types';
import { AnomalyController } from './anomaly.controller';
import { McpAnomalyController } from './mcp-anomaly.controller';
import { PlacementService } from '../placement/placement.service';
import { PlacementRunnerService } from '../placement/placement-runner.service';
import { ActivityModule } from '@app/activity/activity.module';
import { McpPlacementController, PlacementController } from '../placement/placement.controller';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { createAgentTokenProviders } from '@app/common/guards/agent-token-providers';
import { StorageModule } from '@app/storage/storage.module';
import { PrometheusModule } from '@app/prometheus/prometheus.module';
import { SlowLogAnalyticsModule } from '@app/slowlog-analytics/slowlog-analytics.module';
import { CommandLogAnalyticsModule } from '@app/commandlog-analytics/commandlog-analytics.module';
import { ClusterModule } from '@app/cluster/cluster.module';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import {
  PodMemoryLimitService,
  podMemoryLimitSource,
} from '../actions/operators/pod-memory-limit';

const logger = new Logger('AnomalyModule');
const tokenProviders = createAgentTokenProviders(logger, () => {
  return require('../agent/agent-tokens.service');
});

@Module({
  imports: [
    StorageModule,
    PrometheusModule,
    SlowLogAnalyticsModule,
    CommandLogAnalyticsModule,
    ClusterModule,
    ActivityModule,
  ],
  controllers: [AnomalyController, McpAnomalyController, PlacementController, McpPlacementController],
  providers: [
    AnomalyService,
    PlacementRunnerService,
    PlacementService,
    AgentTokenGuard,
    ...tokenProviders,
    {
      // The memory limit of a node's pod, for the checks that divide by the node's limit.
      provide: PodMemoryLimitService,
      useFactory: (registry: ConnectionRegistry) => {
        const pods = new PodMemoryLimitService();
        registry.registerMemoryLimitSource(
          podMemoryLimitSource(pods, (id) => registry.getConfig(id)),
        );
        return pods;
      },
      inject: [ConnectionRegistry],
    },
    {
      provide: ANOMALY_SERVICE,
      useExisting: AnomalyService,
    },
    {
      provide: ANOMALY_EVENT_SINK,
      useExisting: AnomalyService,
    },
  ],
  exports: [AnomalyService, PlacementService, ANOMALY_SERVICE, ANOMALY_EVENT_SINK],
})
export class AnomalyModule {}
