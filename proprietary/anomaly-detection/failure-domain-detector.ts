import type { ClusterNode } from '@app/common/types/metrics.types';

/**
 * Finds a cluster that one lost machine or zone would take down, although the nodes it has
 * could be laid out to survive it.
 *
 * Two layouts do that:
 *
 *  1. `quorum`: one host or zone runs so many primaries that the ones left cannot elect a
 *     replacement. A failover needs the votes of a majority of the primaries that own slots.
 *     With three machines and three primaries, two primaries on one machine are enough: when
 *     it goes, the one left has one vote of the two it needs, and the whole cluster is down.
 *  2. `shard`: a primary and every replica of it are on one host or zone, so every copy of
 *     its slots goes with it.
 *
 * Clusters are set up spread out and drift away from it: each failover moves a primary to
 * wherever its replica is, and nothing moves it back. Nothing is wrong yet when it happens,
 * so no other detector sees it, and the next machine that fails is an outage instead of a
 * failover.
 *
 * Only a layout that the cluster's own hosts and zones could avoid is reported. Two zones can
 * never survive the loss of either one, so nothing is said about the quorum of a cluster in
 * two zones.
 */

export type FailureDomainLevel = 'host' | 'zone';

export interface FailureDomainNode {
  id: string;
  address: string;
}

/** A replica that would take a primary out of the crowded domain when it is promoted. */
export interface FailureDomainFailover {
  replica: FailureDomainNode;
  primary: FailureDomainNode;
}

export interface QuorumRisk {
  kind: 'quorum';
  level: FailureDomainLevel;
  domain: string;
  primaries: FailureDomainNode[];
  voters: number;
  votesNeeded: number;
  failovers: FailureDomainFailover[];
  /** False when promoting the replicas in `failovers` is not enough. */
  failoversSuffice: boolean;
}

export interface ShardRisk {
  kind: 'shard';
  level: FailureDomainLevel;
  domain: string;
  primary: FailureDomainNode;
  replicas: FailureDomainNode[];
  slots: number[][];
}

export type FailureDomainRisk = QuorumRisk | ShardRisk;

/** `undecided` while a node is suspected or joining: a failover may be about to change the layout. */
export type FailureDomainRead =
  | { state: 'undecided' }
  | { state: 'read'; risks: FailureDomainRisk[] };

const UNSETTLED = ['fail?', 'handshake'];
/** Not part of the layout: a node that is down holds nothing and can take nothing. */
const ABSENT = ['fail', 'noaddr'];

const flagged = (node: ClusterNode, flags: readonly string[]) =>
  flags.some((flag) => node.flags.includes(flag));

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function clientAddress(node: ClusterNode): string {
  return node.address.split('@')[0];
}

function hostOf(node: ClusterNode): string {
  const address = clientAddress(node);
  return address.slice(0, address.lastIndexOf(':')).replace(/^\[|\]$/g, '');
}

const isLoopback = (host: string) =>
  host === '' || host === 'localhost' || host === '::1' || host.startsWith('127.');

const named = (node: ClusterNode): FailureDomainNode => ({
  id: node.id,
  address: clientAddress(node),
});

interface Layout {
  level: FailureDomainLevel;
  domainOf: (node: ClusterNode) => string;
  voters: ClusterNode[];
  replicasOf: ReadonlyMap<string, ClusterNode[]>;
  domains: ReadonlySet<string>;
}

function quorumRisks({ level, domainOf, voters, replicasOf, domains }: Layout): QuorumRisk[] {
  const votesNeeded = Math.floor(voters.length / 2) + 1;
  // The most primaries a domain can hold and still leave a majority when it is lost.
  const most = voters.length - votesNeeded;
  if (domains.size * most < voters.length) return [];
  const held = new Map<string, ClusterNode[]>([...domains].map((domain) => [domain, []]));
  for (const voter of voters) held.get(domainOf(voter))?.push(voter);
  const counts = new Map([...held].map(([domain, primaries]) => [domain, primaries.length]));
  const count = (domain: string) => counts.get(domain) ?? 0;

  const risks: QuorumRisk[] = [];
  for (const domain of [...domains].sort(compare)) {
    const primaries = held.get(domain) ?? [];
    if (primaries.length <= most) continue;
    const failovers: FailureDomainFailover[] = [];
    for (const primary of primaries) {
      if (count(domain) <= most) break;
      const [replica] = (replicasOf.get(primary.id) ?? [])
        .filter((each) => domainOf(each) !== domain && count(domainOf(each)) < most)
        .sort((a, b) => count(domainOf(a)) - count(domainOf(b)) || compare(a.id, b.id));
      if (!replica) continue;
      failovers.push({ replica: named(replica), primary: named(primary) });
      counts.set(domain, count(domain) - 1);
      counts.set(domainOf(replica), count(domainOf(replica)) + 1);
    }
    risks.push({
      kind: 'quorum',
      level,
      domain,
      primaries: primaries.map(named),
      voters: voters.length,
      votesNeeded,
      failovers,
      failoversSuffice: count(domain) <= most,
    });
  }
  return risks;
}

