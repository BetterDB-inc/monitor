import type { ClusterNode } from '@app/common/types/metrics.types';
import {
  describeFailureDomainRisk,
  detectFailureDomainRisks,
  failureDomainLevelOf,
  failureDomainSignature,
  type FailureDomainRisk,
} from '../failure-domain-detector';

type Spec = [id: string, host: string, role: 'master' | string, zone?: string];

function cluster(...specs: Spec[]): ClusterNode[] {
  let primaries = 0;
  return specs.map(([id, host, role, availabilityZone], index) => {
    const master = role === 'master';
    const slots = master ? [[primaries * 1000, primaries++ * 1000 + 999]] : [];
    return {
      id,
      address: `${host}:${6379 + index}@16379`,
      flags: [master ? 'master' : 'slave'],
      master: master ? '-' : role,
      pingSent: 0,
      pongReceived: 0,
      configEpoch: 1,
      linkState: 'connected',
      slots,
      ...(availabilityZone ? { availabilityZone } : {}),
    };
  });
}

const risks = (nodes: ClusterNode[]): FailureDomainRisk[] => {
  const read = detectFailureDomainRisks(nodes);
  if (read.state !== 'read') throw new Error('undecided');
  return read.risks;
};

const signatures = (nodes: ClusterNode[]) => risks(nodes).map(failureDomainSignature);
const quorumSignatures = (nodes: ClusterNode[]) =>
  signatures(nodes).filter((signature) => signature.startsWith('quorum|'));

// Three machines, each with one primary and the replica of the next one's.
const SPREAD = cluster(
  ['a', '10.0.0.1', 'master'],
  ['b', '10.0.0.2', 'master'],
  ['c', '10.0.0.3', 'master'],
  ['a2', '10.0.0.2', 'a'],
  ['b2', '10.0.0.3', 'b'],
  ['c2', '10.0.0.1', 'c'],
);

// The same after the first machine restarted: a2 was promoted, so two primaries are on .2.
const AFTER_FAILOVER = cluster(
  ['a2', '10.0.0.2', 'master'],
  ['b', '10.0.0.2', 'master'],
  ['c', '10.0.0.3', 'master'],
  ['a', '10.0.0.1', 'a2'],
  ['b2', '10.0.0.3', 'b'],
  ['c2', '10.0.0.1', 'c'],
);

