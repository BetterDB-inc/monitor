import type { ActionKindSupport, ActionSupportIssue } from '@betterdb/shared';
import { judgeActionSupport } from '../action-support';
import type { ActionSupportSource } from './migration-cancel.kind';

export const TOPOLOGY_ACTIONS_FLAG = 'BETTERDB_TOPOLOGY_ACTIONS';

export interface TopologySupportFacts {
  // Null when the connection has not been read as Raft or gossip yet.
  raft: boolean | null;
  refused: ActionSupportIssue | null;
  // INFO server of the primaries, which tells a managed service on a private address apart.
  // Null when it was asked for and could not be read.
  servers?: ReadonlyArray<Record<string, string | undefined> | undefined> | null;
}

// Support of a kind that changes cluster membership or roles: cluster mode only, not under
// Raft, where topology is consensus-managed. These kinds read every node's CLUSTER NODES even
// to propose, which a read-only agent cannot, so an agent connection stops at Observe. The
// shared checks cap a managed service at Observe.
export function judgeTopologySupport(
  support: ActionSupportSource,
  connectionId: string,
  facts: TopologySupportFacts,
): ActionKindSupport {
  const shared = support.shared(connectionId, facts.servers ?? undefined);
  const issues: ActionSupportIssue[] = [];
  if (shared.connected) {
    if (shared.agent) {
      issues.push({
        reason: 'needs_node_access',
        detail:
          'This kind reads CLUSTER NODES on every node to find what to propose, which a read-only agent cannot do.',
      });
    }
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
    } else if (facts.raft === null) {
      // Right after a start nothing has read CLUSTER INFO yet; wait rather than assume gossip.
      issues.push({
        reason: 'raft',
        detail:
          'BetterDB has not been able to read CLUSTER INFO on this connection yet, so it does not know whether this cluster keeps its membership with Raft.',
      });
    }
    if (facts.servers === null) {
      // Without them a managed service on a private address cannot be ruled out.
      issues.push({
        reason: 'server_version',
        detail: 'The server versions of the primaries could not be read.',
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
