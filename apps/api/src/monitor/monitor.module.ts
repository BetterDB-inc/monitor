import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { ClusterModule } from '../cluster/cluster.module';
import { ConnectionsModule } from '../connections/connections.module';
import { StorageModule } from '../storage/storage.module';
import { TopologyModule } from '../topology/topology.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { AclChecker } from './acl-checker';
import { CaptureSessionReconciler } from './capture-session-reconciler';
import { CaptureScheduler } from './capture-scheduler';
import { CaptureTriggerRegistry } from './capture-trigger-registry';
import { CrossReferenceEngine } from './cross-reference.engine';
import { HealthGateService } from './health-gate.service';
import { MonitorCaptureService } from './monitor-capture.service';
import { MonitorSupportProbe } from './monitor-support-probe';
import { MonitorController } from './monitor.controller';
import { PreflightService } from './preflight.service';
import { TailGateway } from './tail.gateway';

@Module({
  imports: [
    ClusterModule,
    ConnectionsModule,
    StorageModule,
    TopologyModule,
    WebhooksModule,
    ScheduleModule.forRoot(),
  ],
  controllers: [MonitorController],
  providers: [
    AclChecker,
    CaptureScheduler,
    CaptureSessionReconciler,
    CaptureTriggerRegistry,
    CrossReferenceEngine,
    HealthGateService,
    MonitorCaptureService,
    MonitorSupportProbe,
    PreflightService,
    TailGateway,
  ],
  exports: [TailGateway, MonitorCaptureService, CrossReferenceEngine],
})
export class MonitorModule {}
