import type { ActionSupportIssue } from '@betterdb/shared';
import type { SharedSupportFacts } from '../action-support';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import { judgeTopologySupport, TOPOLOGY_ACTIONS_FLAG } from '../kinds/topology-support';

function source(
  overrides: {
    shared?: Partial<SharedSupportFacts>;
    cluster?: boolean | null;
    flag?: boolean;
  } = {},
): ActionSupportSource & { flags: string[] } {
  const flags: string[] = [];
  return {
    flags,
    shared: () => ({
      connected: true,
      managedProvider: null,
      agent: false,
      memoryStorage: false,
      signIn: true,
      ...overrides.shared,
    }),
    clusterEnabled: () => (overrides.cluster === undefined ? true : overrides.cluster),
    flag: (name) => {
      flags.push(name);
      return overrides.flag ?? true;
    },
  };
}

const reasons = (issues: readonly ActionSupportIssue[]) => issues.map((issue) => issue.reason);

describe('judgeTopologySupport', () => {
  it('allows Approve on a gossip cluster with the flag on', () => {
    const support = source();
    expect(judgeTopologySupport(support, 'conn-1', { raft: false, refused: null })).toEqual({
      issues: [],
      maxMode: 'approve',
    });
    expect(support.flags).toEqual([TOPOLOGY_ACTIONS_FLAG]);
  });

  it('holds at Observe until it knows whether the cluster uses Raft', () => {
    const judged = judgeTopologySupport(source(), 'conn-1', { raft: null, refused: null });
    expect(judged.issues.map((issue) => issue.reason)).toEqual(['raft']);
    expect(judged.maxMode).toBe('observe');
  });
  it('adds a refused command', () => {
    const refused: ActionSupportIssue = { reason: 'acl', detail: 'refused' };
    const judged = judgeTopologySupport(source(), 'conn-1', { raft: false, refused });
    expect(judged.issues).toEqual([refused]);
    expect(judged.maxMode).toBe('observe');
  });

  it('says only that it is not connected before the first connection', () => {
    const judged = judgeTopologySupport(
      source({ shared: { connected: false }, cluster: false }),
      'conn-1',
      { raft: true, refused: null },
    );
    expect(reasons(judged.issues)).toEqual(['not_connected']);
  });
});