function shardRisks({ level, domainOf, voters, replicasOf }: Layout): ShardRisk[] {
  return voters.flatMap((primary): ShardRisk[] => {
    const replicas = replicasOf.get(primary.id) ?? [];
    const domain = domainOf(primary);
    if (replicas.length === 0 || replicas.some((replica) => domainOf(replica) !== domain)) {
      return [];
    }
    return [
      {
        kind: 'shard',
        level,
        domain,
        primary: named(primary),
        replicas: replicas.map(named),
        slots: primary.slots,
      },
    ];
  });
}

export function detectFailureDomainRisks(listed: readonly ClusterNode[]): FailureDomainRead {
  if (listed.some((node) => flagged(node, UNSETTLED))) return { state: 'undecided' };
  const nodes = listed.filter((node) => !flagged(node, ABSENT));
  const voters = nodes
    .filter((node) => node.flags.includes('master') && node.slots.length > 0)
    .sort((a, b) => compare(a.id, b.id));
  const replicasOf = new Map<string, ClusterNode[]>();
  for (const node of [...nodes].sort((a, b) => compare(a.id, b.id))) {
    if (node.flags.includes('master')) continue;
    replicasOf.set(node.master, [...(replicasOf.get(node.master) ?? []), node]);
  }

  const risksAt = (level: FailureDomainLevel, domainOf: Layout['domainOf']) => {
    const domains = new Set(nodes.map(domainOf));
    // With one host or zone in all there is nothing to spread over.
    if (domains.size < 2) return [];
    const layout: Layout = { level, domainOf, voters, replicasOf, domains };
    return [...quorumRisks(layout), ...shardRisks(layout)];
  };

  // Loopback addresses are a cluster on one developer machine.
  const byHost = nodes.some((node) => isLoopback(hostOf(node))) ? [] : risksAt('host', hostOf);
  // A node without a zone could be anywhere, so the zones are judged only when every node has one.
  const byZone = nodes.every((node) => node.availabilityZone)
    ? risksAt('zone', (node) => node.availabilityZone as string)
    : [];

  // A host is in a zone: what a lost host takes down, its zone takes down too. Say it once.
  const zoneOf = new Map(nodes.map((node) => [node.id, node.availabilityZone]));
  const covered = (risk: FailureDomainRisk) =>
    byHost.some((host) =>
      risk.kind === 'shard'
        ? host.kind === 'shard' && host.primary.id === risk.primary.id
        : host.kind === 'quorum' && zoneOf.get(host.primaries[0].id) === risk.domain,
    );
  return { state: 'read', risks: [...byHost, ...byZone.filter((risk) => !covered(risk))] };
}

/** Stays the same through a failover inside the domain, so one layout raises one event. */
export function failureDomainSignature(risk: FailureDomainRisk): string {
  if (risk.kind === 'quorum') return `quorum|${risk.level}|${risk.domain}`;
  const members = [risk.primary, ...risk.replicas].map((node) => node.id).sort(compare);
  return `shard|${risk.level}|${members.join(',')}`;
}

function joined(parts: readonly string[]): string {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const slotText = (slots: readonly number[][]) =>
  slots.map(([from, to]) => (from === to ? String(from) : `${from}-${to}`)).join(', ');

export function describeFailureDomainRisk(risk: FailureDomainRisk): string {
  const where = `${risk.level} ${risk.domain}`;
  if (risk.kind === 'shard') {
    const copies = risk.replicas.length;
    return (
      `WARNING: Losing ${where} would take every copy of slots ${slotText(risk.slots)} with it: ` +
      `the primary ${risk.primary.address} and its ${copies === 1 ? 'only replica' : `${copies} replicas`} ` +
      `${joined(risk.replicas.map((replica) => replica.address))} are all there. ` +
      `Give the shard a replica on another ${risk.level}.`
    );
  }
  const left = risk.voters - risk.primaries.length;
  const advice =
    risk.failovers.length === 0
      ? `No primary there has a replica on a ${risk.level} with room for another primary, so add one.`
      : `Run CLUSTER FAILOVER on ${joined(
          risk.failovers.map(
            ({ replica, primary }) => `${replica.address} (replica of ${primary.address})`,
          ),
        )}${risk.failoversSuffice ? ' to spread them.' : `, and add a replica on another ${risk.level} for the rest.`}`;
  return (
    `WARNING: Losing ${where} would take the whole cluster down. It runs ${risk.primaries.length} of the ` +
    `${risk.voters} primaries (${joined(risk.primaries.map((primary) => primary.address))}), and ` +
    `the ${left} left could not elect replacements: a failover needs ${risk.votesNeeded} votes. ` +
    `A layout like this is usually left behind by a failover. ${advice}`
  );
}