describe('detectFailureDomainRisks', () => {
  it('finds nothing on a cluster that survives the loss of any host', () => {
    expect(risks(SPREAD)).toEqual([]);
  });

  it('finds the machine a failover left two of three primaries on, and the way back', () => {
    const [risk, ...others] = risks(AFTER_FAILOVER);

    expect(others).toEqual([]);
    expect(risk).toMatchObject({
      kind: 'quorum',
      level: 'host',
      domain: '10.0.0.2',
      voters: 3,
      votesNeeded: 2,
      failovers: [{ replica: { id: 'a' }, primary: { id: 'a2' } }],
      failoversSuffice: true,
    });
    expect(describeFailureDomainRisk(risk)).toBe(
      'WARNING: Losing host 10.0.0.2 would take the whole cluster down. It runs 2 of the 3 primaries ' +
        '(10.0.0.2:6379 and 10.0.0.2:6380), and the 1 left could not elect replacements: a failover ' +
        'needs 2 votes. A layout like this is usually left behind by a failover. Run CLUSTER FAILOVER ' +
        'on 10.0.0.1:6382 (replica of 10.0.0.2:6379) to spread them.',
    );
  });

  it('does not move a primary onto a host that would then be the next one over', () => {
    // b2 is on .3, which already has c: promoting it only moves the problem.
    const nodes = AFTER_FAILOVER.filter((node) => node.id !== 'a');
    const [risk] = risks(nodes);
    expect(risk).toMatchObject({ kind: 'quorum', failovers: [], failoversSuffice: false });
    expect(describeFailureDomainRisk(risk)).toContain(
      'No primary there has a replica on a host with room for another primary, so add one.',
    );
  });

  it('finds a shard whose copies are all on one host', () => {
    const nodes = cluster(
      ['a', '10.0.0.1', 'master'],
      ['b', '10.0.0.2', 'master'],
      ['c', '10.0.0.3', 'master'],
      ['a2', '10.0.0.1', 'a'],
      ['b2', '10.0.0.3', 'b'],
      ['c2', '10.0.0.1', 'c'],
    );
    const [risk, ...others] = risks(nodes);
    expect(others).toEqual([]);
    expect(describeFailureDomainRisk(risk)).toBe(
      'WARNING: Losing host 10.0.0.1 would take every copy of slots 0-999 with it: the primary ' +
        '10.0.0.1:6379 and its only replica 10.0.0.1:6382 are all there. Give the shard a replica on ' +
        'another host.',
    );
  });

  it('says nothing about a shard without replicas, or an empty primary', () => {
    const nodes = cluster(
      ['a', '10.0.0.1', 'master'],
      ['b', '10.0.0.2', 'master'],
      ['c', '10.0.0.3', 'master'],
      ['d', '10.0.0.3', 'master'],
    );
    nodes[3].slots = [];
    expect(risks(nodes)).toEqual([]);
  });

  describe('a layout that cannot be avoided', () => {
    it('is not reported for two hosts and three primaries', () => {
      const nodes = cluster(
        ['a', '10.0.0.1', 'master'],
        ['b', '10.0.0.1', 'master'],
        ['c', '10.0.0.2', 'master'],
        ['a2', '10.0.0.2', 'a'],
        ['b2', '10.0.0.2', 'b'],
        ['c2', '10.0.0.1', 'c'],
      );
      expect(risks(nodes)).toEqual([]);
    });

    it('is not reported for a cluster on one host, or on loopback addresses', () => {
      const on = (host: string) =>
        cluster(
          ['a', host, 'master'],
          ['b', host, 'master'],
          ['c', host, 'master'],
          ['a2', host, 'a'],
        );
      expect(risks(on('10.0.0.1'))).toEqual([]);
      const mixed = on('127.0.0.1');
      mixed[2].address = '127.0.0.2:7000@17000';
      expect(risks(mixed)).toEqual([]);
    });
  });

  describe('zones', () => {
    // Pods have an address each, so only the zone says what is lost together.
    const pods = (zones: string[], primaries: string[]) =>
      cluster(
        ...zones.map((zone, index): Spec => {
          const id = `n${index}`;
          return primaries.includes(id)
            ? [id, `10.1.0.${index}`, 'master', zone]
            : [id, `10.1.0.${index}`, primaries[index - primaries.length], zone];
        }),
      );

    it('finds the zone that holds the majority', () => {
      const nodes = pods(['z1', 'z1', 'z2', 'z2', 'z3', 'z3'], ['n0', 'n1', 'n2']);
      expect(signatures(nodes)).toEqual(['quorum|zone|z1']);
    });

    it('is quiet when one node has no zone, and says the zones were not known', () => {
      const nodes = pods(['z1', 'z1', 'z2', 'z2', 'z3', 'z3'], ['n0', 'n1', 'n2']);
      delete nodes[5].availabilityZone;
      expect(detectFailureDomainRisks(nodes)).toEqual({
        state: 'read',
        risks: [],
        zonesKnown: false,
        covered: [],
      });
    });
    it('says the zones were known when every node has one', () => {
      const nodes = pods(['z1', 'z2', 'z3', 'z1', 'z2', 'z3'], ['n0', 'n1', 'n2']);
      const read = detectFailureDomainRisks(nodes);
      expect(read).toMatchObject({ state: 'read', zonesKnown: true });
    });
    it('does not promote a replica into a zone that would then be the next one over', () => {
      // Two of three primaries on h1 in z1. a has a replica in z2, which already holds c, and
      // one in z3. Promoting the z2 one fixes the host and moves the zone risk to z2.
      const nodes = cluster(
        ['a', 'h1', 'master', 'z1'],
        ['b', 'h1', 'master', 'z1'],
        ['c', 'h2', 'master', 'z2'],
        ['a2', 'h3', 'a', 'z2'],
        ['a3', 'h4', 'a', 'z3'],
        ['b2', 'h2', 'b', 'z2'],
        ['c2', 'h4', 'c', 'z3'],
      );
      const [risk, ...others] = risks(nodes);
      expect(risk).toMatchObject({
        kind: 'quorum',
        level: 'host',
        domain: 'h1',
        failovers: [{ replica: { id: 'a3' }, primary: { id: 'a' } }],
        failoversSuffice: true,
      });
      // The promotion takes a primary out of z1 as well, so the host warning says it all.
      expect(others).toEqual([]);
    });
    it('keeps the zone warning when the host advice stays inside the zone', () => {
      // The only replica of a is on h3, also in z1: promoting it fixes h1, not z1.
      const nodes = cluster(
        ['a', 'h1', 'master', 'z1'],
        ['b', 'h1', 'master', 'z1'],
        ['c', 'h2', 'master', 'z2'],
        ['a2', 'h3', 'a', 'z1'],
        ['b2', 'h2', 'b', 'z2'],
        ['c2', 'h4', 'c', 'z3'],
      );
      expect(quorumSignatures(nodes)).toEqual(['quorum|host|h1', 'quorum|zone|z1']);
      const [host] = risks(nodes);
      expect(host).toMatchObject({ failovers: [{ replica: { id: 'a2' } }] });
    });
    it('picks the one failover that fixes both the host and the zone', () => {
      // As above, and b has a replica b3 on h5 in z3. Promoting a2 fixes h1 and leaves z1
      // crowded; promoting b3 fixes both, so it wins over the primary that comes first by id.
      const nodes = cluster(
        ['a', 'h1', 'master', 'z1'],
        ['b', 'h1', 'master', 'z1'],
        ['c', 'h2', 'master', 'z2'],
        ['a2', 'h3', 'a', 'z1'],
        ['b2', 'h2', 'b', 'z2'],
        ['b3', 'h5', 'b', 'z3'],
        ['c2', 'h4', 'c', 'z3'],
      );
      const [risk] = risks(nodes);
      expect(risk).toMatchObject({
        kind: 'quorum',
        level: 'host',
        domain: 'h1',
        failovers: [{ replica: { id: 'b3' }, primary: { id: 'b' } }],
        failoversSuffice: true,
      });
      // The zone quorum is covered by the host advice; the shard of a is still in z1 alone.
      expect(quorumSignatures(nodes)).toEqual(['quorum|host|h1']);
    });
    it('keeps the zone warning when the host advice fixes too little of the zone', () => {
      // Five primaries: three on H1 and one on H2, all in z1, and one on H3 in z2. Fixing H1
      // with the replica on H2 leaves four primaries in z1, where two is the most.
      const nodes = cluster(
        ['p1', 'H1', 'master', 'z1'],
        ['p2', 'H1', 'master', 'z1'],
        ['p3', 'H1', 'master', 'z1'],
        ['p4', 'H2', 'master', 'z1'],
        ['p5', 'H3', 'master', 'z2'],
        ['r1', 'H2', 'p1', 'z1'],
        ['r5', 'H4', 'p5', 'z3'],
      );
      expect(quorumSignatures(nodes)).toEqual(['quorum|host|H1', 'quorum|zone|z1']);
    });
    it('asks for a replica in another zone when the copies of a shard share host and zone', () => {
      const nodes = cluster(
        ['a', 'h1', 'master', 'z1'],
        ['b', 'h2', 'master', 'z2'],
        ['c', 'h3', 'master', 'z3'],
        ['a2', 'h1', 'a', 'z1'],
        ['b2', 'h3', 'b', 'z3'],
        ['c2', 'h2', 'c', 'z2'],
      );
      const [risk, ...others] = risks(nodes);
      expect(others).toEqual([]);
      expect(risk).toMatchObject({ kind: 'shard', level: 'host', spreadTo: 'zone' });
      expect(describeFailureDomainRisk(risk)).toMatch(
        /Give the shard a replica on another zone\.$/,
      );
    });

    it('says a risk once, on the host, when the host is inside the zone', () => {
      const zones: Record<string, string> = {
        '10.0.0.1': 'z1',
        '10.0.0.2': 'z2',
        '10.0.0.3': 'z3',
      };
      const nodes = AFTER_FAILOVER.map((node) => ({
        ...node,
        availabilityZone: zones[node.address.split(':')[0]],
      }));
      expect(signatures(nodes)).toEqual(['quorum|host|10.0.0.2']);
    });
  });

  it('counts a node that is down as gone, with the host it was the last one on', () => {
    const down = (host: string) =>
      AFTER_FAILOVER.map((node) =>
        node.address.startsWith(host) ? { ...node, flags: [...node.flags, 'fail'] } : node,
      );
    // Two hosts are left for three primaries: nothing can be laid out better until .1 is back.
    expect(risks(down('10.0.0.1'))).toEqual([]);

    const four = [
      ...AFTER_FAILOVER,
      ...cluster(['x', '10.0.0.4', 'a2']).map((node) => ({ ...node, slots: [] })),
    ];
    four[3] = { ...four[3], flags: ['slave', 'fail'] };
    const [risk] = risks(four);
    expect(risk.kind === 'quorum' && risk.failovers.map(({ replica }) => replica.id)).toEqual([
      'x',
    ]);
  });

  it.each(['fail?', 'handshake'])('waits while a node is %s', (flag) => {
    const nodes = AFTER_FAILOVER.map((node, index) =>
      index === 3 ? { ...node, flags: [...node.flags, flag] } : node,
    );
    expect(detectFailureDomainRisks(nodes)).toEqual({ state: 'undecided' });
  });

  it('reads IPv6 addresses', () => {
    const nodes = AFTER_FAILOVER.map((node) => ({
      ...node,
      address: node.address.replace(/^10\.0\.0\.(\d)/, '[fd00::$1]'),
    }));
    expect(signatures(nodes)).toEqual(['quorum|host|fd00::2']);
  });

  it('suggests one failover per primary over the limit', () => {
    const nodes = cluster(
      ['a', '10.0.0.1', 'master'],
      ['b', '10.0.0.1', 'master'],
      ['c', '10.0.0.1', 'master'],
      ['d', '10.0.0.1', 'master'],
      ['e', '10.0.0.2', 'master'],
      ['a2', '10.0.0.2', 'a'],
      ['b2', '10.0.0.3', 'b'],
      ['c2', '10.0.0.3', 'c'],
      ['d2', '10.0.0.3', 'd'],
      ['e2', '10.0.0.3', 'e'],
    );
    const [risk] = risks(nodes);
    // Five primaries need three votes, so a host may hold two.
    expect(risk).toMatchObject({ failoversSuffice: true, votesNeeded: 3 });
    // b2 goes to .3, which has no primary yet, before a2 goes to .2, which has e.
    expect(risk.kind === 'quorum' && risk.failovers.map(({ replica }) => replica.id)).toEqual([
      'b2',
      'a2',
    ]);
  });

  it('looks past the best failover when it would block the only complete plan', () => {
    // Three primaries on h1, so two have to leave. a2 wins on its own, but it fills h2, the
    // only host b could move to. a3 and b2 together fix h1, and z1 with it.
    const nodes = cluster(
      ['a', 'h1', 'master', 'z1'],
      ['b', 'h1', 'master', 'z1'],
      ['c', 'h1', 'master', 'z2'],
      ['a2', 'h2', 'a', 'z3'],
      ['a3', 'h3', 'a', 'z1'],
      ['b2', 'h2', 'b', 'z3'],
    );
    const read = detectFailureDomainRisks(nodes);
    if (read.state !== 'read') throw new Error('undecided');
    const [risk, ...others] = read.risks;
    expect(others).toEqual([]);
    expect(risk).toMatchObject({
      kind: 'quorum',
      level: 'host',
      domain: 'h1',
      failoversSuffice: true,
    });
    expect(risk.kind === 'quorum' && risk.failovers.map(({ replica }) => replica.id)).toEqual([
      'b2',
      'a3',
    ]);
    expect(read.covered).toEqual([{ signature: 'quorum|zone|z1', by: ['quorum|host|h1'] }]);
  });

  it('counts a primary that is down towards the majority', () => {
    // Six primaries own slots and p6 is down, so a failover needs 4 of the 5 left: a host may
    // hold only one, and losing H1 with two would leave 3.
    const nodes = cluster(
      ['p1', 'H1', 'master'],
      ['p2', 'H1', 'master'],
      ['p3', 'H2', 'master'],
      ['p4', 'H3', 'master'],
      ['p5', 'H4', 'master'],
      ['p6', 'H5', 'master'],
      ['r1', 'H6', 'p1'],
      ['r3', 'H5', 'p3'],
    );
    nodes[5] = { ...nodes[5], flags: ['master', 'fail'] };
    const [risk, ...others] = risks(nodes);
    expect(others).toEqual([]);
    expect(risk).toMatchObject({
      kind: 'quorum',
      domain: 'H1',
      voters: 6,
      votesNeeded: 4,
      down: 1,
      failovers: [{ replica: { id: 'r1' }, primary: { id: 'p1' } }],
      failoversSuffice: true,
    });
    expect(describeFailureDomainRisk(risk)).toContain(
      'the 3 left, with 1 more down, could not elect replacements: a failover needs 4 votes.',
    );
  });

  it('does not judge the zones of a cluster that is all on loopback', () => {
    const nodes = cluster(
      ['a', '127.0.0.1', 'master', 'z1'],
      ['b', '127.0.0.1', 'master', 'z1'],
      ['c', '127.0.0.1', 'master', 'z2'],
      ['a2', '127.0.0.1', 'a', 'z3'],
    );
    expect(risks(nodes)).toEqual([]);
  });

  it('says where a new replica has to go when both hosts and zones are judged', () => {
    // The replica of a is on an empty host, but in z2, which already holds c.
    const nodes = cluster(
      ['a', 'H1', 'master', 'z1'],
      ['b', 'H1', 'master', 'z1'],
      ['c', 'H2', 'master', 'z2'],
      ['a2', 'H3', 'a', 'z2'],
      ['c2', 'H4', 'c', 'z3'],
    );
    const [host] = risks(nodes);
    expect(host).toMatchObject({ kind: 'quorum', level: 'host', failovers: [], within: 'zone' });
    expect(describeFailureDomainRisk(host)).toContain(
      'No replica of a primary there can take over without crowding another host or zone, so add ' +
        'one on a host and in a zone that each have room for another primary.',
    );
  });

  it('keeps the signature of a shard through a failover inside its host', () => {
    const before = cluster(['a', 'h1', 'master'], ['a2', 'h1', 'a'], ['b', 'h2', 'master']);
    const after = cluster(['a2', 'h1', 'master'], ['a', 'h1', 'a2'], ['b', 'h2', 'master']);
    expect(signatures(before)).toEqual(signatures(after));
  });
});
describe('failureDomainLevelOf', () => {
  it.each([
    ['quorum|host|10.0.0.2', 'host'],
    ['quorum|zone|z1', 'zone'],
    ['shard|zone|a,a2', 'zone'],
    ['something else', undefined],
  ])('reads the level of %s', (signature, level) => {
    expect(failureDomainLevelOf(signature)).toBe(level);
  });
});
