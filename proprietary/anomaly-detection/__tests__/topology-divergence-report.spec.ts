import type { ClusterNode } from '@app/common/types/metrics.types';
import type { DivergenceGroup, DivergenceKind, TrackedDisagreement } from '../topology-divergence';
import {
  DIVERGENCE_SEVERITY_BY_KIND,
  buildDivergenceDetail,
  buildPartialMembershipDetail,
  capDivergenceReport,
  closingPartialMembershipDetail,
  disagreementSeverity,
  disagreementsByFinding,
  divergenceMessage,
  divergenceSeverity,
  outranksSeverity,
  raisedDivergenceGroup,
  toDivergenceNode,
  type DivergenceDetailDisagreement,
  type TopologyDivergenceReport,
} from '../topology-divergence-report';
import type { PartialMembership } from '../partial-membership';
import { AnomalySeverity } from '../types';

function clusterNode(id: string, host: string, zone?: string, patch: Partial<ClusterNode> = {}): ClusterNode {
  return {
    id,
    address: `${host}:6379@16379`,
    flags: ['master'],
    master: '-',
    pingSent: 0,
    pongReceived: 0,
    configEpoch: 1,
    linkState: 'connected',
    slots: [],
    ...(zone ? { availabilityZone: zone } : {}),
    ...patch,
  };
}

const NODES = new Map<string, ClusterNode>(
  [
    clusterNode('a', '10.0.1.5', 'zone a', { shardId: 'shard-1' }),
    clusterNode('b', '10.0.2.7', 'zone b'),
    clusterNode('c', '10.0.3.2', 'zone c'),
    clusterNode('r', '10.0.9.9', undefined, { flags: ['slave'], master: 'a' }),
    ...Array.from({ length: 12 }, (_, i) => clusterNode(`n${i}`, `10.1.0.${i}`)),
  ].map((node) => [node.id, node]),
);

function tracked(kind: DivergenceKind, subject: string, patch: Partial<TrackedDisagreement> = {}): TrackedDisagreement {
  return {
    key: `${kind}:${subject}`,
    kind,
    subjectIds: [subject],
    positions: [
      { value: 'x', observers: ['a'] },
      { value: 'y', observers: ['b', 'c'] },
    ],
    firstSeenAt: 85000,
    lastSeenAt: 100000,
    rounds: 3,
    ...patch,
  };
}

function group(disagreements: TrackedDisagreement[], patch: Partial<DivergenceGroup> = {}): DivergenceGroup {
  return { signature: 'topology_divergence:a', dissent: ['a'], others: ['b', 'c'], disagreements, ...patch };
}

describe('toDivergenceNode', () => {
  it('names a node by id, address, role, shard and zone', () => {
    expect(toDivergenceNode('a', NODES)).toEqual({
      nodeId: 'a',
      address: '10.0.1.5:6379',
      role: 'primary',
      shardId: 'shard-1',
      availabilityZone: 'zone a',
    });
    expect(toDivergenceNode('r', NODES)).toEqual({ nodeId: 'r', address: '10.0.9.9:6379', role: 'replica' });
  });

  it('still names a node no view describes', () => {
    expect(toDivergenceNode('gone', NODES)).toEqual({ nodeId: 'gone', address: '', role: 'unknown' });
  });

  it('gives a node that is neither a primary nor a replica an unknown role, as events do', () => {
    const joining = clusterNode('j', '10.0.8.8', undefined, { flags: ['handshake'] });

    expect(toDivergenceNode('j', new Map([['j', joining]]))).toEqual({
      nodeId: 'j',
      address: '10.0.8.8:6379',
      role: 'unknown',
    });
  });
});

