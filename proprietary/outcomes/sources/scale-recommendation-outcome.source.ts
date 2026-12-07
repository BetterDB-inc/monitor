import { Inject, Injectable, Optional } from '@nestjs/common';
import { Feature, OUTCOME_SOURCE_CAP, type OutcomeRecord } from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { OutcomeSource, OutcomeSourceRead } from '../outcome-source';
import { scaleRecommendationOutcomeOf } from './scale-recommendation-outcome.mapper';

@Injectable()
export class ScaleRecommendationOutcomeSource implements OutcomeSource {
  readonly source = 'scale_recommendation' as const;
  readonly feature = Feature.SCALING_RECOMMENDATION;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    @Optional() private readonly registry?: ConnectionRegistry,
  ) {}

  // Recommendations are kept under the cluster id, the seed connection's id.
  storedUnder(connectionId: string): string {
    return this.registry?.getConfig(connectionId)?.membership?.seedId ?? connectionId;
  }

  async read(connectionId: string, from: number, to: number): Promise<OutcomeSourceRead> {
    const rows = await this.storage.listScaleRecommendations({
      clusterId: this.storedUnder(connectionId),
      statuses: ['acted_on'],
      actedOnFrom: from,
      actedOnTo: to,
      limit: OUTCOME_SOURCE_CAP + 1,
    });
    const records = rows
      .slice(0, OUTCOME_SOURCE_CAP)
      .flatMap((row): OutcomeRecord[] => {
        const record = scaleRecommendationOutcomeOf(row);
        return record ? [record] : [];
      });
    return { records, truncated: rows.length > OUTCOME_SOURCE_CAP };
  }
}
