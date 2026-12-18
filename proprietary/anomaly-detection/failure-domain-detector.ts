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
  /**
   * Where the advice puts the new replica. `zone` on a host finding whose shard is also in one
   * zone: a replica on another host of the same zone would leave the zone finding in place.
   */
  spreadTo?: FailureDomainLevel;
}

export type FailureDomainRisk = QuorumRisk | ShardRisk;

/** `undecided` while a node is suspected or joining: a failover may be about to change the layout. */
export type FailureDomainRead =
  | { state: 'undecided' }
  | {
      state: 'read';
      risks: FailureDomainRisk[];
      /** False when a node had no zone, so nothing was decided about zones on this read. */
      zonesKnown: boolean;
    };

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

/** One level hosts or zones are judged at. */
interface Level {
  level: FailureDomainLevel;
  domainOf: (node: ClusterNode) => string;
  domains: ReadonlySet<string>;
}

function levelOf(
  level: FailureDomainLevel,
  domainOf: Level['domainOf'],
  nodes: readonly ClusterNode[],
): Level | undefined {
  const domains = new Set(nodes.map(domainOf));
  // With one host or zone in all there is nothing to spread over.
  return domains.size < 2 ? undefined : { level, domainOf, domains };
}

const votesNeededOf = (voters: number) => Math.floor(voters / 2) + 1;

/**
 * The most primaries one domain of `level` can hold and still leave a majority when it is lost,
 * or undefined when the level is not judged or its domains cannot be laid out to survive it.
 */
function limitOf(level: Level | undefined, voters: number): number | undefined {
  if (!level) return undefined;
  const most = voters - votesNeededOf(voters);
  return level.domains.size * most < voters ? undefined : most;
}

function primariesPer(level: Level, voters: readonly ClusterNode[]): Map<string, number> {
  const counts = new Map<string, number>([...level.domains].map((domain) => [domain, 0]));
  for (const voter of voters) {
    const domain = level.domainOf(voter);
    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }
  return counts;
}

/**
 * Quorum risks at `own`. The advice is checked against `other` too, the zones for a host
 * finding and the hosts for a zone finding: a promotion never takes the other level past its
 * limit, and one that takes a primary out of a crowded domain of the other level comes first.
 */
