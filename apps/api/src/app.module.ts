import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ConfigModule } from './config/config.module';
import { ConnectionsModule } from './connections/connections.module';
import { ExternalMetricsModule } from './external-metrics/external-metrics.module';
import { FleetModule } from './fleet/fleet.module';
import { HealthModule } from './health/health.module';
import { MetricsModule } from './metrics/metrics.module';
import { AuditModule } from './audit/audit.module';
import { ClientAnalyticsModule } from './client-analytics/client-analytics.module';
import { SlowLogAnalyticsModule } from './slowlog-analytics/slowlog-analytics.module';
import { CommandLogAnalyticsModule } from './commandlog-analytics/commandlog-analytics.module';
import { LogCaptureModule } from './log-capture/log-capture.module';
import { LatencyAnalyticsModule } from './latency-analytics/latency-analytics.module';
import { MemoryAnalyticsModule } from './memory-analytics/memory-analytics.module';
import { PrometheusModule } from './prometheus/prometheus.module';
import { OtelTelemetryModule } from './otel-telemetry/otel-telemetry.module';
import { OtelEventsModule } from './otel-telemetry/otel-events.module';
import { SettingsModule } from './settings/settings.module';
import { RetentionModule } from './retention/retention.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { TelemetryModule } from './telemetry/telemetry.module';
import { VectorSearchModule } from './vector-search/vector-search.module';
import { AiObservabilityModule } from './ai-observability/ai-observability.module';
import { MigrationModule } from './migration/migration.module';
import { WorkspaceAuthModule } from './auth/workspace-auth.module';
import { McpModule } from './mcp/mcp.module';
import { MetricForecastingModule } from './metric-forecasting/metric-forecasting.module';
import { ScalingReadinessModule } from './scaling-readiness/scaling-readiness.module';
import { SessionExplorerModule } from './session-explorer/session-explorer.module';
import { InferenceLatencyModule } from './inference-latency/inference-latency.module';
import { CliModule } from './cli/cli.module';
import { PosthogProxyModule } from './posthog-proxy/posthog-proxy.module';
import { SystemModule } from './system/system.module';
import { MonitorModule } from './monitor/monitor.module';
import { isCloudMode } from './common/utils/cloud-mode';
import { isTrueFlag } from './config/env-normalize';
import { requireCloudAuth } from './common/utils/cloud-auth-loader';
import { CveModule } from './cve/cve.module';
import { ActivityModule } from './activity/activity.module';

let AiModule: any = null;
let LicenseModule: any = null;
let KeyAnalyticsModule: any = null;
let BulkDeleteModule: any = null;
let AnomalyModule: any = null;
let LatencyRegressionModule: any = null;
let WebhookProModule: any = null;
let InferenceLatencyProModule: any = null;
let ScalingReadinessProModule: any = null;
let KvCacheModule: any = null;
let CacheProposalsModule: any = null;
let ActionsModule: any = null;
let MemoryProposalsModule: any = null;
let AgentModule: any = null;
let SelfHostedAgentModule: any = null;
let DataRetentionModule: any = null;
let CacheSimulatorModule: any = null;
let OutcomesModule: any = null;
let ScaleRecommendationModule: any = null;

