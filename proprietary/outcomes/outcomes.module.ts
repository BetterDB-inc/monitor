import { Module } from '@nestjs/common';
import { StorageModule } from '@app/storage/storage.module';
import { ConnectionsModule } from '@app/connections/connections.module';
import { LicenseModule } from '@proprietary/licenses/license.module';
import { OutcomesController } from './outcomes.controller';
import { OutcomesService } from './outcomes.service';
import { OUTCOME_SOURCES, type OutcomeSource } from './outcome-source';
import { PlacementOutcomeSource } from './sources/placement-outcome.source';
import { CacheProposalOutcomeSource } from './sources/cache-proposal-outcome.source';
import { BulkDeleteOutcomeSource } from './sources/bulk-delete-outcome.source';
import { ActionOutcomeSource } from './sources/action-outcome.source';
import { ScaleRecommendationOutcomeSource } from './sources/scale-recommendation-outcome.source';

const SOURCE_CLASSES = [
  PlacementOutcomeSource,
  CacheProposalOutcomeSource,
  BulkDeleteOutcomeSource,
  ActionOutcomeSource,
  ScaleRecommendationOutcomeSource,
];

@Module({
  imports: [StorageModule, ConnectionsModule, LicenseModule],
  controllers: [OutcomesController],
  providers: [
    ...SOURCE_CLASSES,
    {
      provide: OUTCOME_SOURCES,
      useFactory: (...sources: OutcomeSource[]) => sources,
      inject: SOURCE_CLASSES,
    },
    OutcomesService,
  ],
})
export class OutcomesModule {}