describe('divergenceMessage', () => {
  it('says who disagrees with whom, about what and for how long', () => {
    const disagreements = [
      ...Array.from({ length: 12 }, (_, i) => tracked('failure_flags', `n${i}`)),
      tracked('slot_owner', 'a|b', { subjectIds: ['a', 'b'], slots: [[0, 5460]] }),
      tracked('config_epoch', 'n1'),
      tracked('config_epoch', 'n2'),
    ];

    expect(divergenceMessage(group(disagreements), NODES, 100000)).toBe(
      'Cluster views diverge for 15s: 10.0.1.5:6379 (zone a) disagrees with 10.0.2.7:6379 (zone b), ' +
        '10.0.3.2:6379 (zone c) about the failure state of 12 nodes, the owner of slots 0-5460 ' +
        'and the config epoch of 2 nodes.',
    );
  });

  it('names the node when the disagreement is about one node', () => {
    expect(divergenceMessage(group([tracked('failure_flags', 'r')]), NODES, 100000)).toBe(
      'Cluster views diverge for 15s: 10.0.1.5:6379 (zone a) disagrees with 10.0.2.7:6379 (zone b), ' +
        '10.0.3.2:6379 (zone c) about the failure state of 10.0.9.9:6379.',
    );
    expect(divergenceMessage(group([tracked('membership', 'r')]), NODES, 100000)).toContain(
      'about whether 10.0.9.9:6379 is a member.',
    );
  });

  it('shortens long lists of nodes and slot ranges', () => {
    const others = Array.from({ length: 8 }, (_, i) => `n${i}`);
    const slots = [[0, 0], [5, 9], [20, 30], [40, 50], [60, 70]];
    const message = divergenceMessage(
      group([tracked('slot_owner', 'a|b', { subjectIds: ['a', 'b'], slots })], { others }),
      NODES,
      400000,
    );

    expect(message).toBe(
      'Cluster views diverge for 5m: 10.0.1.5:6379 (zone a) disagrees with 10.1.0.0:6379, 10.1.0.1:6379, ' +
        '10.1.0.2:6379, 10.1.0.3:6379, 10.1.0.4:6379 +3 more about the owner of slots 0, 5-9, 20-30 +2 more ranges.',
    );
  });

  it('falls back to the node id when no view gives an address', () => {
    expect(divergenceMessage(group([tracked('config_epoch', 'b')], { dissent: ['0123456789abcdef'] }), NODES, 100000))
      .toContain('01234567 disagrees with');
  });
});

describe('DIVERGENCE_SEVERITY_BY_KIND', () => {
  it('is critical for disputed slot owners and a warning for the rest', () => {
    expect(DIVERGENCE_SEVERITY_BY_KIND).toEqual({
      slot_owner: AnomalySeverity.CRITICAL,
      failure_flags: AnomalySeverity.WARNING,
      membership: AnomalySeverity.WARNING,
      config_epoch: AnomalySeverity.WARNING,
    });
  });
});

describe('outranksSeverity', () => {
  it('is true only for a strictly higher severity', () => {
    expect(outranksSeverity(AnomalySeverity.CRITICAL, AnomalySeverity.WARNING)).toBe(true);
    expect(outranksSeverity(AnomalySeverity.WARNING, AnomalySeverity.WARNING)).toBe(false);
    expect(outranksSeverity(AnomalySeverity.WARNING, AnomalySeverity.CRITICAL)).toBe(false);
  });
});

describe('divergenceSeverity', () => {
  it('takes the highest severity among the kinds in dispute', () => {
    const kinds: DivergenceKind[] = ['slot_owner', 'failure_flags', 'membership', 'config_epoch'];
    for (const kind of kinds) {
      expect(divergenceSeverity(group([tracked(kind, 'b')]))).toBe(DIVERGENCE_SEVERITY_BY_KIND[kind]);
    }
    expect(divergenceSeverity(group([tracked('config_epoch', 'b'), tracked('membership', 'c')]))).toBe(
      AnomalySeverity.WARNING,
    );
  });

  it('is critical when slot owners are in dispute and a warning otherwise', () => {
    expect(divergenceSeverity(group([tracked('failure_flags', 'b')]))).toBe(AnomalySeverity.WARNING);
    expect(
      divergenceSeverity(group([tracked('failure_flags', 'b'), tracked('slot_owner', 'a|b', { slots: [[1, 2]] })])),
    ).toBe(AnomalySeverity.CRITICAL);
  });

  it('is a warning when the slots are disputed only between one owner and unassigned', () => {
    const unowned = tracked('slot_owner', 'a|unassigned', {
      slots: [[1, 2]],
      positions: [
        { value: 'a', observers: ['a', 'b'] },
        { value: 'unassigned', observers: ['c'] },
      ],
    });

    expect(divergenceSeverity(group([unowned]))).toBe(AnomalySeverity.WARNING);
    expect(divergenceSeverity(group([unowned, tracked('slot_owner', 'a|b', { slots: [[3, 4]] })]))).toBe(
      AnomalySeverity.CRITICAL,
    );
  });
});

