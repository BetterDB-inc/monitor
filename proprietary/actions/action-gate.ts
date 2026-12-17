import {
  actionModeRank,
  type Action,
  type ActionBlocker,
  type ActionGateResult,
  type ActionKindSupport,
  type ActionMode,
} from '@betterdb/shared';
import type { ActionKindHandler } from './action-kind';
import { supportIssueMaxMode } from './action-support';

export interface ActionFacts {
  clusterStateOk: boolean | null;
  nodes: Record<string, { reachable: boolean | null }>;
  lockHolders: Record<string, string | null> | null;
  openPlacementOnNodes: boolean | null;
}

export function actionGate(input: {
  action: Action;
  handler: Pick<ActionKindHandler, 'gateChecks'>;
  mode: ActionMode;
  support: ActionKindSupport;
  facts: ActionFacts;
  kindBlockers: ActionBlocker[];
  now: number;
  // Auto asks before it approves an action itself; its blockers say so.
  purpose?: 'approve' | 'auto';
}): ActionGateResult {
  const { action, handler, mode, support, facts, kindBlockers, now } = input;
  const blockers: ActionBlocker[] = [];
  const approveRank = actionModeRank('approve');
  if (actionModeRank(mode) < approveRank) {
    blockers.push({
      kind: 'mode',
      detail: `This kind is in ${mode === 'observe' ? 'Observe' : 'Recommend'} mode, so it does not run actions.`,
    });
  }
  for (const issue of support.issues) {
    if (actionModeRank(supportIssueMaxMode(issue.reason)) < approveRank) {
      blockers.push({ kind: 'unsupported', detail: issue.detail });
    }
  }
  blockers.push(...kindBlockers);
  for (const nodeId of action.nodeIds) {
    const holder = facts.lockHolders?.[nodeId];
    if (holder && holder !== action.id) {
      blockers.push({
        kind: 'node_locked',
        nodeId,
        detail: `Another action (${holder}) is running on node ${nodeId}.`,
      });
    }
  }
  if (facts.openPlacementOnNodes === true) {
    blockers.push({
      kind: 'placement_open',
      detail: 'A slot move is proposed or running on a node this action touches.',
    });
  }
  const { clusterState, allNodesReachable } = handler.gateChecks;
  if (clusterState && facts.clusterStateOk === false) {
    blockers.push({
      kind: 'cluster_state',
      detail: 'CLUSTER INFO does not report cluster_state:ok.',
    });
  }
  if (allNodesReachable) {
    for (const nodeId of action.nodeIds) {
      if (facts.nodes[nodeId]?.reachable === false) {
        blockers.push({
          kind: 'unhealthy_node',
          nodeId,
          detail: `Node ${nodeId} cannot be reached or is failing.`,
        });
      }
    }
  }
  if (facts.lockHolders === null) {
    blockers.push({ kind: 'unknown', detail: 'Could not read which actions hold the node locks.' });
  }
  if (facts.openPlacementOnNodes === null) {
    blockers.push({ kind: 'unknown', detail: 'Could not read the open slot moves.' });
  }
  if (clusterState && facts.clusterStateOk === null) {
    blockers.push({ kind: 'unknown', detail: 'Could not read CLUSTER INFO.' });
  }
  if (allNodesReachable) {
    for (const nodeId of action.nodeIds) {
      const reachable = facts.nodes[nodeId]?.reachable;
      if (reachable === null || reachable === undefined) {
        blockers.push({
          kind: 'unknown',
          nodeId,
          detail: `Could not read the state of node ${nodeId}.`,
        });
      }
    }
  }
  return {
    allowed: blockers.length === 0,
    blockers:
      input.purpose === 'auto'
        ? blockers.map((blocker) => ({ ...blocker, detail: `Auto held this: ${blocker.detail}` }))
        : blockers,
    warnings: [],
    checkedAt: now,
  };
}
