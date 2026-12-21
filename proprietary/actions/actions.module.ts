import { Module } from '@nestjs/common';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { StorageModule } from '@app/storage/storage.module';
import { ActivityModule } from '@app/activity/activity.module';
import { HealthModule } from '@app/health/health.module';
import { ConfigHazardService } from '@app/monitor/config-hazard.service';
import { AnomalyModule } from '../anomaly-detection/anomaly.module';
import { AnomalyService } from '../anomaly-detection/anomaly.service';
import { ACTION_KINDS_REGISTRY, type ActionKindHandler } from './action-kind';
import { ActionSupportReader } from './action-support';
import { ActionsService } from './actions.service';
import { ActionsController } from './actions.controller';
import { ActionRunnerService } from './action-runner.service';
import { ActionProposerService } from './action-proposer.service';
import { MigrationCancelKind } from './kinds/migration-cancel.kind';
import { ConfigSetKind } from './kinds/config-set.kind';
import { NodeForgetKind } from './kinds/node-forget.kind';
import { ConfigTuneKind } from './kinds/config-tune.kind';
import { SlotStateResetKind } from './kinds/slot-state-reset.kind';
import { PrimaryDemoteKind } from './kinds/primary-demote.kind';
import { BgsaveRetryKind } from './kinds/bgsave-retry.kind';

@Module({
  imports: [StorageModule, ActivityModule, HealthModule, AnomalyModule],
  controllers: [ActionsController],
  providers: [
    ActionSupportReader,
    {
      provide: ACTION_KINDS_REGISTRY,
      useFactory: (
        anomaly: AnomalyService,
        storage: StoragePort,
        support: ActionSupportReader,
        hazards: ConfigHazardService,
      ): ActionKindHandler[] => [
        new MigrationCancelKind({ cluster: anomaly, storage, support }),
        new ConfigSetKind({ cluster: anomaly, hazards, support, storage }),
        new NodeForgetKind({ cluster: anomaly, support }),
        new ConfigTuneKind({ cluster: anomaly, findings: anomaly, support, storage }),
        new SlotStateResetKind({ cluster: anomaly, support }),
        new PrimaryDemoteKind({ cluster: anomaly, support }),
        new BgsaveRetryKind({ cluster: anomaly, support, storage }),
      ],
      inject: [AnomalyService, 'STORAGE_CLIENT', ActionSupportReader, ConfigHazardService],
    },
    ActionsService,
    ActionRunnerService,
    ActionProposerService,
  ],
  exports: [ActionsService],
})
export class ActionsModule {}