describe('disagreementSeverity', () => {
  const slotDispute = (values: string[]) =>
    tracked('slot_owner', values.join('|'), {
      slots: [[0, 5460]],
      positions: values.map((value, at) => ({ value, observers: [`o${at}`] })),
    });

  it('is critical for two named owners, also beside unassigned views', () => {
    expect(disagreementSeverity(slotDispute(['a', 'b']))).toBe(AnomalySeverity.CRITICAL);
    expect(disagreementSeverity(slotDispute(['a', 'b', 'unassigned']))).toBe(AnomalySeverity.CRITICAL);
  });

  it('is a warning for one owner against unassigned views', () => {
    expect(disagreementSeverity(slotDispute(['a', 'unassigned']))).toBe(AnomalySeverity.WARNING);
  });

  it('follows DIVERGENCE_SEVERITY_BY_KIND for the other kinds', () => {
    const kinds: DivergenceKind[] = ['failure_flags', 'membership', 'config_epoch'];
    for (const kind of kinds) {
      expect(disagreementSeverity(tracked(kind, 'b'))).toBe(DIVERGENCE_SEVERITY_BY_KIND[kind]);
    }
  });
});

describe('buildDivergenceDetail', () => {
  it('lays out both sides and every disagreement with named nodes', () => {
    const detail = buildDivergenceDetail(
      group([
        tracked('failure_flags', 'r', { firstSeenAt: 90000 }),
        tracked('slot_owner', 'a|b', { subjectIds: ['a', 'b'], slots: [[0, 10]], rounds: 5 }),
      ]),
      NODES,
      { eventId: 'evt-1', confirmed: true },
    );

    expect(detail).toMatchObject({
      eventId: 'evt-1',
      confirmed: true,
      since: 85000,
      sides: [
        { nodes: [{ nodeId: 'a', availabilityZone: 'zone a' }] },
        { nodes: [{ nodeId: 'b' }, { nodeId: 'c' }] },
      ],
    });
    expect(detail.disagreements).toEqual([
      {
        kind: 'failure_flags',
        subject: [{ nodeId: 'r', address: '10.0.9.9:6379', role: 'replica' }],
        positions: [
          { value: 'x', observers: [toDivergenceNode('a', NODES)] },
          { value: 'y', observers: [toDivergenceNode('b', NODES), toDivergenceNode('c', NODES)] },
        ],
        rounds: 3,
        since: 90000,
        eventId: 'evt-1',
        eventType: 'topology_divergence',
      },
      {
        kind: 'slot_owner',
        subject: [toDivergenceNode('a', NODES), toDivergenceNode('b', NODES)],
        slots: [[0, 10]],
        positions: [
          { value: 'x', observers: [toDivergenceNode('a', NODES)] },
          { value: 'y', observers: [toDivergenceNode('b', NODES), toDivergenceNode('c', NODES)] },
        ],
        rounds: 5,
        since: 85000,
        eventId: 'evt-1',
        eventType: 'topology_divergence',
      },
    ]);
  });

  it('names no event on a disagreement that is still being counted', () => {
    const detail = buildDivergenceDetail(group([tracked('config_epoch', 'b')]), NODES, {
      eventId: null,
      confirmed: false,
    });

    expect(detail.disagreements).toMatchObject([{ kind: 'config_epoch', eventId: null, eventType: null }]);
  });
});

