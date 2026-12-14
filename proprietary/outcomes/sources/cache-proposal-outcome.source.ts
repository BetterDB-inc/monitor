import { Inject, Injectable } from '@nestjs/common';
import {
  Feature,
  OUTCOME_SOURCE_CAP,
  PROPOSAL_DEFAULT_EXPIRY_MS,
  type OutcomeRecord,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import type { OutcomeSource, OutcomeSourceRead } from '../outcome-source';
import { cacheProposalOutcomeOf } from './cache-proposal-outcome.mapper';

const PAGE_SIZE = 1000;

@Injectable()
export class CacheProposalOutcomeSource implements OutcomeSource {
  readonly source = 'cache_proposal' as const;
  readonly feature = Feature.CACHE_INTELLIGENCE;

  constructor(@Inject('STORAGE_CLIENT') private readonly storage: StoragePort) {}

  async read(
    connectionId: string,
    from: number,
    to: number,
    now: number,
  ): Promise<OutcomeSourceRead> {
    const records: OutcomeRecord[] = [];
    let offset = 0;
    for (;;) {
      const page = await this.storage.listCacheProposals({
        connection_id: connectionId,
        status: ['applied', 'failed'],
        limit: PAGE_SIZE,
        offset,
      });
      for (const proposal of page) {
        const record = cacheProposalOutcomeOf(proposal, now);
        if (record && record.startedAt >= from && record.startedAt <= to) records.push(record);
      }
      const last = page.at(-1);
      const more =
        page.length === PAGE_SIZE &&
        last !== undefined &&
        last.proposed_at >= from - PROPOSAL_DEFAULT_EXPIRY_MS;
      if (!more || records.length >= OUTCOME_SOURCE_CAP) {
        return {
          records: records.slice(0, OUTCOME_SOURCE_CAP),
          truncated: more || records.length > OUTCOME_SOURCE_CAP,
        };
      }
      offset += PAGE_SIZE;
    }
  }
}
