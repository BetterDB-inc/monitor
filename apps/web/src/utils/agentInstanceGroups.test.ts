import { describe, it, expect } from 'vitest';
import type { AgentIdentity } from '@betterdb/shared';
import {
  compareNodeNames,
  groupByInstance,
  instanceClusterLabel,
  instanceGroupKey,
  instanceGroupLabel,
  instanceNodeName,
  spansClusters,
} from './agentInstanceGroups';

function identity(over: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    platform: 'openeverest',
    cluster: 'main',
    namespace: 'databases',
    instance: 'orders',
    node: 'n0',
    ...over,
  };
}

function item(id: string, over?: Partial<AgentIdentity>) {
  return { id, agentIdentity: over === undefined ? undefined : identity(over) };
}

describe('agentInstanceGroups', () => {
  it('keys a group by cluster id, namespace and instance, falling back to the cluster name', () => {
    expect(instanceGroupKey(identity({ clusterId: 'uid-1' }))).not.toBe(
      instanceGroupKey(identity({ clusterId: 'uid-2' })),
    );
    expect(instanceGroupKey(identity({ namespace: 'staging' }))).not.toBe(instanceGroupKey(identity()));
    expect(instanceGroupKey(identity({ instance: 'sessions' }))).not.toBe(instanceGroupKey(identity()));
    expect(instanceGroupKey(identity({ cluster: 'east' }))).not.toBe(instanceGroupKey(identity()));
    expect(instanceGroupKey(identity({ node: 'n1', nodeName: 'x', role: 'replica' }))).toBe(
      instanceGroupKey(identity()),
    );
  });

  it('labels a group namespace/instance and a node by its pod name, falling back to the node key', () => {
    expect(instanceGroupLabel(identity())).toBe('databases/orders');
    expect(instanceNodeName(identity({ nodeName: 'valkey-orders-0-0-0' }))).toBe('valkey-orders-0-0-0');
    expect(instanceNodeName(identity({ node: '10.0.0.1:6379' }))).toBe('10.0.0.1:6379');
  });

  it('tells whether identified items span more than one cluster', () => {
    expect(spansClusters([item('a', {}), item('b', { node: 'n1' }), item('c')])).toBe(false);
    expect(spansClusters([item('a', {}), item('b', { cluster: 'east' })])).toBe(true);
    expect(spansClusters([item('a', { clusterId: 'u1' }), item('b', { clusterId: 'u2' })])).toBe(true);
  });

  it('groups identified items at the place of their first member, ordering nodes by pod name', () => {
    const items = [
      item('plain-1'),
      item('o-1', { node: 'b', nodeName: 'valkey-orders-1-0-0' }),
      item('s-0', { instance: 'sessions', node: 'c', nodeName: 'valkey-sessions-0-0-0' }),
      item('o-0', { node: 'a', nodeName: 'valkey-orders-0-0-0' }),
      item('plain-2'),
      item('o-10', { node: 'd', nodeName: 'valkey-orders-10-0-0' }),
      item('o-2', { node: 'e', nodeName: 'valkey-orders-2-0-0' }),
    ];

    const entries = groupByInstance(items);

    expect(entries.map((e) => (e.kind === 'single' ? e.item.id : e.members.map((m) => m.id)))).toEqual([
      'plain-1',
      ['o-0', 'o-1', 'o-2', 'o-10'],
      ['s-0'],
      'plain-2',
    ]);
    const orders = entries[1];
    expect(orders.kind === 'instance' && orders.identity.instance).toBe('orders');
  });

  it('adds a short cluster id to the cluster name only when two clusters share that name', () => {
    const a = item('a', { clusterId: '9336879f-70a0-49ff-8b7d-c52428770aa1' });
    const b = item('b', { clusterId: '1c0ffee0-1111-2222-3333-444455556666' });
    const other = item('c', { clusterId: 'aaaaaaaa-0000-0000-0000-000000000000', cluster: 'east' });
    const sessions = item('d', { clusterId: '1c0ffee0-1111-2222-3333-444455556666', instance: 'sessions' });
    const all = [a, b, other, sessions];
    expect(instanceClusterLabel(a.agentIdentity!, all)).toBe('main (9336879f)');
    expect(instanceClusterLabel(b.agentIdentity!, all)).toBe('main (1c0ffee0)');
    expect(instanceClusterLabel(other.agentIdentity!, all)).toBe('east');
    expect(instanceClusterLabel(sessions.agentIdentity!, all)).toBe('main (1c0ffee0)');
    expect(instanceClusterLabel(sessions.agentIdentity!, [a, sessions])).toBe('main (1c0ffee0)');
    expect(instanceClusterLabel(sessions.agentIdentity!, [sessions, other])).toBe('main');
    expect(instanceClusterLabel(a.agentIdentity!, [a, item('e', { clusterId: a.agentIdentity!.clusterId, node: 'n9' })])).toBe('main');
  });

  it('orders members by a given comparison, falling back to pod name order', () => {
    const items = [
      { ...item('o-2', { node: 'e', nodeName: 'valkey-orders-2-0-0' }), mem: 5 },
      { ...item('o-0', { node: 'a', nodeName: 'valkey-orders-0-0-0' }), mem: 1 },
      { ...item('o-1', { node: 'b', nodeName: 'valkey-orders-1-0-0' }), mem: 5 },
      { ...item('o-10', { node: 'd', nodeName: 'valkey-orders-10-0-0' }), mem: 9 },
    ];
    const [group] = groupByInstance(items, (x, y) => y.mem - x.mem || compareNodeNames(x, y));
    expect(group.kind === 'instance' && group.members.map((m) => m.id)).toEqual(['o-10', 'o-1', 'o-2', 'o-0']);
  });

  it('never merges same-named instances from different namespaces or clusters', () => {
    const entries = groupByInstance([
      item('a', { node: 'a' }),
      item('b', { node: 'b', namespace: 'staging' }),
      item('c', { node: 'c', clusterId: 'other' }),
    ]);
    expect(entries.map((e) => (e.kind === 'instance' ? e.members.map((m) => m.id) : e.item.id))).toEqual([
      ['a'],
      ['b'],
      ['c'],
    ]);
  });
});
