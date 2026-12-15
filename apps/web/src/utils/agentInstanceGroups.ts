import type { AgentIdentity } from '@betterdb/shared';

interface WithIdentity {
  agentIdentity?: AgentIdentity;
}

export type InstanceEntry<T> =
  | { kind: 'single'; item: T }
  | { kind: 'instance'; key: string; identity: AgentIdentity; members: T[] };

function clusterOf(identity: AgentIdentity): string {
  return identity.clusterId || identity.cluster;
}

export function instanceGroupKey(identity: AgentIdentity): string {
  return [clusterOf(identity), identity.namespace, identity.instance].join('\0');
}

export function instanceGroupLabel(identity: AgentIdentity): string {
  return `${identity.namespace}/${identity.instance}`;
}

export function instanceNodeName(identity: AgentIdentity): string {
  return identity.nodeName || identity.node;
}

export function spansClusters(items: WithIdentity[]): boolean {
  const clusters = new Set<string>();
  for (const item of items) {
    if (item.agentIdentity) {
      clusters.add(clusterOf(item.agentIdentity));
    }
  }
  return clusters.size > 1;
}

export function instanceClusterLabel(identity: AgentIdentity, items: WithIdentity[]): string {
  const collides = items.some((item) => {
    const other = item.agentIdentity;
    return (
      other !== undefined &&
      other.cluster === identity.cluster &&
      other.namespace === identity.namespace &&
      other.instance === identity.instance &&
      clusterOf(other) !== clusterOf(identity)
    );
  });
  return collides && identity.clusterId ? `${identity.cluster} (${identity.clusterId.slice(0, 8)})` : identity.cluster;
}

export function nodeCount(count: number): string {
  return `${count} ${count === 1 ? 'node' : 'nodes'}`;
}

export function compareNodeNames(a: WithIdentity, b: WithIdentity): number {
  return instanceNodeName(a.agentIdentity!).localeCompare(instanceNodeName(b.agentIdentity!), undefined, {
    numeric: true,
  });
}

export function groupByInstance<T extends WithIdentity>(
  items: T[],
  compareMembers: (a: T, b: T) => number = compareNodeNames,
): InstanceEntry<T>[] {
  const entries: InstanceEntry<T>[] = [];
  const groups = new Map<string, Extract<InstanceEntry<T>, { kind: 'instance' }>>();
  for (const item of items) {
    const identity = item.agentIdentity;
    if (!identity) {
      entries.push({ kind: 'single', item });
      continue;
    }
    const key = instanceGroupKey(identity);
    const group = groups.get(key);
    if (group) {
      group.members.push(item);
      continue;
    }
    const created = { kind: 'instance' as const, key, identity, members: [item] };
    groups.set(key, created);
    entries.push(created);
  }
  for (const group of groups.values()) {
    group.members.sort(compareMembers);
  }
  return entries;
}