describe('raisedDivergenceGroup', () => {
  const dispute = (slots: number[][], patch: Partial<TrackedDisagreement> = {}) =>
    tracked('slot_owner', 'a|b#0', { subjectIds: ['a', 'b'], slots, ...patch });

  it('takes the disagreements of the round over those the event was last confirmed with', () => {
    const current = group([tracked('failure_flags', 'b', { rounds: 1 })]);
    const confirmed = group([tracked('membership', 'n', { rounds: 9 })]);

    expect(raisedDivergenceGroup(current, confirmed)).toEqual(current);
  });

  it('falls back to the confirmed group when the round shows none', () => {
    const confirmed = group([tracked('membership', 'n')]);

    expect(raisedDivergenceGroup(undefined, confirmed)).toEqual(confirmed);
    expect(raisedDivergenceGroup(undefined, undefined)).toBeUndefined();
  });

  it('takes the group of the round when none was confirmed yet', () => {
    const current = group([tracked('config_epoch', 'a')]);

    expect(raisedDivergenceGroup(current, undefined)).toEqual(current);
  });

  it('leaves out slots that have joined a confirmed dispute and are not confirmed themselves', () => {
    const current = group([dispute([[0, 5460]], { rounds: 5 }), tracked('config_epoch', 'a')]);
    const confirmed = group([dispute([[0, 99]], { rounds: 4 })]);

    expect(raisedDivergenceGroup(current, confirmed)?.disagreements).toEqual([
      dispute([[0, 99]], { rounds: 5 }),
      tracked('config_epoch', 'a'),
    ]);
  });

  it('leaves out confirmed slots the round no longer disputes', () => {
    const current = group([dispute([[50, 199]])]);
    const confirmed = group([dispute([[0, 99]])]);

    expect(raisedDivergenceGroup(current, confirmed)?.disagreements).toEqual([dispute([[50, 99]])]);
  });

  it('lists a dispute as the round shows it when none of its slots were confirmed', () => {
    const current = group([dispute([[200, 300]]), tracked('slot_owner', 'a|c#0', { slots: [[7, 7]] })]);
    const confirmed = group([dispute([[0, 99]])]);

    expect(raisedDivergenceGroup(current, confirmed)).toEqual(current);
  });
});