function quorumRisks(
  own: Level,
  other: Level | undefined,
  voters: readonly ClusterNode[],
  replicasOf: ReadonlyMap<string, ClusterNode[]>,
): QuorumRisk[] {
  const votesNeeded = votesNeededOf(voters.length);
  const most = limitOf(own, voters.length);
  if (most === undefined) return [];
  const otherMost = limitOf(other, voters.length);
  const cross = other && otherMost !== undefined ? { level: other, most: otherMost } : undefined;
  const counts = primariesPer(own, voters);
  const otherCounts = cross ? primariesPer(cross.level, voters) : new Map<string, number>();
  const count = (domain: string) => counts.get(domain) ?? 0;
  const otherCount = (domain: string) => otherCounts.get(domain) ?? 0;
  // Moving a primary inside one domain of the other level leaves that level as it was.
  const fitsOther = (replica: ClusterNode, primary: ClusterNode) => {
    if (!cross) return true;
    const into = cross.level.domainOf(replica);
    return into === cross.level.domainOf(primary) || otherCount(into) < cross.most;
  };
  const relievesOther = (replica: ClusterNode, primary: ClusterNode) => {
    if (!cross) return false;
    const from = cross.level.domainOf(primary);
    return cross.level.domainOf(replica) !== from && otherCount(from) > cross.most;
  };
  const risks: QuorumRisk[] = [];
  for (const domain of [...own.domains].sort(compare)) {
    const primaries = voters.filter((voter) => own.domainOf(voter) === domain);
    if (primaries.length <= most) continue;
    const failovers: FailureDomainFailover[] = [];
    const moved = new Set<string>();
    while (count(domain) > most) {
      // Every replica of every primary still here competes, so a promotion that also takes a
      // primary out of a crowded domain of the other level wins over one that does not.
      const [best] = primaries
        .filter((primary) => !moved.has(primary.id))
        .flatMap((primary) =>
          (replicasOf.get(primary.id) ?? [])
            .filter(
              (each) =>
                own.domainOf(each) !== domain &&
                count(own.domainOf(each)) < most &&
                fitsOther(each, primary),
            )
            .map((replica) => ({ primary, replica })),
        )
        .sort(
          (a, b) =>
            Number(relievesOther(b.replica, b.primary)) - Number(relievesOther(a.replica, a.primary)) ||
            count(own.domainOf(a.replica)) - count(own.domainOf(b.replica)) ||
            (cross
              ? otherCount(cross.level.domainOf(a.replica)) - otherCount(cross.level.domainOf(b.replica))
              : 0) ||
            compare(a.primary.id, b.primary.id) ||
            compare(a.replica.id, b.replica.id),
        );
      if (!best) break;
      const { primary, replica } = best;
      moved.add(primary.id);
      failovers.push({ replica: named(replica), primary: named(primary) });
      counts.set(domain, count(domain) - 1);
      counts.set(own.domainOf(replica), count(own.domainOf(replica)) + 1);
      if (cross) {
        const from = cross.level.domainOf(primary);
        const into = cross.level.domainOf(replica);
        if (from !== into) {
          otherCounts.set(from, otherCount(from) - 1);
          otherCounts.set(into, otherCount(into) + 1);
        }
      }
    }
    risks.push({
      kind: 'quorum',
      level: own.level,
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

function shardRisks(
  { level, domainOf }: Level,
  voters: readonly ClusterNode[],
  replicasOf: ReadonlyMap<string, ClusterNode[]>,
): ShardRisk[] {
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
  // Loopback addresses are a cluster on one developer machine.
  const hosts = nodes.some((node) => isLoopback(hostOf(node)))
    ? undefined
    : levelOf('host', hostOf, nodes);
  // A node without a zone could be anywhere, so the zones are judged only when every node has one.
  const zonesKnown = nodes.every((node) => node.availabilityZone);
  const zones = zonesKnown
    ? levelOf('zone', (node) => node.availabilityZone as string, nodes)
    : undefined;
  const risksAt = (own: Level | undefined, other: Level | undefined): FailureDomainRisk[] =>
    own
      ? [...quorumRisks(own, other, voters, replicasOf), ...shardRisks(own, voters, replicasOf)]
      : [];
  const byHost = risksAt(hosts, zones);
  const byZone = risksAt(zones, hosts);

  // A host is in a zone: what a lost host takes down, its zone takes down too. A zone finding is
  // left out only when a host finding already says it and its advice fixes the zone as well.
  const zoneOf = new Map(nodes.map((node) => [node.id, node.availabilityZone]));
  const zoneMost = limitOf(zones, voters.length);
  const hostQuorum = byHost.filter((risk): risk is QuorumRisk => risk.kind === 'quorum');
  const covered = (risk: FailureDomainRisk): boolean => {
    if (risk.kind === 'shard') {
      return byHost.some((host) => host.kind === 'shard' && host.primary.id === risk.primary.id);
    }
    if (zoneMost === undefined) return false;
    const inZone = hostQuorum.filter((host) =>
      host.primaries.some((primary) => zoneOf.get(primary.id) === risk.domain),
    );
    if (inZone.length === 0) return false;
    const advice = hostQuorum.flatMap((host) => host.failovers);
    const leaving = advice.filter(
      ({ primary, replica }) =>
        zoneOf.get(primary.id) === risk.domain && zoneOf.get(replica.id) !== risk.domain,
    ).length;
    const arriving = advice.filter(
      ({ primary, replica }) =>
        zoneOf.get(primary.id) !== risk.domain && zoneOf.get(replica.id) === risk.domain,
    ).length;
    return risk.primaries.length - leaving + arriving <= zoneMost;
  };
  const zoneShards = new Set(
    byZone
      .filter((risk): risk is ShardRisk => risk.kind === 'shard')
      .map((risk) => risk.primary.id),
  );
  // The host finding stands in for the zone finding, so its advice has to fix both.
  const hostRisks = byHost.map((risk) =>
    risk.kind === 'shard' && zoneShards.has(risk.primary.id)
      ? { ...risk, spreadTo: 'zone' as const }
      : risk,
  );
  return {
    state: 'read',
    risks: [...hostRisks, ...byZone.filter((risk) => !covered(risk))],
    zonesKnown,
  };
}

/** Stays the same through a failover inside the domain, so one layout raises one event. */
export function failureDomainSignature(risk: FailureDomainRisk): string {
  if (risk.kind === 'quorum') return `quorum|${risk.level}|${risk.domain}`;
  const members = [risk.primary, ...risk.replicas].map((node) => node.id).sort(compare);
  return `shard|${risk.level}|${members.join(',')}`;
}

/** The level a signature was found at, `host` or `zone`. */
export function failureDomainLevelOf(signature: string): FailureDomainLevel | undefined {
  const level = signature.split('|')[1];
  return level === 'host' || level === 'zone' ? level : undefined;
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
      `Give the shard a replica on another ${risk.spreadTo ?? risk.level}.`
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
