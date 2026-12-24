import {
  type Action,
  type ActionAutoDrop,
  type ActionSupportIssue,
  type ActionSupportReason,
} from '@betterdb/shared';

// The text the runner ends such a run with, kept here so this module stays free of services.
export const ACTION_RECOVERED_UNSENT = 'Interrupted by a restart; no command is recorded as sent.';

export const ACTIONS_AUTO_FLAG = 'BETTERDB_ACTIONS_AUTO';

// Two Auto-started actions of a kind that end badly within a day drop that kind to Approve.
export const ACTION_BREAKER_COUNT = 2;
export const ACTION_BREAKER_WINDOW_MS = 24 * 60 * 60_000;
// How far back the breaker reads a kind's actions: an action can end long after it was made.
export const ACTION_BREAKER_LOOKBACK_MS = 30 * 24 * 60 * 60_000;

// At most one Auto-started action runs on a cluster at a time, and at most six start an hour.
export const ACTION_AUTO_PER_HOUR = 6;
export const ACTION_AUTO_PACE_WINDOW_MS = 60 * 60_000;

// Issues that will not pass on their own, set by how this install reaches the database:
// Auto was turned on for a setup that no longer takes changes this way, so an admin has to
// choose it again. The others cap the mode while they last and Auto comes back with them gone;
// not_cluster and raft are among them, since both are also reported before the first read of
// the cluster after a start.
const DROPS_AUTO: ReadonlySet<ActionSupportReason> = new Set<ActionSupportReason>([
  'agent_connection',
  'memory_storage',
]);

// An Auto-started action that ended Failed or Blocked, or with a node that may have been
// changed: its command was sent and its answer is not known.
function endedBadly(action: Action): boolean {
  // A run a restart stopped before it sent anything changed nothing.
  if (action.state === 'failed' && action.message === ACTION_RECOVERED_UNSENT) return false;
  if (action.state === 'failed' || action.state === 'blocked') return true;
  return (action.result?.nodes ?? []).some((node) => node.status === 'maybe_sent');
}

export function nativeAutoDrop(input: {
  optInAt: number;
  issues: readonly ActionSupportIssue[];
  // This kind on this connection.
  recent: readonly Action[];
  now: number;
  // The kind's own judgement of an ended action; null leaves it to the shared rule.
  countsAgainst?: (action: Action, ended: readonly Action[]) => boolean | null;
}): Omit<ActionAutoDrop, 'at'> | null {
  const { optInAt, issues, recent, now, countsAgainst } = input;
  const lasting = issues.find((issue) => DROPS_AUTO.has(issue.reason));
  if (lasting) {
    return { reason: 'unsupported', detail: `Auto is no longer supported: ${lasting.detail}` };
  }
  const tripped = recent.filter(
    (action) =>
      action.startedBy === 'auto' &&
      action.revertOf === null &&
      action.approvedAt !== null &&
      action.approvedAt >= optInAt &&
      action.endedAt !== null &&
      action.endedAt >= now - ACTION_BREAKER_WINDOW_MS &&
      (countsAgainst?.(action, recent) ?? endedBadly(action)),
  );
  if (tripped.length >= ACTION_BREAKER_COUNT) {
    return {
      reason: 'circuit_breaker',
      detail: `${tripped.length} actions Auto started in the last 24 hours failed, were blocked, or may have changed a node without confirming it.`,
    };
  }
  return null;
}

// Why Auto may not start another action on the cluster now, or null when it may. `recent`
// holds the cluster's actions of every kind created in the last hour, and every open one.
export function autoPaceHold(recent: readonly Action[], now: number): string | null {
  const auto = recent.filter((action) => action.startedBy === 'auto');
  if (auto.some((action) => action.state === 'approved' || action.state === 'running')) {
    return 'Another action Auto started on this cluster has not ended yet.';
  }
  const lastHour = auto.filter(
    (action) => (action.approvedAt ?? action.createdAt) >= now - ACTION_AUTO_PACE_WINDOW_MS,
  );
  if (lastHour.length >= ACTION_AUTO_PER_HOUR) {
    return `Auto already started ${ACTION_AUTO_PER_HOUR} actions on this cluster in the last hour.`;
  }
  return null;
}