try {
  // Use relative path for runtime resolution (tsconfig paths only work at compile time)
  const module = require('../../../proprietary/ai/ai.module');
  AiModule = module.AiModule;
  console.log('[AI] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const licenseModule = require('../../../proprietary/licenses/license.module');
  LicenseModule = licenseModule.LicenseModule;
  console.log('[License] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const keyAnalyticsModule = require('../../../proprietary/key-analytics/key-analytics.module');
  KeyAnalyticsModule = keyAnalyticsModule.KeyAnalyticsModule;
  console.log('[KeyAnalytics] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const bulkDeleteModule = require('../../../proprietary/bulk-delete/bulk-delete.module');
  BulkDeleteModule = bulkDeleteModule.BulkDeleteModule;
  console.log('[BulkDelete] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const anomalyModule = require('../../../proprietary/anomaly-detection/anomaly.module');
  AnomalyModule = anomalyModule.AnomalyModule;
  console.log('[AnomalyDetection] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const latencyRegressionModule = require('../../../proprietary/latency-regression/latency-regression.module');
  LatencyRegressionModule = latencyRegressionModule.LatencyRegressionModule;
  console.log('[LatencyRegression] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const webhookProModule = require('../../../proprietary/webhook-pro');
  WebhookProModule = webhookProModule.WebhookProModule;
  console.log('[WebhookPro] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const inferenceLatencyProModule = require('../../../proprietary/inference-latency-pro/inference-latency-pro.module');
  InferenceLatencyProModule = inferenceLatencyProModule.InferenceLatencyProModule;
  console.log('[InferenceLatencyPro] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const scalingReadinessProModule = require('../../../proprietary/scaling-readiness-pro/scaling-readiness-pro.module');
  ScalingReadinessProModule = scalingReadinessProModule.ScalingReadinessProModule;
  console.log('[ScalingReadinessPro] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const kvCacheModule = require('../../../proprietary/kv-cache/kv-cache.module');
  KvCacheModule = kvCacheModule.KvCacheModule;
  console.log('[KvCache] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const cacheProposalsModule = require('../../../proprietary/cache-proposals/cache-proposals.module');
  CacheProposalsModule = cacheProposalsModule.CacheProposalsModule;
  console.log('[CacheProposals] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const actionsModule = require('../../../proprietary/actions/actions.module');
  ActionsModule = actionsModule.ActionsModule;
  console.log('[Actions] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const memoryProposalsModule = require('../../../proprietary/memory-proposals/memory-proposals.module');
  MemoryProposalsModule = memoryProposalsModule.MemoryProposalsModule;
  console.log('[MemoryProposals] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const cacheSimulatorModule = require('../../../proprietary/cache-simulator/cache-simulator.module');
  CacheSimulatorModule = cacheSimulatorModule.CacheSimulatorModule;
  console.log('[CacheSimulator] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const outcomesModule = require('../../../proprietary/outcomes/outcomes.module');
  OutcomesModule = outcomesModule.OutcomesModule;
  console.log('[Outcomes] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

try {
  const scaleRecommendationModule = require('../../../proprietary/scale-recommendation/scale-recommendation.module');
  ScaleRecommendationModule = scaleRecommendationModule.ScaleRecommendationModule;
  console.log('[ScaleRecommendation] Proprietary module loaded');
} catch {
  // Proprietary module not available
}

// Self-hosted agent connections: mirror the cloud AgentModule capability without the
// cloud-only AgentTokensController (PersonalTokensController mints agent tokens in
// self-hosted). Gated on workspace-enabled self-hosted: never in cloud (the cloud
// AgentModule provides AgentGateway there, and double-providing would conflict), and
// not under WORKSPACE_DISABLED (which has no PersonalTokensController to mint tokens,
// so the gateway would accept upgrades no token could ever satisfy).
const selfHostedAgentEnabled = !isCloudMode() && !isTrueFlag(process.env.WORKSPACE_DISABLED);
if (selfHostedAgentEnabled) {
  // Unlike the proprietary `require`s below, this module ships in apps/api/src and is
  // always present — MODULE_NOT_FOUND is not a real outcome. A throw here means the
  // module's import-time body failed (e.g. resolveAuthSecret doing filesystem work),
  // so log it rather than silently booting with agent connections off.
  try {
    const selfHostedAgent = require('./agent/self-hosted-agent.module');
    SelfHostedAgentModule = selfHostedAgent.SelfHostedAgentModule;
    console.log('[Agent] Self-hosted agent module loaded');
  } catch (error) {
    console.warn('[Agent] Failed to load self-hosted agent module:', error);
  }
}

if (isCloudMode()) {
  try {
    const agentModule = require('../../../proprietary/agent/agent.module');
    AgentModule = agentModule.AgentModule;
    console.log('[Agent] Proprietary module loaded');
  } catch {
    // Proprietary module not available
  }

  try {
    const dataRetentionModule = require('../../../proprietary/data-retention/data-retention.module');
    DataRetentionModule = dataRetentionModule.DataRetentionModule;
    console.log('[DataRetention] Proprietary module loaded');
  } catch {
    // Proprietary module not available
  }
}

// Cloud auth module - uses proprietary implementation in cloud mode
let CloudAuthModuleToUse: any = WorkspaceAuthModule.forRoot();
if (isCloudMode()) {
  const proprietaryCloudAuth = requireCloudAuth(() =>
    require('../../../proprietary/cloud-auth/cloud-auth.module'),
  );
  CloudAuthModuleToUse = proprietaryCloudAuth.ProprietaryCloudAuthModule;
  console.log('[CloudAuth] Proprietary module loaded');
}

const baseImports = [
  ConfigModule,
  ThrottlerModule.forRoot([
    {
      ttl: 60000, // 60 seconds
      limit: 10000, // Very high default - endpoint-specific limits provide actual rate limiting
    },
  ]),
  CloudAuthModuleToUse, // Cloud auth (no-op for self-hosted, proprietary for cloud)
  ConnectionsModule, // Must come early - provides ConnectionRegistry globally
  ExternalMetricsModule,
  FleetModule,
  HealthModule,
  MetricsModule,
  AuditModule,
  ClientAnalyticsModule,
  SlowLogAnalyticsModule,
  CommandLogAnalyticsModule,
  LogCaptureModule,
  LatencyAnalyticsModule,
  MemoryAnalyticsModule,
  PrometheusModule,
  OtelTelemetryModule,
  OtelEventsModule,
  SettingsModule,
  RetentionModule,
  WebhooksModule,
  McpModule,
  VectorSearchModule,
  AiObservabilityModule,
  MigrationModule,
  MetricForecastingModule,
  ScalingReadinessModule,
  SessionExplorerModule,
  InferenceLatencyModule,
  CliModule,
  PosthogProxyModule,
  SystemModule,
  MonitorModule,
  CveModule,
  ActivityModule,
];

const proprietaryImports = [
  LicenseModule,
  KeyAnalyticsModule,
  BulkDeleteModule,
  AnomalyModule,
  LatencyRegressionModule,
  WebhookProModule,
  InferenceLatencyProModule,
  ScalingReadinessProModule,
  KvCacheModule,
  CacheProposalsModule,
  ActionsModule,
  MemoryProposalsModule,
  AiModule,
  AgentModule,
  SelfHostedAgentModule,
  DataRetentionModule,
  CacheSimulatorModule,
  OutcomesModule,
  ScaleRecommendationModule,
].filter(Boolean);

@Module({
  imports: [...baseImports, ...proprietaryImports, TelemetryModule],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
