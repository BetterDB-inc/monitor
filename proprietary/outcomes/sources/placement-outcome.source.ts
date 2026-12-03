import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  Feature,
  OUTCOME_SOURCE_CAP,
  type OutcomeRecord,
  type PlacementAction,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { OutcomeSource, OutcomeSourceRead } from '../outcome-source';
import { placementOutcomeOf, type PlacementRollbackRead } from './placement-outcome.mapper';

const DAY_MS = 24 * 60 * 60_000;
const PAGE_SIZE = 200;
const CREATED_BEFORE_START_MS = DAY_MS;
const ROLLBACK_AFTER_START_MS = 2 * DAY_MS;

@Injectable()
export class PlacementOutcomeSource implements OutcomeSource {
  readonly source = 'placement' as const;
  readonly feature = Feature.ANOMALY_DETECTION;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    @Optional() private readonly registry?: ConnectionRegistry,
  ) {}

  storedUnder(connectionId: string): string {
    return this.registry?.getConfig(connectionId)?.membership?.seedId ?? connectionId;
  }

  async read(connectionId: string, from: number, to: number): Promise<OutcomeSourceRead> {
    const rollbacks = new Map<string, PlacementRollbackRead>();
    const originals: PlacementAction[] = [];
    let cursor: string | undefined;
    let truncated = false;
    const seedId = this.storedUnder(connectionId);
    do {
      const page = await this.storage.listPlacementActions(seedId, {
        startedOnly: true,
        from: Math.max(0, from - CREATED_BEFORE_START_MS),
        to: to + ROLLBACK_AFTER_START_MS,
        cursor,
        limit: PAGE_SIZE,
      });
      for (const action of page.items) {
        if (action.kind === 'rollback') {
          rollbacks.set(action.id, { id: action.id, state: action.state });
        } else if (action.startedAt !== null && action.startedAt >= from && action.startedAt <= to) {
          originals.push(action);
        }
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && originals.length >= OUTCOME_SOURCE_CAP) truncated = true;
    } while (cursor && !truncated);
    const records = originals.slice(0, OUTCOME_SOURCE_CAP).flatMap((action): OutcomeRecord[] => {
      const rollback = action.rolledBackBy ? (rollbacks.get(action.rolledBackBy) ?? null) : null;
      const record = placementOutcomeOf(action, rollback);
      return record ? [record] : [];
    });
    return { records, truncated: truncated || originals.length > OUTCOME_SOURCE_CAP };
  }
}
