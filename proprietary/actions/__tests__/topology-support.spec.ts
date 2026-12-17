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

  it('allows Approve before the connection was read as Raft or not', () => {
    expect(judgeTopologySupport(source(), 'conn-1', { raft: null, refused: null }).maxMode).toBe(
      'approve',
    );
  });

  it.each([
    ['flag off', source({ flag: false }), false, ['flag_off'], 'recommend'],
    ['standalone', source({ cluster: false }), false, ['not_cluster'], 'observe'],
    ['cluster mode unknown', source({ cluster: null }), false, ['not_cluster'], 'observe'],
    ['Raft', source(), true, ['raft'], 'observe'],
    [
      'agent connection',
      source({ shared: { agent: true } }),
      false,
      ['agent_connection', 'needs_node_access'],
      'observe',
    ],
    [
      'managed service',
      source({ shared: { managedProvider: 'AWS ElastiCache' } }),
      false,
      ['provider_managed'],
      'observe',
    ],
    ['no sign-in', source({ shared: { signIn: false } }), false, ['no_sign_in'], 'recommend'],
  ] as const)('caps %s', (_name, support, raft, expected, maxMode) => {
    const judged = judgeTopologySupport(support, 'conn-1', { raft, refused: null });
    expect(reasons(judged.issues)).toEqual(expected);
    expect(judged.maxMode).toBe(maxMode);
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
