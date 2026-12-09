import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ACTION_APPROVED_TTL_MS,
  ACTION_PROPOSAL_TTL_MS,
  Feature,
  OUTCOME_SOURCE_CAP,
  type Action,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { OutcomeSource, OutcomeSourceRead } from '../outcome-source';
import { actionOutcomeOf } from './action-outcome.mapper';

const PAGE_SIZE = 200;
// An action starts at most this long after it was proposed.
const CREATED_BEFORE_START_MS = ACTION_PROPOSAL_TTL_MS + ACTION_APPROVED_TTL_MS;

@Injectable()
export class ActionOutcomeSource implements OutcomeSource {
  readonly source = 'action' as const;
  readonly feature = Feature.ANOMALY_DETECTION;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    @Optional() private readonly registry?: ConnectionRegistry,
  ) {}

  storedUnder(connectionId: string): string {
    return this.registry?.getConfig(connectionId)?.membership?.seedId ?? connectionId;
  }

  async read(connectionId: string, from: number, to: number): Promise<OutcomeSourceRead> {
    const started: Action[] = [];
    let cursor: string | undefined;
    let truncated = false;
    do {
      const page = await this.storage.listActions(this.storedUnder(connectionId), {
        createdFrom: Math.max(0, from - CREATED_BEFORE_START_MS),
        cursor,
        limit: PAGE_SIZE,
      });
      for (const action of page.items) {
        if (action.revertOf !== null || action.startedAt === null) continue;
        if (action.startedAt >= from && action.startedAt <= to) started.push(action);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && started.length >= OUTCOME_SOURCE_CAP) truncated = true;
    } while (cursor && !truncated);
    const records = started.slice(0, OUTCOME_SOURCE_CAP).flatMap((action) => {
      const record = actionOutcomeOf(action);
      return record ? [record] : [];
    });
    return { records, truncated: truncated || started.length > OUTCOME_SOURCE_CAP };
  }
}
