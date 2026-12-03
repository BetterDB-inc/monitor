import {
  placementVerdictOf,
  type PlacementAction,
  type PlacementAutoOptIn,
  type PlacementModeChangeReason,
  type PlacementSupportIssue,
  type PlacementSupportReason,
} from '@betterdb/shared';

export const PLACEMENT_BREAKER_COUNT = 2;
export const PLACEMENT_BREAKER_WINDOW_MS = 86_400_000;

export interface AutoDropInput {
  optIn: PlacementAutoOptIn;
  host: string;
  port: number;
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
  const { optIn, host, port, issues, recent, now } = input;
  if (optIn.host !== host || optIn.port !== port) {
    return {
      reason: 'host_changed',
      detail: `The connection moved from ${optIn.host}:${optIn.port} to ${host}:${port}.`,
    };
  }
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
