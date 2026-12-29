import { Module } from '@nestjs/common';
import { ConnectionsModule } from '../connections/connections.module';
import { StorageModule } from '../storage/storage.module';
import { ClusterModule } from '../cluster/cluster.module';
import { DiscoveryReaderService } from './discovery-reader.service';
import { AiKeyRouter } from './ai-key-router.service';
import { AiObservabilityService } from './ai-observability.service';
import { AiObservabilityController } from './ai-observability.controller';
import { OtelIngestService } from './otel-ingest.service';
import { OtelIngestController } from './otel-ingest.controller';
import { TraceCorrelationService } from './trace-correlation.service';

@Module({
  imports: [ConnectionsModule, StorageModule, ClusterModule],
  controllers: [AiObservabilityController, OtelIngestController],
  providers: [
    AiKeyRouter,
    DiscoveryReaderService,
    AiObservabilityService,
    OtelIngestService,
    TraceCorrelationService,
  ],
  exports: [DiscoveryReaderService, AiObservabilityService, TraceCorrelationService],
})
export class AiObservabilityModule {}
