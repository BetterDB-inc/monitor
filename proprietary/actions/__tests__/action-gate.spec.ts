import type { ActionKindSupport } from '@betterdb/shared';
import { actionGate, type ActionFacts } from '../action-gate';
import { configSetAction } from './action-fixtures';

const supported: ActionKindSupport = { issues: [], maxMode: 'approve' };

function facts(overrides: Partial<ActionFacts> = {}): ActionFacts {
  return {
    clusterStateOk: true,
    nodes: { n1: { reachable: true }, n2: { reachable: true } },
    lockHolders: { n1: null, n2: null },
    openPlacementOnNodes: false,
    ...overrides,
  };
}

const checksOn = { gateChecks: { clusterState: true, allNodesReachable: true } };
const checksOff = { gateChecks: { clusterState: false, allNodesReachable: false } };

function gate(input: Partial<Parameters<typeof actionGate>[0]> = {}) {
  return actionGate({
    action: configSetAction(),
    handler: checksOn,
    mode: 'approve',
    support: supported,
    facts: facts(),
    kindBlockers: [],
    now: 5,
    ...input,
  });
}

const kinds = (result: ReturnType<typeof gate>) => result.blockers.map((each) => each.kind);

describe('actionGate', () => {
  it('allows an action when nothing blocks it', () => {
    expect(gate()).toEqual({ allowed: true, blockers: [], warnings: [], checkedAt: 5 });
  });

  it.each(['observe', 'recommend'] as const)('blocks in %s mode', (mode) => {
    const result = gate({ mode });
    expect(result.allowed).toBe(false);
    expect(kinds(result)).toEqual(['mode']);
  });

  it('does not block on the mode in Auto', () => {
    expect(gate({ mode: 'auto' }).allowed).toBe(true);
  });

  it('blocks on each support issue that keeps the kind below Approve', () => {
    const result = gate({
      support: {
        issues: [
          { reason: 'flag_off', detail: 'flag' },
          { reason: 'memory_storage', detail: 'memory' },
        ],
        maxMode: 'recommend',
      },
    });
    expect(result.blockers).toEqual([
      { kind: 'unsupported', detail: 'flag' },
      { kind: 'unsupported', detail: 'memory' },
    ]);
  });

  it('passes the kind blockers through', () => {
    const stale = { kind: 'stale' as const, detail: 'gone' };
    expect(gate({ kindBlockers: [stale] }).blockers).toEqual([stale]);
  });

  it('blocks on a node another action holds, not on its own lock', () => {
    const result = gate({
      action: configSetAction({ id: 'act:me' }),
      facts: facts({ lockHolders: { n1: 'act:me', n2: 'placement-1' } }),
    });
    expect(result.blockers).toEqual([
      { kind: 'node_locked', nodeId: 'n2', detail: expect.stringContaining('placement-1') },
    ]);
  });

  it('blocks while a slot move is open on its nodes', () => {
    expect(kinds(gate({ facts: facts({ openPlacementOnNodes: true }) }))).toEqual([
      'placement_open',
    ]);
  });

  it('blocks on cluster state and unreachable nodes only when the kind checks them', () => {
    const bad = facts({
      clusterStateOk: false,
      nodes: { n1: { reachable: false }, n2: { reachable: true } },
    });
    expect(kinds(gate({ facts: bad }))).toEqual(['cluster_state', 'unhealthy_node']);
    expect(gate({ facts: bad, handler: checksOff }).allowed).toBe(true);
  });

  it('turns unread facts into unknown only where the check applies', () => {
    const unread = facts({
      clusterStateOk: null,
      nodes: { n1: { reachable: null } },
      lockHolders: null,
      openPlacementOnNodes: null,
    });
    expect(kinds(gate({ facts: unread }))).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
    expect(kinds(gate({ facts: unread, handler: checksOff }))).toEqual(['unknown', 'unknown']);
    expect(
      kinds(
        gate({
          facts: facts({ clusterStateOk: null, nodes: {} }),
          handler: checksOff,
        }),
      ),
    ).toEqual([]);
  });

  it('lists blockers in the documented order', () => {
    const result = gate({
      mode: 'recommend',
      support: { issues: [{ reason: 'acl', detail: 'acl' }], maxMode: 'observe' },
      kindBlockers: [{ kind: 'stale', detail: 'gone' }],
      facts: facts({
        lockHolders: { n1: 'act:other', n2: null },
        openPlacementOnNodes: true,
        clusterStateOk: false,
        nodes: { n1: { reachable: false }, n2: { reachable: null } },
      }),
    });
    expect(kinds(result)).toEqual([
      'mode',
      'unsupported',
      'stale',
      'node_locked',
      'placement_open',
      'cluster_state',
      'unhealthy_node',
      'unknown',
    ]);
  });
});