describe('buildPartialMembershipDetail', () => {
  const membership = tracked('membership', 'n0', {
    positions: [
      { value: 'known', observers: ['a'] },
      { value: 'handshake', observers: ['b'] },
      { value: 'missing', observers: ['c'] },
    ],
    rounds: 20,
  });
  const finding: PartialMembership = {
    signature: 'partial_membership:n0',
    nodeId: 'n0',
    address: '10.9.9.9:7000',
    knownBy: [{ nodeId: 'a', address: '10.0.1.5:6379' }],
    notKnownBy: [
      { nodeId: 'b', address: '10.0.2.7:6379', status: 'handshake' },
      { nodeId: 'c', address: '10.0.3.2:6379', status: 'missing' },
    ],
    ownViewMissing: [{ nodeId: 'c', address: '10.0.3.2:6379', status: 'noaddr' }],
    brokenPeers: 2,
    disagreementKeys: ['membership:n0'],
    slotDisputeKeys: [],
    firstSeenAt: 85000,
    rounds: 20,
    confirmed: true,
    meet: {
      ip: '10.9.9.9',
      port: 7000,
      busPort: 17000,
      command: 'CLUSTER MEET 10.9.9.9 7000',
      runOn: [
        { nodeId: 'b', address: '10.0.2.7:6379' },
        { nodeId: 'c', address: '10.0.3.2:6379' },
      ],
    },
  };

  it('lays out the node, both sets of peers and the command', () => {
    const detail = buildPartialMembershipDetail(finding, [tracked('config_epoch', 'b'), membership], NODES, {
      eventId: 'evt-2',
      confirmed: true,
    });

    expect(detail).toEqual({
      eventId: 'evt-2',
      confirmed: true,
      seen: true,
      since: 85000,
      node: { nodeId: 'n0', address: '10.9.9.9:7000', role: 'primary' },
      knownBy: [toDivergenceNode('a', NODES)],
      notKnownBy: [
        { ...toDivergenceNode('b', NODES), status: 'handshake' },
        { ...toDivergenceNode('c', NODES), status: 'missing' },
      ],
      ownViewMissing: [{ ...toDivergenceNode('c', NODES), status: 'noaddr' }],
      command: 'CLUSTER MEET 10.9.9.9 7000',
      runOn: [toDivergenceNode('b', NODES), toDivergenceNode('c', NODES)],
      disagreements: [
        {
          kind: 'membership',
          subject: [toDivergenceNode('n0', NODES)],
          positions: [
            { value: 'known', observers: [toDivergenceNode('a', NODES)] },
            { value: 'handshake', observers: [toDivergenceNode('b', NODES)] },
            { value: 'missing', observers: [toDivergenceNode('c', NODES)] },
          ],
          rounds: 20,
          since: 85000,
          eventId: 'evt-2',
          eventType: 'partial_membership',
        },
      ],
    });
  });

  it('gives no command when the node has no address, and no event while it is still counted', () => {
    const { meet: _meet, ...unreachable } = finding;
    const detail = buildPartialMembershipDetail(
      { ...unreachable, nodeId: 'zz', address: '', confirmed: false },
      [membership],
      NODES,
      { eventId: null, confirmed: false },
    );

    expect(detail).toMatchObject({
      eventId: null,
      confirmed: false,
      node: { nodeId: 'zz', address: '', role: 'unknown' },
      command: null,
      runOn: [],
      disagreements: [{ kind: 'membership', eventId: null, eventType: null }],
    });
  });

  it('gives no command for a node whose address has a host name, and still gives the address', () => {
    const { meet: _meet, ...named } = finding;
    const detail = buildPartialMembershipDetail({ ...named, address: 'redis-7.svc:6379' }, [membership], NODES, {
      eventId: 'evt-2',
      confirmed: true,
    });

    expect(detail).toMatchObject({ node: { nodeId: 'n0', address: 'redis-7.svc:6379' }, command: null, runOn: [] });
  });

});

describe('closingPartialMembershipDetail', () => {
  const finding: PartialMembership = {
    signature: 'partial_membership:n0',
    nodeId: 'n0',
    address: '10.9.9.9:7000',
    knownBy: [{ nodeId: 'a', address: '10.0.1.5:6379' }],
    notKnownBy: [{ nodeId: 'b', address: '10.0.2.7:6379', status: 'missing' }],
    ownViewMissing: [{ nodeId: 'c', address: '10.0.3.2:6379', status: 'noaddr' }],
    brokenPeers: 2,
    disagreementKeys: ['membership:n0'],
    slotDisputeKeys: [],
    firstSeenAt: 85000,
    rounds: 20,
    confirmed: true,
    meet: {
      ip: '10.9.9.9',
      port: 7000,
      busPort: 17000,
      command: 'CLUSTER MEET 10.9.9.9 7000',
      runOn: [{ nodeId: 'b', address: '10.0.2.7:6379' }],
    },
  };

  it('keeps the node and its event, and none of the peers, the command or the disagreements', () => {
    expect(closingPartialMembershipDetail(finding, NODES, 'evt-2')).toEqual({
      eventId: 'evt-2',
      confirmed: true,
      seen: false,
      since: 85000,
      node: { nodeId: 'n0', address: '10.9.9.9:7000', role: 'primary' },
      knownBy: [],
      notKnownBy: [],
      ownViewMissing: [],
      command: null,
      runOn: [],
      disagreements: [],
    });
  });
});

