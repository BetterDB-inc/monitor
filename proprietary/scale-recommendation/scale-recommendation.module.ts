import { Module } from '@nestjs/common';
import { StorageModule } from '@app/storage/storage.module';
import { ConnectionsModule } from '@app/connections/connections.module';
import { ClusterModule } from '@app/cluster/cluster.module';
import { AnomalyModule } from '../anomaly-detection/anomaly.module';
import { ScaleRecommendationController } from './scale-recommendation.controller';
import { ScaleRecommendationService } from './scale-recommendation.service';

@Module({
  imports: [StorageModule, ConnectionsModule, ClusterModule, AnomalyModule],
  controllers: [ScaleRecommendationController],
  providers: [ScaleRecommendationService],
  exports: [ScaleRecommendationService],
})
export class ScaleRecommendationModule {}
