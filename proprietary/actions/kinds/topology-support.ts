import type { ActionKindSupport, ActionSupportIssue } from '@betterdb/shared';
import { judgeActionSupport } from '../action-support';
import type { ActionSupportSource } from './migration-cancel.kind';

export const TOPOLOGY_ACTIONS_FLAG = 'BETTERDB_TOPOLOGY_ACTIONS';

export interface TopologySupportFacts {
  // Null when the connection has not been read as Raft or gossip yet.
  raft: boolean | null;
  refused: ActionSupportIssue | null;
}

// Support of a kind that changes cluster membership or roles: cluster mode only, not under
// Raft, where topology is consensus-managed. The shared checks cap an agent connection at
// Recommend and a managed service at Observe.
export function judgeTopologySupport(
  support: ActionSupportSource,
  connectionId: string,
  facts: TopologySupportFacts,
): ActionKindSupport {
  const shared = support.shared(connectionId);
  const issues: ActionSupportIssue[] = [];
  if (shared.connected) {
    if (support.clusterEnabled(connectionId) !== true) {
      issues.push({
        reason: 'not_cluster',
        detail: 'This kind changes cluster membership, which exists only in cluster mode.',
      });
    } else if (facts.raft === true) {
      issues.push({
        reason: 'raft',
        detail:
          'This cluster keeps its membership with Raft, so BetterDB does not change it by hand.',
      });
    }
    if (facts.refused) issues.push(facts.refused);
  }
  return judgeActionSupport(shared, {
    anonymousApprove: false,
    flag: {
      on: support.flag(TOPOLOGY_ACTIONS_FLAG),
      name: TOPOLOGY_ACTIONS_FLAG,
      detail: `Set ${TOPOLOGY_ACTIONS_FLAG}=true to let BetterDB change cluster membership.`,
    },
    issues,
  });
}