describe('disagreementsByFinding', () => {
  const held = (nodeId: string, keys: string[], slotKeys: string[] = []) =>
    ({
      signature: `partial_membership:${nodeId}`,
      nodeId,
      disagreementKeys: keys,
      slotDisputeKeys: slotKeys,
    }) as PartialMembership;
  const keysOf = (listed: Map<string, TrackedDisagreement[]>) =>
    Object.fromEntries([...listed].map(([signature, disagreements]) => [signature, disagreements.map((d) => d.key)]));

  it('lists a disagreement under the only finding that holds it', () => {
    const listed = disagreementsByFinding(
      [
        { finding: held('n0', ['membership:n0']), eventId: null },
        { finding: held('n1', ['membership:n1']), eventId: null },
      ],
      [tracked('membership', 'n0'), tracked('membership', 'n1')],
    );

    expect(keysOf(listed)).toEqual({
      'partial_membership:n0': ['membership:n0'],
      'partial_membership:n1': ['membership:n1'],
    });
  });

  it('lists a disagreement two findings hold under the one with an open event', () => {
    const listed = disagreementsByFinding(
      [
        { finding: held('n0', ['membership:n0']), eventId: null },
        { finding: held('n1', ['membership:n0']), eventId: 'event-1' },
      ],
      [tracked('membership', 'n0')],
    );

    expect(keysOf(listed)).toEqual({ 'partial_membership:n1': ['membership:n0'] });
  });

  it('lists it under the finding of the node it is about when both have an open event', () => {
    const listed = disagreementsByFinding(
      [
        { finding: held('n0', ['membership:n1']), eventId: 'event-0' },
        { finding: held('n1', ['membership:n1']), eventId: 'event-1' },
      ],
      [tracked('membership', 'n1')],
    );

    expect(keysOf(listed)).toEqual({ 'partial_membership:n1': ['membership:n1'] });
  });

  it('lists it under the finding of the node it is about when neither has an open event', () => {
    const listed = disagreementsByFinding(
      [
        { finding: held('n0', ['membership:n1']), eventId: null },
        { finding: held('n1', ['membership:n1']), eventId: null },
      ],
      [tracked('membership', 'n1')],
    );

    expect(keysOf(listed)).toEqual({ 'partial_membership:n1': ['membership:n1'] });
  });

  it('lists a slot dispute about neither node under the finding with the smaller node id', () => {
    const listed = disagreementsByFinding(
      [
        { finding: held('n1', [], ['slot_owner:0-99']), eventId: null },
        { finding: held('n0', [], ['slot_owner:0-99']), eventId: null },
      ],
      [tracked('slot_owner', '0-99', { subjectIds: ['a'] })],
    );

    expect(keysOf(listed)).toEqual({ 'partial_membership:n0': ['slot_owner:0-99'] });
  });

  it('leaves out a disagreement no finding holds', () => {
    const listed = disagreementsByFinding(
      [{ finding: held('n0', ['membership:n0']), eventId: null }],
      [tracked('membership', 'n0'), tracked('membership', 'n1')],
    );

    expect(keysOf(listed)).toEqual({ 'partial_membership:n0': ['membership:n0'] });
  });
});

