import {
  PLACEMENT_OPEN_STATES,
  scaleRecommendationPath,
  scaleTitle,
  type InboxItem,
  type PlacementAction,
  type ScaleRecommendation,
  type StoredCacheProposal,
} from '@betterdb/shared';

export const INBOX_SOURCE_LIMIT = 500;

const CACHE_LABELS: Record<StoredCacheProposal['proposal_type'], string> = {
  threshold_adjust: 'Cache threshold',
  tool_ttl_adjust: 'Cache tool TTL',
  invalidate: 'Cache invalidation',
};

export function placementInboxItem(action: PlacementAction): InboxItem | null {
  if (action.kind === 'rollback') return null;
  return {
    id: `placement:${action.id}`,
    source: 'placement',
    sourceId: action.id,
    connectionId: action.connectionId,
    kind: 'slot_move',
    kindLabel: 'Slot move',
    title: `Move slots off shard ${action.sourceShardId.slice(0, 8)}`,
    reason: action.message,
    state: action.state,
    open: PLACEMENT_OPEN_STATES.includes(action.state),
    createdAt: action.createdAt,
    expiresAt: null,
    decidable: false,
    link: '/cluster',
    action: null,
  };
}

export function cacheProposalInboxItem(proposal: StoredCacheProposal): InboxItem {
  return {
    id: `cache_proposal:${proposal.id}`,
    source: 'cache_proposal',
    sourceId: proposal.id,
    connectionId: proposal.connection_id,
    kind: `cache_${proposal.proposal_type}`,
    kindLabel: CACHE_LABELS[proposal.proposal_type],
    title: `${CACHE_LABELS[proposal.proposal_type]} change for cache ${proposal.cache_name}`,
    reason: proposal.reasoning,
    state: proposal.status,
    open: proposal.status === 'pending',
    createdAt: proposal.proposed_at,
    expiresAt: proposal.expires_at,
    decidable: false,
    link: '/cache-proposals',
    action: null,
  };
}

const SCALE_RULE_TEXT = {
  cpu: 'CPU',
  memory: 'memory',
  memory_forecast: 'the memory forecast',
} as const;

// A snoozed recommendation drops out of the inbox until its snooze ends.
export function scaleRecommendationInboxItem(
  record: ScaleRecommendation,
  now: number,
): InboxItem | null {
  if (record.status === 'open' && record.snooze && record.snooze.until > now) return null;
  const rules = record.rules.map((rule) => SCALE_RULE_TEXT[rule]).join(' and ');
  const why =
    record.direction === 'in'
      ? 'CPU and memory stayed low on each of the last 14 days.'
      : `Recommended on ${rules}.`;
  return {
    id: `scale_recommendation:${record.id}`,
    source: 'scale_recommendation',
    sourceId: record.id,
    connectionId: record.clusterId,
    kind: record.direction === 'in' ? 'scale_in' : 'scale_out',
    kindLabel: 'Scaling recommendation',
    title: scaleTitle(record.direction, record.currentShards, record.targetShards),
    reason: `${why} BetterDB does not change the shard count; see the cluster page for the evidence.`,
    state: record.status,
    open: record.status === 'open',
    createdAt: record.openedAt,
    expiresAt: null,
    decidable: false,
    link: scaleRecommendationPath(record.clusterId),
    action: null,
  };
}

export class InboxCursorInvalid extends Error {}

export function encodeInboxCursor(item: Pick<InboxItem, 'createdAt' | 'id'>): string {
  return Buffer.from(JSON.stringify([item.createdAt, item.id])).toString('base64url');
}

export function decodeInboxCursor(cursor: string): { createdAt: number; id: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      Number.isFinite(parsed[0]) &&
      typeof parsed[1] === 'string'
    ) {
      return { createdAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw new InboxCursorInvalid('cursor is not valid');
}

function compareItems(a: InboxItem, b: InboxItem): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function pageInbox(
  items: readonly InboxItem[],
  options: { open: boolean; cursor?: string; limit: number },
): { items: InboxItem[]; nextCursor: string | null } {
  const sorted = items
    .filter((item) => item.open === options.open)
    .sort((a, b) => (options.open ? compareItems(a, b) : compareItems(b, a)));
  const after = options.cursor ? decodeInboxCursor(options.cursor) : null;
  const rest = after
    ? sorted.filter((item) => {
        const order = compareItems(item, { createdAt: after.createdAt, id: after.id } as InboxItem);
        return options.open ? order > 0 : order < 0;
      })
    : sorted;
  const page = rest.slice(0, options.limit);
  return {
    items: page,
    nextCursor: rest.length > options.limit ? encodeInboxCursor(page[page.length - 1]) : null,
  };
}
