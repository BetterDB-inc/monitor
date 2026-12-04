import {
  placementVerdictOf,
  type PlacementAction,
  type PlacementAutoOptIn,
  type PlacementModeChangeReason,
  type PlacementSupport,
  type PlacementSupportIssue,
  type PlacementSupportReason,
} from '@betterdb/shared';

export const PLACEMENT_BREAKER_COUNT = 2;
export const PLACEMENT_BREAKER_WINDOW_MS = 86_400_000;

export interface AutoDropInput {
  optIn: PlacementAutoOptIn;
  issues: readonly PlacementSupportIssue[];
  recent: readonly PlacementAction[];
  now: number;
}

export interface AutoDrop {
  reason: PlacementModeChangeReason;
  detail: string;
}

const KEEPS_AUTO: ReadonlySet<PlacementSupportReason> = new Set<PlacementSupportReason>([
  'not_connected',
  'slot_stats_off',
  'tier',
  'auto_flag_off',
  'flag_off',
  'no_sign_in',
  'acl',
  'provider_managed',
]);

function lasting(issue: PlacementSupportIssue): boolean {
  return !issue.unread && !KEEPS_AUTO.has(issue.reason);
}

function trippedBreaker(action: PlacementAction, optIn: PlacementAutoOptIn, now: number): boolean {
  if (action.kind === 'rollback' || action.createdAt < optIn.at) return false;
  if (action.verifiedAt === null || action.verifiedAt < now - PLACEMENT_BREAKER_WINDOW_MS) {
    return false;
  }
  return action.state === 'ineffective' || placementVerdictOf(action)?.verdict === 'worse';
}

export function autoDropReason(input: AutoDropInput): AutoDrop | null {
  const { optIn, issues, recent, now } = input;
  const blocker = issues.find(lasting);
  if (blocker) {
    return { reason: 'unsupported', detail: `Auto is no longer supported: ${blocker.detail}` };
  }
  const tripped = new Set(
    recent.filter((action) => trippedBreaker(action, optIn, now)).map((action) => action.id),
  );
  if (tripped.size >= PLACEMENT_BREAKER_COUNT) {
    return {
      reason: 'circuit_breaker',
      detail: `${tripped.size} slot moves in the last 24 hours made things worse or did not help.`,
    };
  }
  return null;
}

export function autoSupportHere(
  support: PlacementSupport,
  optIn: PlacementAutoOptIn | null | undefined,
  host: string,
  port: number,
): PlacementSupport {
  if (!optIn || (optIn.host === host && optIn.port === port)) return support;
  return {
    issues: [
      ...support.issues,
      {
        reason: 'host_changed',
        detail: `Auto was turned on for ${optIn.host}:${optIn.port}, and this monitor connects to ${host}:${port}.`,
      },
    ],
    modes: { ...support.modes, auto: { available: false, blockedBy: 'host_changed' } },
  };
}
