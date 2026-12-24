export type OutcomeSourceKind =
  | 'placement'
  | 'cache_proposal'
  | 'bulk_delete'
  | 'action'
  | 'scale_recommendation';

export const OUTCOME_SOURCE_KINDS: readonly OutcomeSourceKind[] = [
  'placement',
  'cache_proposal',
  'bulk_delete',
  'action',
  'scale_recommendation',
];

export type OutcomeActionKind =
  | 'slot_move'
  | 'cache_threshold_adjust'
  | 'cache_tool_ttl_adjust'
  | 'cache_invalidate'
  | 'bulk_delete'
  | 'config_change'
  | 'migration_cancel'
  | 'node_forget'
  | 'slot_state_reset'
  | 'primary_demote'
  | 'bgsave_retry'
  | 'scale_out'
  | 'scale_in';

export const OUTCOME_ACTION_KINDS: readonly OutcomeActionKind[] = [
  'slot_move',
  'cache_threshold_adjust',
  'cache_tool_ttl_adjust',
  'cache_invalidate',
  'bulk_delete',
  'config_change',
  'migration_cancel',
  'node_forget',
  'slot_state_reset',
  'primary_demote',
  'bgsave_retry',
  'scale_out',
  'scale_in',
];

export type OutcomeVerdict =
  | 'improved'
  | 'no_change'
  | 'worse'
  | 'reverted'
  | 'inconclusive'
  | 'failed'
  | 'pending'
  | 'not_measured';

export const OUTCOME_VERDICTS: readonly OutcomeVerdict[] = [
  'improved',
  'no_change',
  'worse',
  'reverted',
  'inconclusive',
  'failed',
  'pending',
  'not_measured',
];

export interface OutcomeMetric {
  label: string;
  unit: string;
  before: number | null;
  projected: number | null;
  measured: number | null;
  lowerIsBetter: boolean;
}

export interface OutcomeActor {
  userId: string;
  email: string | null;
  via: string;
}

export type OutcomeTrigger = 'manual' | 'approved' | 'automatic';

export interface OutcomeRecord {
  id: string;
  source: OutcomeSourceKind;
  sourceId: string;
  connectionId: string;
  kind: OutcomeActionKind;
  title: string;
  detail: string | null;
  trigger: OutcomeTrigger;
  actor: OutcomeActor | null;
  startedAt: number;
  endedAt: number | null;
  verifiedAt: number | null;
  verdict: OutcomeVerdict;
  metric: OutcomeMetric | null;
  revertedBySourceId: string | null;
  link: string;
}

export interface OutcomeListParams {
  from?: number;
  to?: number;
  kinds?: OutcomeActionKind[];
  verdicts?: OutcomeVerdict[];
  cursor?: string;
  limit?: number;
}

export interface OutcomeSourceStatus {
  source: OutcomeSourceKind;
  available: boolean;
  truncated: boolean;
  error: string | null;
}

export interface OutcomePage {
  items: OutcomeRecord[];
  nextCursor: string | null;
  sources: OutcomeSourceStatus[];
  from: number;
  to: number;
}

export interface OutcomeKindSummary {
  kind: OutcomeActionKind;
  total: number;
  improved: number;
  noChange: number;
  worse: number;
  reverted: number;
}

export type OutcomeSummaryScope = 'connection' | 'all';

export interface OutcomeSummary {
  from: number;
  to: number;
  scope: OutcomeSummaryScope;
  connections: number;
  total: number;
  byVerdict: Record<OutcomeVerdict, number>;
  byKind: OutcomeKindSummary[];
  judged: number;
  improvedShare: number | null;
  sources: OutcomeSourceStatus[];
}

export const OUTCOME_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60_000;
export const OUTCOME_MAX_WINDOW_MS = 366 * 24 * 60 * 60_000;
export const OUTCOME_DEFAULT_LIMIT = 50;
export const OUTCOME_MAX_LIMIT = 200;
export const OUTCOME_SOURCE_CAP = 2000;