describe('capDivergenceReport', () => {
  const named = (count: number) => Array.from({ length: count }, (_, i) => toDivergenceNode(`n${i}`, NODES));

  const disagreement = (nodeCount: number, entryCount: number): DivergenceDetailDisagreement => ({
    kind: 'slot_owner',
    subject: named(nodeCount),
    slots: Array.from({ length: entryCount }, (_, i) => [i, i]),
    positions: Array.from({ length: entryCount }, (_, i) => ({ value: `v${i}`, observers: named(nodeCount) })),
    rounds: 3,
    since: 85000,
    eventId: null,
    eventType: null,
  });

  const reportOf = (nodeCount: number, entryCount: number): TopologyDivergenceReport => {
    const disagreements = () => Array.from({ length: entryCount }, () => disagreement(nodeCount, entryCount));
    const gaps = () => named(nodeCount).map((node) => ({ ...node, status: 'missing' as const }));
    return {
      status: 'ok',
      sampledAt: 100000,
      observers: named(nodeCount),
      unanswered: named(nodeCount),
      divergences: Array.from({ length: entryCount }, () => ({
        eventId: null,
        confirmed: false,
        since: 85000,
        sides: [{ nodes: named(nodeCount) }, { nodes: named(1) }],
        disagreements: disagreements(),
      })),
      partialMembership: Array.from({ length: entryCount }, () => ({
        eventId: null,
        confirmed: false,
        seen: true,
        since: 85000,
        node: named(1)[0],
        knownBy: named(nodeCount),
        notKnownBy: gaps(),
        ownViewMissing: gaps(),
        command: 'CLUSTER MEET 10.1.0.0 6379',
        runOn: named(nodeCount),
        disagreements: disagreements(),
      })),
    };
  };

  it('leaves a report under the caps as it is and adds the totals', () => {
    const report = reportOf(2, 3);

    expect(capDivergenceReport(report, 2, 3)).toEqual({
      ...report,
      totals: { observers: 2, unanswered: 2, divergences: 3, partialMembership: 3 },
    });
  });

  it('cuts every list and keeps the full length beside it', () => {
    const capped = capDivergenceReport(reportOf(5, 4), 2, 3);

    expect(capped.totals).toEqual({ observers: 5, unanswered: 5, divergences: 4, partialMembership: 4 });
    expect(capped.observers).toHaveLength(2);
    expect(capped.unanswered).toHaveLength(2);
    expect(capped.divergences).toHaveLength(3);
    expect(capped.partialMembership).toHaveLength(3);

    const [divergence] = capped.divergences;
    expect(divergence.sides[0].nodes).toHaveLength(2);
    expect(divergence.sides[0].nodesCount).toBe(5);
    expect(divergence.sides[1]).toEqual({ nodes: named(1) });
    expect(divergence.disagreements).toHaveLength(3);
    expect(divergence.disagreementsCount).toBe(4);

    const [finding] = capped.partialMembership;
    for (const list of ['knownBy', 'notKnownBy', 'ownViewMissing', 'runOn'] as const) {
      expect(finding[list]).toHaveLength(2);
      expect(finding[`${list}Count`]).toBe(5);
    }
    expect(finding.disagreements).toHaveLength(3);
    expect(finding.disagreementsCount).toBe(4);

    for (const entry of [divergence.disagreements[0], finding.disagreements[0]]) {
      expect(entry.subject).toHaveLength(2);
      expect(entry.subjectCount).toBe(5);
      expect(entry.slots).toHaveLength(3);
      expect(entry.slotsCount).toBe(4);
      expect(entry.positions).toHaveLength(3);
      expect(entry.positionsCount).toBe(4);
      expect(entry.positions[0].observers).toHaveLength(2);
      expect(entry.positions[0].observersCount).toBe(5);
    }
  });

  it('adds no slots to a disagreement that has none and does not change the report it was given', () => {
    const report = reportOf(5, 1);
    delete report.divergences[0].disagreements[0].slots;
    const before = structuredClone(report);

    const capped = capDivergenceReport(report, 2, 3);

    expect(capped.divergences[0].disagreements[0]).not.toHaveProperty('slots');
    expect(report).toEqual(before);
  });

  it('does not read the disagreements and positions it cuts', () => {
    const unread = <T extends object>(entry: T, field: keyof T): T =>
      Object.defineProperty(entry, field, {
        get: () => {
          throw new Error(`read ${String(field)} of a cut entry`);
        },
      });
    const report = reportOf(1, 3);
    const [{ disagreements }] = report.divergences;
    unread(disagreements[2], 'subject');
    unread(disagreements[0].positions[2], 'observers');

    const [divergence] = capDivergenceReport(report, 1, 2).divergences;

    expect(divergence.disagreementsCount).toBe(3);
    expect(divergence.disagreements[0].positionsCount).toBe(3);
  });
});
