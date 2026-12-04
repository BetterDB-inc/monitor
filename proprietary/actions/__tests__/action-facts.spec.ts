import type { PlacementAction } from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { readActionFacts } from '../action-facts';

const action = { id: 'act:1', connectionId: 'seed', nodeIds: ['n1', 'n2'] };

function storage(overrides: Partial<StoragePort> = {}): StoragePort {
  return {
    getNodeLockHolders: jest.fn().mockResolvedValue({ n2: 'placement-1' }),
    listOpenPlacementActions: jest.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as StoragePort;
}

const cluster = (read: () => Promise<unknown>) => ({
  readPlacementNodeFacts: jest.fn(read) as never,
});

describe('readActionFacts', () => {
  it('reads locks, open slot moves, cluster state and node health', async () => {
    const facts = await readActionFacts(
      {
        storage: storage({
          listOpenPlacementActions: jest
            .fn()
            .mockResolvedValue([{ clusterNodes: ['n2', 'n9'] } as PlacementAction]),
        }),
        cluster: cluster(async () => ({
          clusterStateOk: false,
          nodes: [
            { id: 'n1', state: 'healthy' },
            { id: 'n2', state: 'suspect' },
          ],
        })),
      },
      action,
      { clusterState: true, allNodesReachable: true },
    );
    expect(facts).toEqual({
      clusterStateOk: false,
      nodes: { n1: { reachable: true }, n2: { reachable: false } },
      lockHolders: { n1: null, n2: 'placement-1' },
      openPlacementOnNodes: true,
    });
  });

  it('treats a node missing from the topology as unreachable', async () => {
    const facts = await readActionFacts(
      { storage: storage(), cluster: cluster(async () => ({ clusterStateOk: true, nodes: [] })) },
      action,
      { clusterState: true, allNodesReachable: true },
    );
    expect(facts.nodes).toEqual({ n1: { reachable: false }, n2: { reachable: false } });
  });

  it('turns failed or slow reads into null', async () => {
    const facts = await readActionFacts(
      {
        storage: storage({
          getNodeLockHolders: jest.fn().mockRejectedValue(new Error('db')),
          listOpenPlacementActions: jest.fn(() => new Promise(() => undefined)) as never,
        }),
        cluster: cluster(() => Promise.reject(new Error('down'))),
        timeoutMs: 10,
      },
      action,
      { clusterState: true, allNodesReachable: true },
    );
    expect(facts).toEqual({
      clusterStateOk: null,
      nodes: { n1: { reachable: null }, n2: { reachable: null } },
      lockHolders: null,
      openPlacementOnNodes: null,
    });
  });

  it('does not read the cluster when the kind checks neither state nor nodes', async () => {
    const read = cluster(async () => ({}));
    await readActionFacts({ storage: storage(), cluster: read }, action, {
      clusterState: false,
      allNodesReachable: false,
    });
    expect(read.readPlacementNodeFacts).not.toHaveBeenCalled();
  });
});
