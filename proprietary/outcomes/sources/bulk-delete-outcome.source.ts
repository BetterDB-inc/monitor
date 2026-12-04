import { Inject, Injectable } from '@nestjs/common';
import { Feature, OUTCOME_SOURCE_CAP } from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import type { OutcomeSource, OutcomeSourceRead } from '../outcome-source';
import { bulkDeleteOutcomeOf } from './bulk-delete-outcome.mapper';

@Injectable()
export class BulkDeleteOutcomeSource implements OutcomeSource {
  readonly source = 'bulk_delete' as const;
  readonly feature = Feature.BULK_DELETE;

  constructor(@Inject('STORAGE_CLIENT') private readonly storage: StoragePort) {}

  async read(connectionId: string, from: number, to: number): Promise<OutcomeSourceRead> {
    const audits = await this.storage.getBulkDeleteAudits({
      connectionId,
      startTime: from,
      endTime: to,
      limit: OUTCOME_SOURCE_CAP + 1,
    });
    return {
      records: audits.slice(0, OUTCOME_SOURCE_CAP).map(bulkDeleteOutcomeOf),
      truncated: audits.length > OUTCOME_SOURCE_CAP,
    };
  }
}
