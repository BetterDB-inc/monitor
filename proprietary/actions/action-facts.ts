import type { Action } from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { withTimeout } from '@app/common/utils/with-timeout';
import type { PlacementNodeFacts } from '../placement/placement-facts';
import type { ActionGateChecks } from './action-kind';
import type { ActionFacts } from './action-gate';

export const ACTION_FACT_TIMEOUT_MS = 5_000;

export interface ActionFactsPort {
  readPlacementNodeFacts(connectionId: string, shardIds: string[]): Promise<PlacementNodeFacts>;
}

export async function readActionFacts(
  deps: { storage: StoragePort; cluster: ActionFactsPort; timeoutMs?: number },
  action: Pick<Action, 'id' | 'connectionId' | 'nodeIds'>,
  checks: ActionGateChecks,
): Promise<ActionFacts> {
  const timeout = deps.timeoutMs ?? ACTION_FACT_TIMEOUT_MS;
  const attempt = <T>(read: () => Promise<T>): Promise<T | null> =>
    withTimeout(read(), timeout, 'The read timed out').catch((): null => null);
  const needsNodes = checks.clusterState || checks.allNodesReachable;
  const [holders, placements, nodeFacts] = await Promise.all([
    attempt(() => deps.storage.getNodeLockHolders(action.nodeIds)),
    attempt(() => deps.storage.listOpenPlacementActions()),
    needsNodes
      ? attempt(() => deps.cluster.readPlacementNodeFacts(action.connectionId, []))
      : Promise.resolve(null),
  ]);
  const wanted = new Set(action.nodeIds);
  const nodes: ActionFacts['nodes'] = {};
  for (const nodeId of action.nodeIds) {
    if (!nodeFacts) {
      nodes[nodeId] = { reachable: null };
      continue;
    }
    const read = nodeFacts.nodes.find((node) => node.id === nodeId);
    nodes[nodeId] = { reachable: read ? read.state === 'healthy' : false };
  }
  return {
    clusterStateOk: nodeFacts ? nodeFacts.clusterStateOk : null,
    nodes,
    lockHolders: holders
      ? Object.fromEntries(action.nodeIds.map((nodeId) => [nodeId, holders[nodeId] ?? null]))
      : null,
    openPlacementOnNodes: placements
      ? placements.some((placement) => placement.clusterNodes.some((nodeId) => wanted.has(nodeId)))
      : null,
  };
}
