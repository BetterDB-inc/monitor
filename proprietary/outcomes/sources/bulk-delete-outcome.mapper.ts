import type { OutcomeRecord } from '@betterdb/shared';
import type { StoredBulkDeleteAudit } from '@app/common/interfaces/storage-port.interface';
import { outcomeId } from '../outcome-source';

const MATCH_MAX = 80;

const count = (value: number) => value.toLocaleString('en-US');

function matchOf(match: string): string {
  return match.length > MATCH_MAX ? `${match.slice(0, MATCH_MAX)}…` : match;
}

function judged(audit: StoredBulkDeleteAudit): Pick<OutcomeRecord, 'verdict' | 'detail'> {
  switch (audit.status) {
    case 'running':
      return { verdict: 'pending', detail: 'In progress.' };
    case 'completed': {
      const skipped =
        audit.skippedNodes.length > 0
          ? ` Skipped ${audit.skippedNodes.length} unreachable node(s).`
          : '';
      return {
        verdict: 'not_measured',
        detail: `Deleted ${count(audit.deleted)} of ${count(audit.matched)} matched keys.${skipped}`,
      };
    }
    case 'cancelled':
      return { verdict: 'failed', detail: `Cancelled after deleting ${count(audit.deleted)} keys.` };
    default:
      return { verdict: 'failed', detail: audit.error || 'The bulk delete failed.' };
  }
}

export function bulkDeleteOutcomeOf(audit: StoredBulkDeleteAudit): OutcomeRecord {
  return {
    id: outcomeId('bulk_delete', audit.id),
    source: 'bulk_delete',
    sourceId: audit.id,
    connectionId: audit.connectionId,
    kind: 'bulk_delete',
    title:
      audit.status === 'completed'
        ? `Deleted keys matching ${matchOf(audit.match)}`
        : `Bulk delete of keys matching ${matchOf(audit.match)}`,
    trigger: 'manual',
    actor: null,
    startedAt: audit.timestamp,
    endedAt: audit.completedAt,
    verifiedAt: null,
    metric: {
      label: 'Keys deleted',
      unit: 'keys',
      before: audit.matched,
      projected: null,
      measured: audit.deleted,
      lowerIsBetter: false,
    },
    revertedBySourceId: null,
    link: '/bulk-delete',
    ...judged(audit),
  };
}
