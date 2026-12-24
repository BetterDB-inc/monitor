import type {
  OutcomeActionKind,
  OutcomeMetric,
  OutcomeSourceKind,
  OutcomeVerdict,
} from '@betterdb/shared';

export type OutcomeTone = 'success' | 'neutral' | 'danger' | 'warning' | 'info';

export const OUTCOME_VERDICT_DISPLAY: Record<OutcomeVerdict, { label: string; tone: OutcomeTone }> = {
  improved: { label: 'Improved', tone: 'success' },
  no_change: { label: 'No change', tone: 'neutral' },
  worse: { label: 'Worse', tone: 'danger' },
  reverted: { label: 'Reverted', tone: 'warning' },
  inconclusive: { label: 'Inconclusive', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  pending: { label: 'In progress', tone: 'info' },
  not_measured: { label: 'Not measured', tone: 'neutral' },
};

export const OUTCOME_KIND_LABELS: Record<OutcomeActionKind, string> = {
  slot_move: 'Slot move',
  cache_threshold_adjust: 'Cache threshold',
  cache_tool_ttl_adjust: 'Cache tool TTL',
  cache_invalidate: 'Cache invalidation',
  bulk_delete: 'Bulk delete',
  config_change: 'Config change',
  migration_cancel: 'Migration cancel',
  node_forget: 'Ghost node forgotten',
  slot_state_reset: 'Slot flags cleared',
  primary_demote: 'Empty primary demoted',
  bgsave_retry: 'Snapshot retried',
  scale_out: 'Shards added',
  scale_in: 'Shards removed',
};

export const OUTCOME_SOURCE_LABELS: Record<OutcomeSourceKind, string> = {
  placement: 'Slot move',
  cache_proposal: 'Cache proposal',
  bulk_delete: 'Bulk delete',
  action: 'Action',
  scale_recommendation: 'Scaling recommendation',
};

export function formatOutcomeValue(value: number, unit: OutcomeMetric['unit']): string {
  if (unit === 'x median') return `${value.toFixed(2)}x`;
  if (unit === 'rate') return `${(value * 100).toFixed(1)}%`;
  if (unit === 'keys') return value.toLocaleString('en-US');
  return String(value);
}
