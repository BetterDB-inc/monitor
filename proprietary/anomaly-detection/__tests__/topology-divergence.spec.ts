import type { ClusterNode } from '@app/common/types/metrics.types';
import {
  type DivergenceGroup,
  DivergenceTracker,
  TOPOLOGY_DIVERGENCE_BLIND_MS,
  type TopologyDisagreement,
  type TrackedDisagreement,
  type TopologyView,
  compareTopologyViews,
  compareTopologyViewsInSteps,
  confirmedDisagreements,
  countSharedSlots,
  dissentOf,
  durationOf,
  failingForEveryView,
  groupDivergences,
  lackingObservers,
  matchDivergence,
  membersByObserver,
  migrationTouchesSlots,
  type OpenDivergence,
  settleOpenDivergences,
  slotRangesOverlap,
  trackedKeyOf,
} from '../topology-divergence';

type NodePatch = Partial<ClusterNode> | null;

const BASE: ClusterNode[] = [
  primary('p1', 1, [[0, 5460]], 1),
  primary('p2', 2, [[5461, 10922]], 2),
  primary('p3', 3, [[10923, 16383]], 3),
  replica('r1', 4, 'p1', 1),
  replica('r2', 5, 'p2', 2),
  replica('r3', 6, 'p3', 3),
];

function primary(id: string, host: number, slots: number[][], configEpoch: number): ClusterNode {
  return {
    id,
    address: `10.0.0.${host}:6379@16379`,
    flags: ['master'],
    master: '-',
    pingSent: 0,
    pongReceived: 0,
    configEpoch,
    linkState: 'connected',
    slots,
  };
}

function replica(id: string, host: number, master: string, configEpoch: number): ClusterNode {
  return { ...primary(id, host, [], configEpoch), flags: ['slave'], master };
}

function view(observerId: string, patches: Record<string, NodePatch> = {}, extra: ClusterNode[] = []): TopologyView {
  const nodes = BASE.flatMap((node) => {
    const patch = patches[node.id];
    if (patch === null) return [];
    const patched = { ...node, ...patch };
    return [node.id === observerId ? { ...patched, flags: ['myself', ...patched.flags] } : patched];
  });
  return { observerId, nodes: [...nodes, ...extra] };
}

function failing(flag: 'fail' | 'fail?' = 'fail?'): Partial<ClusterNode> {
  return { flags: ['master', flag] };
}

function byKey(disagreements: TopologyDisagreement[], key: string): TopologyDisagreement {
  const found = disagreements.find((d) => d.key === key);
  if (!found) throw new Error(`no disagreement ${key} in ${disagreements.map((d) => d.key).join(', ')}`);
  return found;
}

describe('slotRangesOverlap', () => {
  it.each([
    [[[0, 10]], [[10, 20]], true],
    [[[0, 9]], [[10, 20]], false],
    [[[0, 5], [100, 200]], [[50, 60], [150, 150]], true],
    [[[7]], [[0, 10]], true],
    [[[7]], [[8]], false],
    [[], [[0, 16383]], false],
  ])('says whether %j and %j share a slot', (a, b, shared) => {
    expect(slotRangesOverlap(a, b)).toBe(shared);
    expect(slotRangesOverlap(b, a)).toBe(shared);
  });
});

describe('countSharedSlots', () => {
  it('counts the slots two lists of ranges have in common', () => {
    expect(countSharedSlots([[0, 99]], [[50, 149]])).toBe(50);
    expect(countSharedSlots([[0, 99]], [[100, 199]])).toBe(0);
    expect(countSharedSlots([[0, 9], [20, 29], [40, 49]], [[5, 44]])).toBe(20);
    expect(countSharedSlots([[7]], [[0, 10]])).toBe(1);
    expect(countSharedSlots([], [[0, 10]])).toBe(0);
  });

  it('does not depend on the order of the ranges', () => {
    expect(countSharedSlots([[40, 49], [0, 9], [20, 29]], [[25, 44], [5, 8]])).toBe(14);
  });

  it('counts a dispute on every other slot against itself', () => {
    const everyOther = Array.from({ length: 8192 }, (_, index) => [index * 2, index * 2]);

    expect(countSharedSlots(everyOther, everyOther)).toBe(8192);
    expect(countSharedSlots(everyOther, [[0, 16383]])).toBe(8192);
    expect(countSharedSlots(everyOther, everyOther.map(([slot]) => [slot + 1, slot + 1]))).toBe(0);
  });
});

describe('trackedKeyOf', () => {
  const dispute = (key: string, slots: number[][], owner = 'p2'): TopologyDisagreement => ({
    key,
    kind: 'slot_owner',
    subjectIds: [owner],
    slots,
    positions: [
      { value: owner, observers: ['p1', 'p2'] },
      { value: 'unassigned', observers: ['p3'] },
    ],
  });
  const FIRST = 'slot_owner:p2|unassigned';
  const SECOND = 'slot_owner:p2|unassigned#2';
  const tracked = [dispute(FIRST, [[9000, 9100]]), dispute(SECOND, [[5461, 8999]])];

  it('gives the key of the tracked dispute over the same slots, whatever number the compared one has', () => {
    expect(trackedKeyOf(tracked, dispute(FIRST, [[5461, 8999]]))).toBe(SECOND);
    expect(trackedKeyOf(tracked, dispute(SECOND, [[9000, 9100]]))).toBe(FIRST);
  });

  it('takes the tracked dispute that shares the most slots', () => {
    expect(trackedKeyOf(tracked, dispute(SECOND, [[8990, 9100]]))).toBe(FIRST);
  });

  it('takes the lower key when two tracked disputes share as many slots', () => {
    const both = dispute(FIRST, [[8950, 9049]]);

    expect(trackedKeyOf(tracked, both)).toBe(FIRST);
    expect(trackedKeyOf([...tracked].reverse(), both)).toBe(FIRST);
  });

  it('takes the preferred one of two tracked disputes that share as many slots', () => {
    const both = dispute(FIRST, [[8950, 9049]]);

    expect(trackedKeyOf(tracked, both, (key) => key === SECOND)).toBe(SECOND);
    expect(trackedKeyOf(tracked, dispute(FIRST, [[8951, 9049]]), (key) => key === SECOND)).toBe(FIRST);
  });

  it('gives no key when no tracked dispute between the same owners shares a slot', () => {
    expect(trackedKeyOf(tracked, dispute(FIRST, [[10000, 10010]]))).toBeUndefined();
    expect(trackedKeyOf(tracked, dispute('slot_owner:p3|unassigned', [[9000, 9100]], 'p3'))).toBeUndefined();
    expect(trackedKeyOf([], dispute(FIRST, [[9000, 9100]]))).toBeUndefined();
  });

  it('keeps the key of a disagreement that is not about slots', () => {
    const membership: TopologyDisagreement = {
      key: 'membership:n',
      kind: 'membership',
      subjectIds: ['n'],
      positions: [
        { value: 'known', observers: ['p1'] },
        { value: 'missing', observers: ['p2'] },
      ],
    };

    expect(trackedKeyOf([], membership)).toBe('membership:n');
  });
});

describe('compareTopologyViewsInSteps', () => {
  it('reads one view in a step when a handshake entry needs the addresses of every view', () => {
    const stuck: ClusterNode = { ...replica('f00d', 6, '-', 0), flags: ['handshake'] };
    const observers = Array.from({ length: 40 }, (_, at) => `o${String(at).padStart(2, '0')}`);
    let reads = 0;
    const views: TopologyView[] = observers.map((observerId, at) => {
      const { nodes } = at === 0 ? view(observerId, { r3: null }, [stuck]) : view(observerId);
      return {
        observerId,
        get nodes() {
          reads += 1;
          return nodes;
        },
      };
    });

    const steps = compareTopologyViewsInSteps(views);
    let mostInOneStep = 0;
    let found: TopologyDisagreement[] | undefined;
    while (!found) {
      const before = reads;
      const step = steps.next();
      mostInOneStep = Math.max(mostInOneStep, reads - before);
      if (step.done) found = step.value;
    }

    expect(mostInOneStep).toBeLessThanOrEqual(2);
    expect(found).toEqual(compareTopologyViews(views));
    expect(found.find((entry) => entry.key === 'membership:r3')?.positions[0]).toEqual({
      value: 'handshake',
      observers: ['o00'],
    });
  });

  it('gives each of two comparisons its own result when they are stepped in turn', () => {
    const running = [
      compareTopologyViewsInSteps([view('p1', { p3: failing() }), view('p2'), view('r1')]),
      compareTopologyViewsInSteps([view('p1', { p2: { configEpoch: 9 } }), view('p2'), view('p3')]),
    ];
    const found: Array<TopologyDisagreement[] | undefined> = [undefined, undefined];
    let turns = 0;
    while (found.includes(undefined)) {
      running.forEach((steps, at) => {
        if (found[at]) return;
        const step = steps.next();
        if (step.done) found[at] = step.value;
      });
      turns += 1;
    }

    expect(turns).toBeGreaterThan(10);
    expect(found).toEqual([
      [
        {
          key: 'failure_flags:p3',
          kind: 'failure_flags',
          subjectIds: ['p3'],
          positions: [
            { value: 'failing', observers: ['p1'] },
            { value: 'ok', observers: ['p2', 'r1'] },
          ],
        },
      ],
      [
        {
          key: 'config_epoch:p2',
          kind: 'config_epoch',
          subjectIds: ['p2'],
          positions: [
            { value: '2', observers: ['p2', 'p3'] },
            { value: '9', observers: ['p1'] },
          ],
        },
      ],
    ]);
  });
});

describe('compareTopologyViews', () => {
  it('reports nothing when every view agrees', () => {
    expect(compareTopologyViews([view('p1'), view('p2'), view('p3')])).toEqual([]);
  });

  it('reports nothing from a single view', () => {
    expect(compareTopologyViews([view('p1', { p2: failing() })])).toEqual([]);
  });

  it('names who sees a node as failing and who does not', () => {
    const found = compareTopologyViews([view('p1', { p3: failing() }), view('p2'), view('r1')]);

    expect(found).toHaveLength(1);
    expect(found[0]).toEqual({
      key: 'failure_flags:p3',
      kind: 'failure_flags',
      subjectIds: ['p3'],
      positions: [
        { value: 'failing', observers: ['p1'] },
        { value: 'ok', observers: ['p2', 'r1'] },
      ],
    });
  });

  it('treats fail? and fail as the same side', () => {
    const found = compareTopologyViews([
      view('p1', { p3: failing('fail') }),
      view('p2', { p3: failing('fail?') }),
    ]);

    expect(found).toEqual([]);
  });

  it('reports fail? against fail only when another observer says ok', () => {
    const found = compareTopologyViews([
      view('p1', { p3: failing('fail') }),
      view('p2', { p3: failing('fail?') }),
      view('r1'),
    ]);

    expect(found).toEqual([
      {
        key: 'failure_flags:p3',
        kind: 'failure_flags',
        subjectIds: ['p3'],
        positions: [
          { value: 'failing', observers: ['p1', 'p2'] },
          { value: 'ok', observers: ['r1'] },
        ],
      },
    ]);
  });

  it('reads a node every observer flags as agreement', () => {
    const found = compareTopologyViews([
      view('p1', { p3: failing('fail?') }),
      view('p2', { p3: failing('fail') }),
      view('r1', { p3: failing('fail?') }),
      view('r2', { p3: failing('fail') }),
    ]);

    expect(found).toEqual([]);
  });

  it('gives the same answer whichever view comes first', () => {
    const views = [view('p1', { p3: failing() }), view('p2'), view('r1', { p3: failing() }), view('r2')];

    expect(compareTopologyViews([...views].reverse())).toEqual(compareTopologyViews(views));
    expect(compareTopologyViews([views[2], views[0], views[3], views[1]])).toEqual(compareTopologyViews(views));
  });

  it('leaves a node out of the vote on its own failure', () => {
    const found = compareTopologyViews([
      view('p1', { p3: failing('fail') }),
      view('p2', { p3: failing('fail') }),
      view('p3'),
    ]);

    expect(found.filter((d) => d.kind === 'failure_flags')).toEqual([]);
  });

  it('reports a config epoch that differs between views', () => {
    const found = compareTopologyViews([view('p1'), view('p2', { p3: { configEpoch: 9 } }), view('r1')]);

    expect(found).toEqual([
      {
        key: 'config_epoch:p3',
        kind: 'config_epoch',
        subjectIds: ['p3'],
        positions: [
          { value: '3', observers: ['p1', 'r1'] },
          { value: '9', observers: ['p2'] },
        ],
      },
    ]);
  });

  it('reports the slots two views give to different owners', () => {
    const promoted = {
      p1: { slots: [] as number[][] },
      r1: { flags: ['master'], master: '-', slots: [[0, 5460]], configEpoch: 7 },
    };
    const found = compareTopologyViews([view('p2', promoted), view('p3', promoted), view('p1')]);

    expect(byKey(found, 'slot_owner:p1|r1')).toEqual({
      key: 'slot_owner:p1|r1',
      kind: 'slot_owner',
      subjectIds: ['p1', 'r1'],
      slots: [[0, 5460]],
      positions: [
        { value: 'p1', observers: ['p1'] },
        { value: 'r1', observers: ['p2', 'p3'] },
      ],
    });
  });

  it('never puts one observer on both sides when two views swap claims on different slots', () => {
    const swapped = {
      p1: { slots: [[1, 5460], [5461, 5461]] },
      p2: { slots: [[0, 0], [5462, 10922]] },
    };
    const found = compareTopologyViews([view('p1'), view('p2', swapped), view('p3')]);

    expect(found).toEqual([
      {
        key: 'slot_owner:p1|p2',
        kind: 'slot_owner',
        subjectIds: ['p1', 'p2'],
        slots: [[0, 0]],
        positions: [
          { value: 'p1', observers: ['p1', 'p3'] },
          { value: 'p2', observers: ['p2'] },
        ],
      },
      {
        key: 'slot_owner:p1|p2#2',
        kind: 'slot_owner',
        subjectIds: ['p1', 'p2'],
        slots: [[5461, 5461]],
        positions: [
          { value: 'p1', observers: ['p2'] },
          { value: 'p2', observers: ['p1', 'p3'] },
        ],
      },
    ]);
    expect(compareTopologyViews([view('p3'), view('p2', swapped), view('p1')])).toEqual(found);

    const tracker = new DivergenceTracker();
    tracker.observe({ at: 1000, disagreements: found, unanswered: [], views: 3 });
    expect(groupDivergences(tracker.tracked())).toMatchObject([
      { signature: 'topology_divergence:p2', dissent: ['p2'], others: ['p1', 'p3'] },
    ]);
  });

  it('gives a slot two nodes claim at the same epoch to the same owner in every view', () => {
    const clash = { p2: { slots: [[0, 100], [5461, 10922]], configEpoch: 1 } };
    const first = view('p1', clash);
    const second = view('p2', clash);
    second.nodes.reverse();

    expect(compareTopologyViews([first, second])).toEqual([]);
  });

  it('reports only the slots in dispute, as ranges', () => {
    const moved = {
      p1: { slots: [[0, 99], [201, 5460]] },
      p2: { slots: [[100, 200], [5461, 10922]] },
    };
    const found = compareTopologyViews([view('p1'), view('p2', moved)]);

    expect(byKey(found, 'slot_owner:p1|p2').slots).toEqual([[100, 200]]);
  });

  it('reports a slot one view leaves unassigned', () => {
    const found = compareTopologyViews([view('p1'), view('p2', { p3: { slots: [[10923, 16382]] } })]);

    const dispute = byKey(found, 'slot_owner:p3|unassigned');
    expect(dispute.subjectIds).toEqual(['p3']);
    expect(dispute.slots).toEqual([[16383, 16383]]);
    expect(dispute.positions).toEqual([
      { value: 'p3', observers: ['p1'] },
      { value: 'unassigned', observers: ['p2'] },
    ]);
  });

  it('reports a node only some views know', () => {
    const found = compareTopologyViews([view('p1'), view('p2', { r3: null }), view('p3')]);

    expect(found).toEqual([
      {
        key: 'membership:r3',
        kind: 'membership',
        subjectIds: ['r3'],
        positions: [
          { value: 'known', observers: ['p1', 'p3'] },
          { value: 'missing', observers: ['p2'] },
        ],
      },
    ]);
  });

  it('matches a handshake entry to the real node by address', () => {
    const stuck: ClusterNode = { ...replica('f00d', 6, '-', 0), flags: ['handshake'] };
    const found = compareTopologyViews([view('p1'), view('p2', { r3: null }, [stuck])]);

    expect(found).toHaveLength(1);
    expect(found[0].key).toBe('membership:r3');
    expect(found[0].subjectIds).toEqual(['r3']);
    expect(found[0].positions).toEqual([
      { value: 'handshake', observers: ['p2'] },
      { value: 'known', observers: ['p1'] },
    ]);
  });

  it('never makes a subject of the temporary id of a handshake entry', () => {
    const stuck: ClusterNode = { ...replica('f00d', 6, '-', 9), flags: ['handshake', 'fail?'] };
    const found = compareTopologyViews([
      view('p1'),
      view('p2', { r3: null }, [stuck]),
      view('p3', {}, [{ ...stuck, id: 'cafe' }]),
    ]);

    expect(found.map((d) => d.key)).toEqual(['membership:r3']);
    expect(found.flatMap((d) => d.subjectIds)).toEqual(['r3']);
  });

  it('reports a node one view holds without an address', () => {
    const found = compareTopologyViews([view('p1'), view('p2', { r3: { flags: ['slave', 'noaddr'] } })]);

    expect(byKey(found, 'membership:r3').positions).toEqual([
      { value: 'known', observers: ['p1'] },
      { value: 'noaddr', observers: ['p2'] },
    ]);
  });

  it('ignores a handshake entry no view knows by its real id', () => {
    const stranger: ClusterNode = { ...replica('beef', 99, '-', 0), flags: ['handshake'] };

    expect(compareTopologyViews([view('p1', {}, [stranger]), view('p2')])).toEqual([]);
  });

  it('matches no handshake entry to an address two node ids share', () => {
    const replaced = replica('new3', 6, 'p3', 3);
    const stuck: ClusterNode = { ...replica('f00d', 6, '-', 0), flags: ['handshake'] };
    const old = view('p1');
    const fresh = view('p2', { r3: null }, [replaced]);
    const meeting = view('p3', { r3: null }, [stuck]);

    const found = compareTopologyViews([old, fresh, meeting]);

    expect(compareTopologyViews([fresh, old, meeting])).toEqual(found);
    expect(found.map((d) => d.key)).toEqual(['membership:new3', 'membership:r3']);
    expect(found.flatMap((d) => d.positions.map((position) => position.value))).not.toContain('handshake');
  });

  it('describes an isolated node as one observer against the rest', () => {
    const everyoneElseFailing = {
      p2: failing(),
      p3: failing(),
      r1: { flags: ['slave', 'fail?'] },
      r2: { flags: ['slave', 'fail?'] },
      r3: { flags: ['slave', 'fail?'] },
    };
    const found = compareTopologyViews([
      view('p1', everyoneElseFailing),
      view('p2', { p1: failing('fail') }),
      view('p3', { p1: failing('fail') }),
    ]);

    expect(found.map((d) => d.key).sort()).toEqual([
      'failure_flags:p2',
      'failure_flags:p3',
      'failure_flags:r1',
      'failure_flags:r2',
      'failure_flags:r3',
    ]);
    expect(new Set(found.map((d) => dissentOf(d).join(',')))).toEqual(new Set(['p1']));
  });
});

describe('dissentOf', () => {
  const disagreement = (positions: TopologyDisagreement['positions']): TopologyDisagreement => ({
    key: 'failure_flags:x',
    kind: 'failure_flags',
    subjectIds: ['x'],
    positions,
  });

  it('is the smaller side', () => {
    expect(
      dissentOf(
        disagreement([
          { value: 'failing', observers: ['b', 'c'] },
          { value: 'ok', observers: ['a'] },
        ]),
      ),
    ).toEqual(['a']);
  });

  it('breaks a tie the same way whichever side holds which value', () => {
    const one = dissentOf(
      disagreement([
        { value: 'failing', observers: ['b'] },
        { value: 'ok', observers: ['a'] },
      ]),
    );
    const other = dissentOf(
      disagreement([
        { value: 'failing', observers: ['a'] },
        { value: 'ok', observers: ['b'] },
      ]),
    );

    expect(one).toEqual(['a']);
    expect(other).toEqual(['a']);
  });

  it('is everyone outside the largest side when there are three', () => {
    expect(
      dissentOf(
        disagreement([
          { value: '1', observers: ['a', 'b', 'c'] },
          { value: '2', observers: ['e'] },
          { value: '3', observers: ['d'] },
        ]),
      ),
    ).toEqual(['d', 'e']);
  });
});

describe('DivergenceTracker', () => {
  const flags = (subject: string, failingBy: string[], okBy: string[]): TopologyDisagreement => ({
    key: `failure_flags:${subject}`,
    kind: 'failure_flags',
    subjectIds: [subject],
    positions: [
      { value: 'failing', observers: failingBy },
      { value: 'ok', observers: okBy },
    ],
  });
  const slots = (ranges: number[][]): TopologyDisagreement => ({
    key: 'slot_owner:p1|p2',
    kind: 'slot_owner',
    subjectIds: ['p1', 'p2'],
    slots: ranges,
    positions: [
      { value: 'p1', observers: ['a'] },
      { value: 'p2', observers: ['b'] },
    ],
  });
  const round = (at: number, disagreements: TopologyDisagreement[], unanswered: string[] = [], views = 3) => ({
    at,
    disagreements,
    unanswered,
    views,
  });

  it('counts the rounds a disagreement was seen in a row', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(6000, [flags('x', ['a'], ['b', 'c'])]));

    expect(tracker.tracked()).toEqual([
      { ...flags('x', ['a'], ['b', 'c']), firstSeenAt: 1000, lastSeenAt: 6000, rounds: 2 },
    ]);
  });

  it('starts over after a round without the disagreement', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(6000, []));
    tracker.observe(round(11000, [flags('x', ['a'], ['b', 'c'])]));

    expect(tracker.tracked()).toMatchObject([{ firstSeenAt: 11000, rounds: 1 }]);
  });

  it('keeps the latest sides of a disagreement', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(6000, [flags('x', ['a', 'b'], ['c'])]));

    expect(tracker.tracked()[0].positions[0].observers).toEqual(['a', 'b']);
  });

  it('counts a slot dispute only while the same slots stay in dispute', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [slots([[100, 200]])]));
    tracker.observe(round(6000, [slots([[150, 300]])]));
    expect(tracker.tracked()).toMatchObject([
      {
        rounds: 2,
        firstSeenAt: 1000,
        slots: [[150, 300]],
        slotStreaks: [
          { slots: [[150, 200]], rounds: 2, firstSeenAt: 1000 },
          { slots: [[201, 300]], rounds: 1, firstSeenAt: 6000 },
        ],
      },
    ]);

    tracker.observe(round(11000, [slots([[400, 400]])]));
    expect(tracker.tracked()).toMatchObject([{ rounds: 1, firstSeenAt: 11000, slots: [[400, 400]] }]);
  });

  it('lists a slot that joins a dispute once it has disagreed for the required rounds', () => {
    const tracker = new DivergenceTracker();
    const confirmedSlots = (at: number) =>
      confirmedDisagreements(tracker.tracked(), at, { minRounds: 3 }).map((entry) => entry.slots);

    tracker.observe(round(1000, [slots([[0, 100]])]));
    tracker.observe(round(6000, [slots([[0, 100]])]));
    tracker.observe(round(11000, [slots([[0, 300], [500, 600]])]));
    expect(tracker.tracked()[0].slots).toEqual([[0, 300], [500, 600]]);
    expect(confirmedSlots(11000)).toEqual([[[0, 100]]]);

    tracker.observe(round(16000, [slots([[0, 300], [500, 600]])]));
    expect(confirmedSlots(16000)).toEqual([[[0, 100]]]);

    tracker.observe(round(21000, [slots([[0, 300], [500, 600]])]));
    expect(confirmedSlots(21000)).toEqual([[[0, 300], [500, 600]]]);
  });

  it('holds a slot that joins a dispute back for the minimum age of the kind as well', () => {
    const tracker = new DivergenceTracker();
    const rule = { minRounds: 3, minAgeMs: { slot_owner: 60_000 } };

    tracker.observe(round(0, [slots([[0, 100]])]));
    tracker.observe(round(50_000, [slots([[0, 200]])]));
    tracker.observe(round(55_000, [slots([[0, 200]])]));
    tracker.observe(round(60_000, [slots([[0, 200]])]));
    expect(confirmedDisagreements(tracker.tracked(), 60_000, rule)).toMatchObject([{ slots: [[0, 100]] }]);

    tracker.observe(round(110_000, [slots([[0, 200]])]));
    expect(confirmedDisagreements(tracker.tracked(), 110_000, rule)).toMatchObject([{ slots: [[0, 200]] }]);
  });

  it('confirms only the slots that stayed in dispute for the required rounds', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [slots([[0, 10]])]));
    tracker.observe(round(6000, [slots([[5, 15]])]));
    tracker.observe(round(11000, [slots([[10, 20]])]));

    expect(confirmedDisagreements(tracker.tracked(), 11000, { minRounds: 3 })).toMatchObject([{ slots: [[10, 10]] }]);

    tracker.observe(round(16000, [slots([[30, 40]])]));
    expect(confirmedDisagreements(tracker.tracked(), 16000, { minRounds: 3 })).toEqual([]);
  });

  it('keeps the count of a slot dispute while another one between the same owners comes and goes', () => {
    const lasting = { p1: { slots: [[0, 5461]] }, p2: { slots: [[5462, 10922]] } };
    const withSibling = { p1: { slots: [[1, 5461]] }, p2: { slots: [[0, 0], [5462, 10922]] } };
    const seenWith = (patches: Record<string, NodePatch>) =>
      compareTopologyViews([view('p1'), view('p2', patches), view('p3')]);
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, seenWith(lasting)));
    tracker.observe(round(6000, seenWith(withSibling)));
    expect(tracker.tracked()).toMatchObject([
      { key: 'slot_owner:p1|p2', slots: [[5461, 5461]], rounds: 2 },
      { key: 'slot_owner:p1|p2#2', slots: [[0, 0]], rounds: 1 },
    ]);

    tracker.observe(round(11000, seenWith(lasting)));
    expect(confirmedDisagreements(tracker.tracked(), 11000, { minRounds: 3 })).toMatchObject([
      { key: 'slot_owner:p1|p2', slots: [[5461, 5461]], rounds: 3, firstSeenAt: 1000 },
    ]);
  });

  it('gives a new slot dispute a key no other dispute between the same owners holds', () => {
    const tracker = new DivergenceTracker();
    const second = { ...slots([[900, 950]]), key: 'slot_owner:p1|p2#2' };

    tracker.observe(round(1000, [slots([[100, 200]]), second]));
    tracker.observe(round(6000, [slots([[900, 950]])]));
    tracker.observe(round(11000, [slots([[900, 950]]), { ...slots([[100, 200]]), key: 'slot_owner:p1|p2#2' }]));

    expect(tracker.tracked()).toMatchObject([
      { key: 'slot_owner:p1|p2', slots: [[100, 200]], rounds: 1 },
      { key: 'slot_owner:p1|p2#2', slots: [[900, 950]], rounds: 3 },
    ]);
  });

  it('holds every count through a round with fewer than two views', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(6000, [], [], 1));
    tracker.observe(round(11000, [flags('x', ['a'], ['b', 'c'])]));

    expect(tracker.tracked()).toMatchObject([{ firstSeenAt: 1000, rounds: 2 }]);
  });

  it('holds a count while a dissenting observer does not answer', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(6000, [], ['a']));
    expect(tracker.tracked()).toMatchObject([{ firstSeenAt: 1000, rounds: 1 }]);

    tracker.observe(round(11000, [], ['c']));
    expect(tracker.tracked()).toEqual([]);
  });

  it('neither grows nor resets a count in a round one side gave no view', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(6000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(11000, [], ['a']));
    tracker.observe(round(16000, [], ['a']));
    expect(tracker.tracked()).toMatchObject([{ firstSeenAt: 1000, lastSeenAt: 6000, rounds: 2 }]);

    tracker.observe(round(21000, [flags('x', ['a'], ['b', 'c'])]));
    expect(tracker.tracked()).toMatchObject([{ firstSeenAt: 1000, lastSeenAt: 21000, rounds: 3 }]);
  });

  it('forgets what it could not see again within the blind limit', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [flags('x', ['a'], ['b', 'c'])]));
    tracker.observe(round(1000 + TOPOLOGY_DIVERGENCE_BLIND_MS, [], [], 1));
    expect(tracker.tracked()).toHaveLength(1);

    tracker.observe(round(1001 + TOPOLOGY_DIVERGENCE_BLIND_MS, [], [], 1));
    expect(tracker.tracked()).toEqual([]);
  });

  describe('for a node only some views know', () => {
    const membership = (subject: string, knownBy: string[], missingBy: string[]): TopologyDisagreement => ({
      key: `membership:${subject}`,
      kind: 'membership',
      subjectIds: [subject],
      positions: [
        { value: 'known', observers: knownBy },
        { value: 'missing', observers: missingBy },
      ],
    });

    it('counts how long each observer has lacked the node', () => {
      const tracker = new DivergenceTracker();

      tracker.observe(round(1000, [membership('p2', ['a'], ['b'])]));
      tracker.observe(round(6000, [membership('p2', ['a'], ['b', 'c'])]));

      expect(tracker.tracked()[0].gapStreaks).toEqual({
        b: { firstSeenAt: 1000, lastAnsweredAt: 6000, rounds: 2 },
        c: { firstSeenAt: 6000, lastAnsweredAt: 6000, rounds: 1 },
      });
    });

    it('starts the count of an observer over once it has listed the node', () => {
      const tracker = new DivergenceTracker();

      tracker.observe(round(1000, [membership('p2', ['a'], ['b', 'c'])]));
      tracker.observe(round(6000, [membership('p2', ['a', 'b'], ['c'])]));
      tracker.observe(round(11000, [membership('p2', ['a'], ['b', 'c'])]));

      expect(tracker.tracked()[0].gapStreaks).toEqual({
        b: { firstSeenAt: 11000, lastAnsweredAt: 11000, rounds: 1 },
        c: { firstSeenAt: 1000, lastAnsweredAt: 11000, rounds: 3 },
      });
    });

    it('holds the count of an observer through a round it gave no view', () => {
      const tracker = new DivergenceTracker();

      tracker.observe(round(1000, [membership('p2', ['a'], ['b', 'c'])]));
      tracker.observe(round(6000, [membership('p2', ['a'], ['c'])], ['b']));
      tracker.observe(round(11000, [membership('p2', ['a'], ['b', 'c'])]));

      expect(tracker.tracked()[0].gapStreaks).toEqual({
        b: { firstSeenAt: 1000, lastAnsweredAt: 11000, rounds: 2 },
        c: { firstSeenAt: 1000, lastAnsweredAt: 11000, rounds: 3 },
      });
    });

    const held = (at: number, unanswered: string[], lists: Record<string, string[]>) => ({
      ...round(at, [], unanswered),
      members: new Map(Object.entries(lists).map(([observer, ids]) => [observer, new Set(ids)])),
    });

    it('measures the blind limit from the last view an observer gave, also while the disagreement is held', () => {
      const tracker = new DivergenceTracker();
      const everyone = membership('p2', ['a'], ['b', 'c']);
      const throughC = membership('p2', ['a'], ['c']);

      tracker.observe(round(0, [everyone]));
      for (const at of [60_000, 120_000, 180_000]) tracker.observe(round(at, [throughC], ['b']));
      for (const at of [210_000, 270_000, 330_000]) tracker.observe(held(at, ['a'], { b: ['a'], c: ['a'] }));
      expect(tracker.tracked()[0].gapStreaks).toEqual({
        b: { firstSeenAt: 0, lastAnsweredAt: 330_000, rounds: 1 },
        c: { firstSeenAt: 0, lastAnsweredAt: 330_000, rounds: 4 },
      });

      tracker.observe(round(336_000, [throughC], ['b']));
      tracker.observe(round(342_000, [everyone]));
      expect(tracker.tracked()[0].gapStreaks?.b).toEqual({ firstSeenAt: 0, lastAnsweredAt: 342_000, rounds: 2 });
    });

    it('does not count a held round as a view for an observer that gave none', () => {
      const tracker = new DivergenceTracker();

      tracker.observe(round(0, [membership('p2', ['a'], ['b', 'c'])]));
      tracker.observe(held(60_000, ['a', 'b'], { c: ['a'] }));

      expect(tracker.tracked()[0].gapStreaks).toEqual({
        b: { firstSeenAt: 0, lastAnsweredAt: 0, rounds: 1 },
        c: { firstSeenAt: 0, lastAnsweredAt: 60_000, rounds: 1 },
      });
    });

    it('does not take a round with too few views as a view from anyone', () => {
      const tracker = new DivergenceTracker();
      const throughC = membership('p2', ['a'], ['c']);

      tracker.observe(round(0, [membership('p2', ['a'], ['b', 'c'])]));
      for (const at of [120_000, 180_000, 240_000]) tracker.observe(round(at, [], [], 1));
      tracker.observe(round(270_000, [throughC], ['b']));
      expect(tracker.tracked()[0].gapStreaks?.b).toEqual({ firstSeenAt: 0, lastAnsweredAt: 0, rounds: 1 });

      tracker.observe(round(360_000, [throughC], ['b']));
      expect(Object.keys(tracker.tracked()[0].gapStreaks ?? {})).toEqual(['c']);
    });

    it('ends the count of an observer that lists the node again while the disagreement is held', () => {
      const tracker = new DivergenceTracker();
      const everyone = membership('p2', ['a'], ['b', 'c']);
      const throughC = membership('p2', ['a'], ['c']);

      tracker.observe(round(0, [everyone]));
      for (const at of [60_000, 120_000]) tracker.observe(round(at, [throughC], ['b']));
      for (const at of [180_000, 300_000]) tracker.observe(held(at, ['a', 'c'], { b: ['a', 'p2'] }));
      expect(Object.keys(tracker.tracked()[0].gapStreaks ?? {})).toEqual(['c']);

      tracker.observe(round(360_000, [throughC], ['b']));
      tracker.observe(round(390_000, [everyone]));
      expect(tracker.tracked()[0].gapStreaks?.b).toEqual({ firstSeenAt: 390_000, lastAnsweredAt: 390_000, rounds: 1 });
    });

    it('gives up the count of an observer that gave no view for longer than the blind limit', () => {
      const tracker = new DivergenceTracker();
      const withoutB = membership('p2', ['a'], ['c']);

      tracker.observe(round(1000, [membership('p2', ['a'], ['b', 'c'])]));
      tracker.observe(round(1000 + TOPOLOGY_DIVERGENCE_BLIND_MS, [withoutB], ['b']));
      expect(tracker.tracked()[0].gapStreaks).toHaveProperty('b');

      tracker.observe(round(1001 + TOPOLOGY_DIVERGENCE_BLIND_MS, [withoutB], ['b']));
      expect(Object.keys(tracker.tracked()[0].gapStreaks ?? {})).toEqual(['c']);
    });

    it('starts over for an observer that comes back after the blind limit', () => {
      const tracker = new DivergenceTracker();
      const everyone = membership('p2', ['a'], ['b', 'c']);
      const throughC = membership('p2', ['a'], ['c']);

      tracker.observe(round(5000, [everyone]));
      for (const at of [60_000, 120_000, 180_000]) tracker.observe(round(at, [throughC], ['b']));
      for (const at of [240_000, 300_000]) tracker.observe(held(at, ['a', 'b'], { c: ['a'] }));
      expect(tracker.tracked()[0].gapStreaks?.b).toEqual({ firstSeenAt: 5000, lastAnsweredAt: 5000, rounds: 1 });

      tracker.observe(round(360_000, [everyone]));
      expect(tracker.tracked()[0].gapStreaks?.b).toEqual({
        firstSeenAt: 360_000,
        lastAnsweredAt: 360_000,
        rounds: 1,
      });
    });

    it('starts over for an observer that answers after the blind limit while the disagreement is held', () => {
      const tracker = new DivergenceTracker();

      tracker.observe(round(5000, [membership('p2', ['a'], ['b', 'c'])]));
      for (const at of [60_000, 120_000, 180_000]) {
        tracker.observe(round(at, [membership('p2', ['a'], ['c'])], ['b']));
      }
      tracker.observe(held(240_000, ['a', 'b'], { c: ['a'] }));
      tracker.observe(held(330_000, ['a'], { b: ['a'], c: ['a'] }));

      expect(tracker.tracked()[0].gapStreaks?.b).toEqual({
        firstSeenAt: 330_000,
        lastAnsweredAt: 330_000,
        rounds: 1,
      });
    });

    it('gives up a count past the blind limit also while the disagreement is held', () => {
      const tracker = new DivergenceTracker();

      tracker.observe(round(5000, [membership('p2', ['a'], ['b', 'c'])]));
      for (const at of [60_000, 120_000, 180_000]) {
        tracker.observe(round(at, [membership('p2', ['a'], ['c'])], ['b']));
      }
      tracker.observe(held(240_000, ['a', 'b'], { c: ['a'] }));
      tracker.observe(held(330_000, ['a', 'b'], { c: ['a'] }));

      expect(Object.keys(tracker.tracked()[0].gapStreaks ?? {})).toEqual(['c']);
    });

    describe('when one observer learns the node while another that lacked it gives no view', () => {
      const learned = (at: number, unanswered: string[]) =>
        held(at, unanswered, { a: ['p2'], b: ['p2'], ...(unanswered.includes('c') ? {} : { c: ['a'] }) });
      const start = () => {
        const tracker = new DivergenceTracker();
        tracker.observe(round(1000, [membership('p2', ['a'], ['b', 'c'])]));
        tracker.observe(learned(6000, ['c']));
        return tracker;
      };

      it('keeps the count of the one that gave no view and ends the other', () => {
        expect(start().tracked()).toMatchObject([
          { key: 'membership:p2', lastSeenAt: 1000, gapStreaks: { c: { firstSeenAt: 1000, lastAnsweredAt: 1000 } } },
        ]);
        expect(Object.keys(start().tracked()[0].gapStreaks ?? {})).toEqual(['c']);
      });

      it('goes on with that count when the observer answers and still lacks the node', () => {
        const tracker = start();
        tracker.observe(round(11_000, [membership('p2', ['a', 'b'], ['c'])]));

        expect(tracker.tracked()[0].gapStreaks).toEqual({
          c: { firstSeenAt: 1000, lastAnsweredAt: 11_000, rounds: 2 },
        });
      });

      it('lets go of the disagreement when the observer answers and lists the node', () => {
        const tracker = start();
        tracker.observe(held(11_000, [], { a: ['p2'], b: ['p2'], c: ['p2'] }));

        expect(tracker.tracked()).toEqual([]);
      });

      it('lets go of the disagreement once the observer has given no view for longer than the blind limit', () => {
        const tracker = start();
        tracker.observe(learned(1000 + TOPOLOGY_DIVERGENCE_BLIND_MS, ['c']));
        expect(tracker.tracked()).toHaveLength(1);

        tracker.observe(learned(1001 + TOPOLOGY_DIVERGENCE_BLIND_MS, ['c']));
        expect(tracker.tracked()).toEqual([]);
      });
    });

    describe('when a node that lacked the member gives no view and another has learned the member', () => {
      const n1 = primary('n1', 7, [], 0);
      const dead = { p2: failing('fail') };
      const observeViews = (tracker: DivergenceTracker, at: number, views: TopologyView[], unanswered: string[] = []) =>
        tracker.observe({
          at,
          disagreements: compareTopologyViews(views),
          unanswered,
          views: views.length,
          members: membersByObserver(views),
          failing: failingForEveryView(views),
        });
      const lackedForAMinute = () => {
        const tracker = new DivergenceTracker();
        for (let at = 0; at <= 60_000; at += 5_000) {
          observeViews(tracker, at, [view('p1', {}, [n1]), view('p2'), view('p3')]);
        }
        return tracker;
      };
      const keys = (tracker: DivergenceTracker) => tracker.tracked().map((entry) => entry.key);

      it('lets go of the gap at once when every answering view flags the silent node as failed', () => {
        const tracker = lackedForAMinute();

        observeViews(tracker, 65_000, [view('p1', dead, [n1]), view('p3', dead, [n1])], ['p2']);

        expect(keys(tracker)).toEqual([]);
      });

      it('holds the gap while one answering view does not flag the silent node', () => {
        const tracker = lackedForAMinute();

        observeViews(tracker, 65_000, [view('p1', dead, [n1]), view('p3', {}, [n1])], ['p2']);

        expect(keys(tracker)).toEqual(['failure_flags:p2', 'membership:n1']);
      });

      it('holds the gap while no answering view lists the silent node', () => {
        const tracker = lackedForAMinute();

        observeViews(tracker, 65_000, [view('p1', { p2: null }, [n1]), view('p3', { p2: null }, [n1])], ['p2']);

        expect(keys(tracker)).toEqual(['membership:n1']);
      });

      it('lets go of a held gap in the round the silent node is flagged by every answering view', () => {
        const tracker = lackedForAMinute();

        observeViews(tracker, 65_000, [view('p1', {}, [n1]), view('p3', {}, [n1])], ['p2']);
        expect(keys(tracker)).toEqual(['membership:n1']);

        observeViews(tracker, 70_000, [view('p1', dead, [n1]), view('p3', dead, [n1])], ['p2']);
        expect(keys(tracker)).toEqual([]);
      });
    });

    it('keeps the count through a change between missing and handshake', () => {
      const tracker = new DivergenceTracker();
      const stuck: TopologyDisagreement = {
        ...membership('p2', ['a'], []),
        positions: [
          { value: 'handshake', observers: ['b'] },
          { value: 'known', observers: ['a'] },
        ],
      };

      tracker.observe(round(1000, [membership('p2', ['a'], ['b'])]));
      tracker.observe(round(6000, [stuck]));

      expect(tracker.tracked()[0].gapStreaks).toEqual({ b: { firstSeenAt: 1000, lastAnsweredAt: 6000, rounds: 2 } });
    });

    it('keeps no such count for another kind of disagreement', () => {
      const tracker = new DivergenceTracker();
      tracker.observe(round(1000, [flags('p3', ['a'], ['b'])]));
      expect(tracker.tracked()[0].gapStreaks).toBeUndefined();
    });
  });

  it('starts a count over on request', () => {
    const tracker = new DivergenceTracker();

    tracker.observe(round(1000, [slots([[100, 200]])]));
    tracker.observe(round(6000, [slots([[100, 200]])]));
    tracker.restart('slot_owner:p1|p2');
    tracker.observe(round(11000, [slots([[100, 200]])]));

    expect(tracker.tracked()).toMatchObject([{ firstSeenAt: 11000, rounds: 1 }]);
  });

  it('counts a disagreement afresh from a given round, with the time each observer lacked the node', () => {
    const tracker = new DivergenceTracker();
    const lacking: TopologyDisagreement = {
      key: 'membership:p2',
      kind: 'membership',
      subjectIds: ['p2'],
      positions: [
        { value: 'known', observers: ['a'] },
        { value: 'missing', observers: ['b'] },
      ],
    };
    tracker.observe(round(1000, [lacking]));
    tracker.observe(round(6000, [lacking]));

    const recounted = tracker.recount('membership:p2', 6000);

    const streak = { firstSeenAt: 6000, lastAnsweredAt: 6000, rounds: 1 };
    const fresh = { firstSeenAt: 6000, rounds: 1, gapStreaks: { b: streak } };
    expect(recounted).toMatchObject(fresh);
    expect(tracker.tracked()).toMatchObject([fresh]);

    tracker.observe(round(11000, [lacking]));
    expect(tracker.tracked()).toMatchObject([
      { firstSeenAt: 6000, rounds: 2, gapStreaks: { b: { firstSeenAt: 6000, rounds: 2 } } },
    ]);
  });

  it('keeps when an observer that gave no view last answered through a count started over', () => {
    const tracker = new DivergenceTracker();
    const lackedBy = (missingBy: string[]): TopologyDisagreement => ({
      key: 'membership:p2',
      kind: 'membership',
      subjectIds: ['p2'],
      positions: [
        { value: 'known', observers: ['a'] },
        { value: 'missing', observers: missingBy },
      ],
    });
    tracker.observe(round(1000, [lackedBy(['b', 'c'])]));
    tracker.observe(round(6000, [lackedBy(['c'])], ['b']));

    expect(tracker.recount('membership:p2', 6000)?.gapStreaks).toEqual({
      b: { firstSeenAt: 6000, lastAnsweredAt: 1000, rounds: 1 },
      c: { firstSeenAt: 6000, lastAnsweredAt: 6000, rounds: 1 },
    });
  });

  it('has nothing to count afresh for a disagreement it does not hold', () => {
    expect(new DivergenceTracker().recount('membership:p2', 6000)).toBeUndefined();
  });
});

describe('confirmedDisagreements', () => {
  const tracked = (kind: TopologyDisagreement['kind'], rounds: number, firstSeenAt: number) => ({
    key: `${kind}:x`,
    kind,
    subjectIds: ['x'],
    positions: [
      { value: '1', observers: ['a'] },
      { value: '2', observers: ['b', 'c'] },
    ],
    firstSeenAt,
    lastSeenAt: 20000,
    rounds,
  });

  it('confirms after the required rounds', () => {
    const rule = { minRounds: 3 };

    expect(confirmedDisagreements([tracked('config_epoch', 2, 10000)], 20000, rule)).toEqual([]);
    expect(confirmedDisagreements([tracked('config_epoch', 3, 10000)], 20000, rule)).toHaveLength(1);
  });

  it('also waits for the minimum age of the kind', () => {
    const rule = { minRounds: 3, minAgeMs: { membership: 60000 } };

    const seenAt = (lastSeenAt: number) => ({ ...tracked('membership', 5, 0), lastSeenAt });

    expect(confirmedDisagreements([seenAt(59999)], 59999, rule)).toEqual([]);
    expect(confirmedDisagreements([seenAt(60000)], 60000, rule)).toHaveLength(1);
    expect(confirmedDisagreements([tracked('config_epoch', 5, 0)], 20000, rule)).toHaveLength(1);
  });

  it('does not confirm what the latest round did not see', () => {
    const stale = { ...tracked('config_epoch', 5, 0), lastSeenAt: 15000 };

    expect(confirmedDisagreements([stale], 20000, { minRounds: 3 })).toEqual([]);
  });
});

describe('groupDivergences', () => {
  const tracked = (key: string, positions: TopologyDisagreement['positions']) => ({
    key,
    kind: 'failure_flags' as const,
    subjectIds: [key.split(':')[1]],
    positions,
    firstSeenAt: 0,
    lastSeenAt: 10000,
    rounds: 3,
  });

  it('puts everything one observer disagrees about into one group', () => {
    const groups = groupDivergences([
      tracked('failure_flags:p2', [
        { value: 'failing', observers: ['p1'] },
        { value: 'ok', observers: ['p3'] },
      ]),
      tracked('failure_flags:p3', [
        { value: 'failing', observers: ['p1'] },
        { value: 'ok', observers: ['p2'] },
      ]),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      signature: 'topology_divergence:p1',
      dissent: ['p1'],
      others: ['p2', 'p3'],
    });
    expect(groups[0].disagreements.map((d) => d.key)).toEqual(['failure_flags:p2', 'failure_flags:p3']);
  });

  it('keeps different dissenters apart', () => {
    const groups = groupDivergences([
      tracked('failure_flags:x', [
        { value: 'failing', observers: ['a'] },
        { value: 'ok', observers: ['b', 'c'] },
      ]),
      tracked('failure_flags:y', [
        { value: 'failing', observers: ['c'] },
        { value: 'ok', observers: ['a', 'b'] },
      ]),
    ]);

    expect(groups.map((g) => g.signature)).toEqual(['topology_divergence:a', 'topology_divergence:c']);
  });

  it('settles a one-against-one split by the observer the other splits single out', () => {
    const groups = groupDivergences([
      tracked('failure_flags:p1', [
        { value: 'failing', observers: ['p3'] },
        { value: 'ok', observers: ['p2'] },
      ]),
      tracked('failure_flags:p2', [
        { value: 'failing', observers: ['p3'] },
        { value: 'ok', observers: ['p1'] },
      ]),
      tracked('failure_flags:r1', [
        { value: 'failing', observers: ['p3'] },
        { value: 'ok', observers: ['p1', 'p2'] },
      ]),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ signature: 'topology_divergence:p3', dissent: ['p3'], others: ['p1', 'p2'] });
  });

  it('names a tie of equal sides the same way whichever observer answers first', () => {
    const signatureOf = (views: TopologyView[]) => {
      const tracker = new DivergenceTracker();
      tracker.observe({ at: 1000, disagreements: compareTopologyViews(views), unanswered: [], views: views.length });
      return groupDivergences(tracker.tracked()).map((group) => [group.signature, group.dissent, group.others]);
    };
    const pair = [view('p1', { p3: failing() }), view('p2')];
    const four = [view('p1', { p3: failing() }), view('p2', { p3: failing() }), view('r1'), view('r2')];

    expect(signatureOf(pair)).toEqual([['topology_divergence:p1', ['p1'], ['p2']]]);
    expect(signatureOf([...pair].reverse())).toEqual(signatureOf(pair));
    expect(signatureOf(four)).toEqual([['topology_divergence:p1,p2', ['p1', 'p2'], ['r1', 'r2']]]);
    expect(signatureOf([four[3], four[1], four[2], four[0]])).toEqual(signatureOf(four));
  });

  it('groups ties the same way whichever order they come in', () => {
    const first = tracked('failure_flags:x', [
      { value: 'failing', observers: ['a'] },
      { value: 'ok', observers: ['b'] },
    ]);
    const second = tracked('failure_flags:y', [
      { value: 'failing', observers: ['b'] },
      { value: 'ok', observers: ['c'] },
    ]);
    const signaturesOf = (order: Array<typeof first>) => groupDivergences(order).map((group) => group.signature);

    expect(signaturesOf([first, second])).toEqual(['topology_divergence:a', 'topology_divergence:b']);
    expect(signaturesOf([second, first])).toEqual(signaturesOf([first, second]));
  });

  it('keeps the name of a tie when the sides swap what they claim', () => {
    const before = groupDivergences([
      tracked('failure_flags:x', [
        { value: 'failing', observers: ['a'] },
        { value: 'ok', observers: ['b'] },
      ]),
    ]);
    const after = groupDivergences([
      tracked('failure_flags:x', [
        { value: 'failing', observers: ['b'] },
        { value: 'ok', observers: ['a'] },
      ]),
    ]);

    expect(after[0].signature).toBe(before[0].signature);
  });

  it('makes one group of a two-sided partition', () => {
    const groups = groupDivergences([
      tracked('failure_flags:zone-a-node', [
        { value: 'failing', observers: ['b', 'c'] },
        { value: 'ok', observers: ['a'] },
      ]),
      tracked('failure_flags:zone-b-node', [
        { value: 'failing', observers: ['a'] },
        { value: 'ok', observers: ['b', 'c'] },
      ]),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ dissent: ['a'], others: ['b', 'c'] });
  });
});

describe('matchDivergence', () => {
  const tracked = (
    key: string,
    positions: TopologyDisagreement['positions'],
    slots?: number[][],
  ): TopologyDisagreement & { firstSeenAt: number; lastSeenAt: number; rounds: number } => ({
    key,
    kind: slots ? 'slot_owner' : 'config_epoch',
    subjectIds: slots ? positions.map((position) => position.value) : [key.split(':')[1]],
    ...(slots ? { slots } : {}),
    positions,
    firstSeenAt: 0,
    lastSeenAt: 10000,
    rounds: 3,
  });
  const dispute = (key: string, slots: number[][], dissent: string[], others = ['a', 'd']) =>
    tracked(
      key,
      [
        { value: 'A', observers: others },
        { value: 'B', observers: dissent },
      ],
      slots,
    );
  const epoch = (subject: string, dissent: string[], others = ['a', 'd']) =>
    tracked(`config_epoch:${subject}`, [
      { value: '1', observers: others },
      { value: '9', observers: dissent },
    ]);
  const raisedFor = (id: string, ...disagreements: ReturnType<typeof tracked>[]) => {
    const [group] = groupDivergences(disagreements);
    return { id, group };
  };

  it('finds the event of a slot dispute by its owners and its slots, whatever the key says', () => {
    const first = raisedFor('e1', dispute('slot_owner:A|B', [[9000, 9100]], ['b']));
    const second = raisedFor('e2', dispute('slot_owner:A|B#2', [[5000, 5100]], ['c']));

    expect(matchDivergence([first, second], dispute('slot_owner:A|B', [[5000, 5100]], ['c']))?.id).toBe('e2');
    expect(matchDivergence([first, second], dispute('slot_owner:A|B#2', [[9000, 9100]], ['b']))?.id).toBe('e1');
    expect(matchDivergence([second], dispute('slot_owner:A|B', [[5050, 5100]], ['c']))?.id).toBe('e2');
  });

  it('finds nothing for a dispute between the same owners on other slots', () => {
    const ended = raisedFor('e1', dispute('slot_owner:A|B', [[0, 100]], ['b']));

    expect(matchDivergence([ended], dispute('slot_owner:A|B', [[200, 300]], ['b']))).toBeUndefined();
  });

  it('finds nothing for the same slots between other owners', () => {
    const raised = raisedFor('e1', dispute('slot_owner:A|B', [[0, 100]], ['b']));
    const others = tracked(
      'slot_owner:A|C',
      [
        { value: 'A', observers: ['a', 'd'] },
        { value: 'C', observers: ['b'] },
      ],
      [[0, 100]],
    );

    expect(matchDivergence([raised], others)).toBeUndefined();
  });

  it('finds nothing once the dissenting node of the event is back with the others', () => {
    const raised = raisedFor('e1', epoch('x', ['b'], ['a', 'c', 'd']));

    expect(matchDivergence([raised], epoch('x', ['c'], ['a', 'b', 'd']))).toBeUndefined();
    expect(matchDivergence([raised], epoch('x', ['b'], ['a', 'c', 'd']))?.id).toBe('e1');
  });

  it('finds nothing for a slot dispute whose dissenting side moved to another node', () => {
    const raised = raisedFor('e1', dispute('slot_owner:A|B', [[0, 100]], ['b'], ['a', 'c', 'd']));

    expect(matchDivergence([raised], dispute('slot_owner:A|B', [[0, 100]], ['c'], ['a', 'b', 'd']))).toBeUndefined();
  });

  it('finds nothing for another node, or for another kind about the same node', () => {
    const raised = raisedFor('e1', epoch('x', ['b']));
    const flags = { ...epoch('x', ['b']), key: 'failure_flags:x', kind: 'failure_flags' as const };

    expect(matchDivergence([raised], epoch('y', ['b']))).toBeUndefined();
    expect(matchDivergence([raised], flags)).toBeUndefined();
  });

  it('keeps the event when more nodes are asked and the dissenting node still stands apart', () => {
    const raised = raisedFor('e1', epoch('x', ['b'], ['a', 'd']));

    expect(matchDivergence([raised], epoch('x', ['b', 'r7'], ['a', 'd', 'e', 'f', 'g']))?.id).toBe('e1');
    expect(matchDivergence([raised], epoch('x', ['b', 'e', 'f', 'g'], ['a', 'd']))?.id).toBe('e1');
    expect(matchDivergence([raised], epoch('x', ['r7'], ['a', 'b', 'd']))).toBeUndefined();
  });

  it('finds nothing when no node of the dissenting side gave a view', () => {
    const raised = raisedFor('e1', epoch('x', ['b'], ['a', 'd']));

    expect(matchDivergence([raised], epoch('x', ['r7'], ['a', 'd']))).toBeUndefined();
  });

  it('takes the group that was confirmed last when two cover a line alike, in whatever order they come', () => {
    const outgoing = { ...raisedFor('e1', epoch('x', ['b'])), confirmedAt: 1000 };
    const current = { ...raisedFor('e2', epoch('x', ['b', 'c'])), confirmedAt: 2000 };
    const line = epoch('x', ['b', 'c']);

    expect(matchDivergence([outgoing, current], line)?.id).toBe('e2');
    expect(matchDivergence([current, outgoing], line)?.id).toBe('e2');
  });

  it('takes an event that is open before one that was resolved by hand', () => {
    const resolved = { ...raisedFor('e1', epoch('x', ['b'])), confirmedAt: 3000, resolvedByHand: true };
    const open = { ...raisedFor('e2', epoch('x', ['b', 'c'])), confirmedAt: 2000 };
    const line = epoch('x', ['b', 'c']);

    expect(matchDivergence([resolved, open], line)?.id).toBe('e2');
    expect(matchDivergence([open, resolved], line)?.id).toBe('e2');
    expect(matchDivergence([resolved], line)?.id).toBe('e1');
  });

  it('takes an open event that shares fewer slots before one that was resolved by hand', () => {
    const resolved = { ...raisedFor('e1', dispute('slot_owner:A|B', [[0, 100]], ['b'])), resolvedByHand: true };
    const open = raisedFor('e2', dispute('slot_owner:A|B#2', [[50, 50]], ['b']));

    expect(matchDivergence([resolved, open], dispute('slot_owner:A|B', [[0, 100]], ['b']))?.id).toBe('e2');
  });

  it('takes the event that shares the most slots', () => {
    const small = raisedFor('e1', dispute('slot_owner:A|B', [[0, 9]], ['b']));
    const large = raisedFor('e2', dispute('slot_owner:A|B#2', [[10, 99]], ['b']));

    expect(matchDivergence([small, large], dispute('slot_owner:A|B', [[0, 99]], ['b']))?.id).toBe('e2');
  });

  it('takes the group that was confirmed last when an older one that covers the line is still being counted', () => {
    const membership = (positions: TopologyDisagreement['positions']) => ({
      ...tracked('membership:n1', positions),
      kind: 'membership' as const,
    });
    const wide = membership([
      { value: 'known', observers: ['a', 'd', 'e'] },
      { value: 'handshake', observers: ['b'] },
      { value: 'missing', observers: ['c'] },
    ]);
    const narrow = membership([
      { value: 'known', observers: ['a', 'c', 'd', 'e'] },
      { value: 'handshake', observers: ['b'] },
    ]);
    const [both] = groupDivergences([wide]);
    const [alone] = groupDivergences([narrow]);
    const open = new Map<string, OpenDivergence>();
    const settle = (at: number, openSignatures: string[], confirmed: DivergenceGroup[], pending: string[] = []) =>
      settleOpenDivergences({
        open,
        openSignatures,
        confirmed,
        pendingSignatures: new Set(pending),
        comparable: true,
        at,
        minRounds: 3,
      });
    settle(1000, [both.signature], [both]);
    settle(2000, [both.signature, alone.signature], [alone]);
    settle(3000, [both.signature, alone.signature], [both], [alone.signature]);

    const raised = [...open.values()].flatMap(({ group, confirmedAt }) => (group ? [{ group, confirmedAt }] : []));

    expect(raised.map((entry) => entry.group.signature)).toEqual(['topology_divergence:b,c', 'topology_divergence:b']);
    expect(matchDivergence(raised, wide)?.group.signature).toBe('topology_divergence:b,c');
    expect(matchDivergence([...raised].reverse(), wide)?.group.signature).toBe('topology_divergence:b,c');
  });

  it('looks at the sides of a group entry only when it is about the same thing as the line', () => {
    const subjects = Array.from({ length: 200 }, (_, at) => `n${at}`);
    const [group] = groupDivergences(subjects.map((subject) => epoch(subject, ['b'])));
    const sidesRead: string[] = [];
    const counted = {
      ...group,
      disagreements: group.disagreements.map((entry) => ({
        ...entry,
        get positions() {
          sidesRead.push(entry.key);
          return entry.positions;
        },
      })),
    };

    expect(counted.disagreements).toHaveLength(200);
    expect(matchDivergence([{ id: 'e1', group: counted }], epoch('n7', ['b']))?.id).toBe('e1');
    expect(sidesRead).toEqual(['config_epoch:n7']);
  });
});

describe('migrationTouchesSlots', () => {
  const owner = primary('p1', 1, [[0, 5460]], 1);

  it('is false without any migration', () => {
    expect(migrationTouchesSlots([[100, 200]], owner, [])).toBe(false);
    expect(migrationTouchesSlots([[100, 200]], null, [])).toBe(false);
  });

  it('sees a slot the owner marks as migrating or importing', () => {
    const migrating = { ...owner, migratingSlots: [{ slot: 150, targetNodeId: 'p2' }] };
    const importing = { ...owner, importingSlots: [{ slot: 100, sourceNodeId: 'p2' }] };
    const elsewhere = { ...owner, migratingSlots: [{ slot: 900, targetNodeId: 'p2' }] };

    expect(migrationTouchesSlots([[100, 200]], migrating, [])).toBe(true);
    expect(migrationTouchesSlots([[100, 200]], importing, [])).toBe(true);
    expect(migrationTouchesSlots([[100, 200]], elsewhere, [])).toBe(false);
  });

  it('sees a running migration job over the disputed slots', () => {
    const job = (state: string, slot_ranges: string) => ({ name: 'job', state, slot_ranges });

    expect(migrationTouchesSlots([[100, 200]], owner, [job('snapshotting', '0-99 180-300')])).toBe(true);
    expect(migrationTouchesSlots([[100, 200]], owner, [job('snapshotting', '201-300')])).toBe(false);
    expect(migrationTouchesSlots([[100, 200]], owner, [job('success', '100-200')])).toBe(false);
    expect(migrationTouchesSlots([[150, 150]], owner, [job('paused', '150')])).toBe(true);
  });
});

describe('settleOpenDivergences', () => {
  const SIGNATURE = 'topology_divergence:a';
  const confirmedGroup = { signature: SIGNATURE, dissent: ['a'], others: ['b', 'c'], disagreements: [] };
  const settle = (open: Map<string, OpenDivergence>, at: number, patch: Record<string, unknown> = {}) =>
    settleOpenDivergences({
      open,
      openSignatures: [SIGNATURE],
      confirmed: [],
      pendingSignatures: new Set<string>(),
      comparable: true,
      at,
      minRounds: 3,
      ...patch,
    });

  it('keeps an event open until the views agreed for the required rounds', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });

    expect(settle(open, 5000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 10000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 15000).has(SIGNATURE)).toBe(false);
  });

  it('starts the clean count over when the divergence is confirmed again', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });
    settle(open, 5000);
    settle(open, 10000);
    settle(open, 15000, { confirmed: [confirmedGroup] });

    expect(settle(open, 20000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 25000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 30000).has(SIGNATURE)).toBe(false);
    expect(open.get(SIGNATURE)?.group).toBe(confirmedGroup);
  });

  it('does not count a round it could not compare as clean', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });

    for (let at = 5000; at <= 60000; at += 5000) {
      expect(settle(open, at, { comparable: false }).has(SIGNATURE)).toBe(true);
    }
    expect(settle(open, 65000).has(SIGNATURE)).toBe(true);
  });

  it('does not count a round where the divergence is being counted again as clean', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });

    for (let at = 5000; at <= 30000; at += 5000) {
      expect(settle(open, at, { pendingSignatures: new Set([SIGNATURE]) }).has(SIGNATURE)).toBe(true);
    }
  });

  it('starts the clean count over when the divergence is being counted again', () => {
    const open = new Map<string, OpenDivergence>();
    const pending = { pendingSignatures: new Set([SIGNATURE]) };
    settle(open, 0, { confirmed: [confirmedGroup] });

    for (let at = 5000; at <= TOPOLOGY_DIVERGENCE_BLIND_MS; at += 10000) {
      expect(settle(open, at).has(SIGNATURE)).toBe(true);
      expect(settle(open, at + 5000, pending).has(SIGNATURE)).toBe(true);
    }
    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS + 5000, pending).has(SIGNATURE)).toBe(true);
  });

  it('keeps an event open past the blind limit while compared rounds still count the divergence', () => {
    const open = new Map<string, OpenDivergence>();
    const pending = { pendingSignatures: new Set([SIGNATURE]) };
    settle(open, 0, { confirmed: [confirmedGroup] });

    for (let at = 5000; at <= TOPOLOGY_DIVERGENCE_BLIND_MS + 60000; at += 5000) {
      expect(settle(open, at, pending).has(SIGNATURE)).toBe(true);
    }
    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS + 65000).has(SIGNATURE)).toBe(true);
    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS + 70000).has(SIGNATURE)).toBe(true);
    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS + 75000).has(SIGNATURE)).toBe(false);
  });

  it('measures the blind limit from the last compared round that counted the divergence', () => {
    const open = new Map<string, OpenDivergence>();
    const pending = { pendingSignatures: new Set([SIGNATURE]) };
    const lastCounted = TOPOLOGY_DIVERGENCE_BLIND_MS + 60000;
    settle(open, 0, { confirmed: [confirmedGroup] });
    for (let at = 5000; at <= lastCounted; at += 5000) settle(open, at, pending);

    const blind = { comparable: false };
    expect(settle(open, lastCounted + 5000, blind).has(SIGNATURE)).toBe(true);
    expect(settle(open, lastCounted + TOPOLOGY_DIVERGENCE_BLIND_MS, blind).has(SIGNATURE)).toBe(true);
    expect(settle(open, lastCounted + TOPOLOGY_DIVERGENCE_BLIND_MS + 1, blind).has(SIGNATURE)).toBe(false);
  });

  it('holds the blind limit for a divergence still counted in rounds it could not compare', () => {
    const open = new Map<string, OpenDivergence>();
    const blind = { comparable: false, pendingSignatures: new Set([SIGNATURE]) };
    settle(open, 0, { confirmed: [confirmedGroup] });

    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS, blind).has(SIGNATURE)).toBe(true);
    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS + 1, blind).has(SIGNATURE)).toBe(false);
  });

  it('keeps the clean count through a round it could not compare', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });

    expect(settle(open, 5000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 10000, { comparable: false }).has(SIGNATURE)).toBe(true);
    expect(settle(open, 15000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 20000, { comparable: false }).has(SIGNATURE)).toBe(true);
    expect(settle(open, 25000).has(SIGNATURE)).toBe(false);
  });

  it('lets go of an event it could not confirm again within the blind limit', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });

    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS, { comparable: false }).has(SIGNATURE)).toBe(true);
    expect(settle(open, TOPOLOGY_DIVERGENCE_BLIND_MS + 1, { comparable: false }).has(SIGNATURE)).toBe(false);
  });

  it('gives an event it did not raise itself the same rounds to be confirmed', () => {
    const open = new Map<string, OpenDivergence>();

    expect(settle(open, 0).has(SIGNATURE)).toBe(true);
    expect(settle(open, 5000).has(SIGNATURE)).toBe(true);
    expect(settle(open, 10000).has(SIGNATURE)).toBe(false);
  });

  it('keeps the confirm time of a group that is only being counted', () => {
    const WIDER = 'topology_divergence:a,b';
    const widerGroup = { signature: WIDER, dissent: ['a', 'b'], others: ['c'], disagreements: [] };
    const open = new Map<string, OpenDivergence>();
    const both = { openSignatures: [WIDER, SIGNATURE] };
    settle(open, 1000, { openSignatures: [WIDER], confirmed: [widerGroup] });
    settle(open, 2000, { ...both, confirmed: [confirmedGroup] });
    settle(open, 3000, { ...both, confirmed: [widerGroup], pendingSignatures: new Set([SIGNATURE]) });

    expect(open.get(SIGNATURE)).toMatchObject({ group: confirmedGroup, confirmedAt: 2000, lastCountedAt: 3000 });
    expect(open.get(WIDER)).toMatchObject({ group: widerGroup, confirmedAt: 3000, lastCountedAt: 3000 });
  });

  it('gives no confirm time to an event whose group it has not seen confirmed', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 1000, { pendingSignatures: new Set([SIGNATURE]) });

    expect(open.get(SIGNATURE)).toEqual({ lastCountedAt: 1000, clean: 0 });
  });

  it('forgets an event that is no longer open', () => {
    const open = new Map<string, OpenDivergence>();
    settle(open, 0, { confirmed: [confirmedGroup] });
    settle(open, 5000, { openSignatures: [] });

    expect(open.size).toBe(0);
  });
});

describe('lackingObservers', () => {
  it('names each observer that does not list the node as a member, with how it holds it', () => {
    const disagreement: TopologyDisagreement = {
      key: 'membership:p2',
      kind: 'membership',
      subjectIds: ['p2'],
      positions: [
        { value: 'handshake', observers: ['c'] },
        { value: 'known', observers: ['a'] },
        { value: 'missing', observers: ['b', 'd'] },
      ],
    };

    expect(lackingObservers(disagreement)).toEqual([
      { observer: 'c', status: 'handshake' },
      { observer: 'b', status: 'missing' },
      { observer: 'd', status: 'missing' },
    ]);
  });
});

describe('membersByObserver', () => {
  it('gives the nodes each view lists as members, the observer itself among them', () => {
    const node = (id: string, flags: string[]): ClusterNode => ({
      id,
      address: `10.0.0.${id.length}:6379@16379`,
      flags,
      master: '-',
      pingSent: 0,
      pongReceived: 0,
      configEpoch: 0,
      linkState: 'connected',
      slots: [],
    });
    const views: TopologyView[] = [
      { observerId: 'a', nodes: [node('a', ['myself', 'master']), node('bb', ['master']), node('ccc', ['handshake'])] },
      { observerId: 'bb', nodes: [node('bb', ['myself', 'master']), node('dddd', ['master', 'noaddr'])] },
    ];

    expect([...membersByObserver(views)].map(([observer, ids]) => [observer, [...ids].sort()])).toEqual([
      ['a', ['a', 'bb']],
      ['bb', ['bb']],
    ]);
  });
});

describe('durationOf', () => {
  it('gives seconds up to two minutes, then minutes, hours and days', () => {
    expect(durationOf(-5)).toBe('0s');
    expect(durationOf(95_000)).toBe('95s');
    expect(durationOf(120_000)).toBe('2m');
    expect(durationOf(179_000)).toBe('2m');
    expect(durationOf(119 * 60_000)).toBe('119m');
    expect(durationOf(2 * 3_600_000)).toBe('2h');
    expect(durationOf(2.5 * 3_600_000)).toBe('2h');
    expect(durationOf(47.6 * 3_600_000)).toBe('47h');
    expect(durationOf(47 * 3_600_000)).toBe('47h');
    expect(durationOf(48 * 3_600_000)).toBe('2d');
    expect(durationOf(10 * 86_400_000)).toBe('10d');
  });
});

describe('role divergence', () => {
  it('reports a role disagreement when peers see a replica as a slotless master', () => {
    const staleMaster: NodePatch = { flags: ['master'], master: '-', slots: [], configEpoch: 146 };
    const found = compareTopologyViews([
      view('p1', { r1: staleMaster }),
      view('p2', { r1: staleMaster }),
      view('r1', { r1: { configEpoch: 145 } }),
      view('p3', { r1: { configEpoch: 145 } }),
    ]);

    expect(byKey(found, 'role:r1')).toEqual({
      key: 'role:r1',
      kind: 'role',
      subjectIds: ['r1'],
      positions: [
        { value: 'primary', observers: ['p1', 'p2'] },
        { value: 'replica', observers: ['p3', 'r1'] },
      ],
    });
    expect(byKey(found, 'config_epoch:r1')).toEqual({
      key: 'config_epoch:r1',
      kind: 'config_epoch',
      subjectIds: ['r1'],
      positions: [
        { value: '145', observers: ['p3', 'r1'] },
        { value: '146', observers: ['p1', 'p2'] },
      ],
    });
  });

  it('reports nothing when all views agree on a re-joining slotless master', () => {
    const joining: NodePatch = { flags: ['master'], master: '-', slots: [], configEpoch: 0 };
    const found = compareTopologyViews([
      view('p1', { r1: joining }),
      view('p2', { r1: joining }),
      view('r1', { r1: joining }),
    ]);

    expect(found).toEqual([]);
  });

  it('ignores a peer holding a stale role when that peer flags the node fail?', () => {
    const found = compareTopologyViews([
      view('p1', { r1: { flags: ['master', 'fail?'], master: '-', slots: [] } }),
      view('p2'),
      view('r1'),
    ]);

    expect(found.filter((d) => d.kind === 'role')).toEqual([]);
  });

  it('holds role disagreements until the 120s grace period has elapsed', () => {
    const rule = { minRounds: 3, minAgeMs: { role: 120_000 } };
    const stale: TrackedDisagreement = {
      key: 'role:r1',
      kind: 'role',
      subjectIds: ['r1'],
      positions: [
        { value: 'primary', observers: ['p1'] },
        { value: 'replica', observers: ['p2', 'r1'] },
      ],
      firstSeenAt: 0,
      lastSeenAt: 119_000,
      rounds: 24,
    };

    expect(confirmedDisagreements([stale], 119_000, rule)).toEqual([]);
    expect(confirmedDisagreements([{ ...stale, lastSeenAt: 120_000, rounds: 25 }], 120_000, rule)).toHaveLength(1);
  });

  it('requires a healthy self view before comparing roles', () => {
    const staleMaster: NodePatch = { flags: ['master'], master: '-', slots: [], configEpoch: 146 };
    const withoutSelf = compareTopologyViews([
      view('p1', { r1: staleMaster }),
      view('p2', { r1: { configEpoch: 146 } }),
    ]);
    const failingSelf = compareTopologyViews([
      view('p1', { r1: staleMaster }),
      view('r1', { r1: { flags: ['slave', 'fail'], configEpoch: 145 } }),
    ]);

    expect(withoutSelf.filter((d) => d.kind === 'role')).toEqual([]);
    expect(failingSelf.filter((d) => d.kind === 'role')).toEqual([]);
  });

  it('excludes lower-epoch peers from role voting while still reporting config_epoch', () => {
    const found = compareTopologyViews([
      view('p1', { r1: { flags: ['master'], master: '-', slots: [], configEpoch: 145 } }),
      view('r1', { r1: { configEpoch: 146 } }),
    ]);

    expect(found.filter((d) => d.kind === 'role')).toEqual([]);
    expect(byKey(found, 'config_epoch:r1')).toBeDefined();
  });

  it('resolves role divergences after two consecutive agreeing polls regardless of minRounds', () => {
    const roleGroup = {
      signature: 'topology_divergence:p1',
      dissent: ['p1'],
      others: ['p2', 'r1'],
      disagreements: [
        {
          key: 'role:r1',
          kind: 'role' as const,
          subjectIds: ['r1'],
          positions: [
            { value: 'primary', observers: ['p1'] },
            { value: 'replica', observers: ['p2', 'r1'] },
          ],
          firstSeenAt: 0,
          lastSeenAt: 120_000,
          rounds: 25,
        },
      ],
    };

    const openMin3 = new Map<string, OpenDivergence>();
    settleOpenDivergences({
      open: openMin3,
      openSignatures: [roleGroup.signature],
      confirmed: [roleGroup],
      pendingSignatures: new Set(),
      comparable: true,
      at: 120_000,
      minRounds: 3,
    });
    expect(
      settleOpenDivergences({
        open: openMin3,
        openSignatures: [roleGroup.signature],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 125_000,
        minRounds: 3,
      }).has(roleGroup.signature),
    ).toBe(true);
    expect(
      settleOpenDivergences({
        open: openMin3,
        openSignatures: [roleGroup.signature],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 130_000,
        minRounds: 3,
      }).has(roleGroup.signature),
    ).toBe(false);

    const openMin1 = new Map<string, OpenDivergence>();
    settleOpenDivergences({
      open: openMin1,
      openSignatures: [roleGroup.signature],
      confirmed: [roleGroup],
      pendingSignatures: new Set(),
      comparable: true,
      at: 120_000,
      minRounds: 1,
    });
    expect(
      settleOpenDivergences({
        open: openMin1,
        openSignatures: [roleGroup.signature],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 125_000,
        minRounds: 1,
      }).has(roleGroup.signature),
    ).toBe(true);
    expect(
      settleOpenDivergences({
        open: openMin1,
        openSignatures: [roleGroup.signature],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 130_000,
        minRounds: 1,
      }).has(roleGroup.signature),
    ).toBe(false);

    // Mixed config_epoch + role group must respect minRounds (3), not lower to ROLE_RECOVERY_ROUNDS (2)
    const mixedGroup = {
      ...roleGroup,
      signature: 'topology_divergence:mixed',
      disagreements: [
        ...roleGroup.disagreements,
        {
          key: 'config_epoch:a',
          kind: 'config_epoch' as const,
          subjectIds: ['a'],
          positions: [
            { value: '1', observers: ['a'] },
            { value: '2', observers: ['b', 'c'] },
          ],
          firstSeenAt: 0,
          lastSeenAt: 120_000,
          rounds: 25,
        },
      ],
    };
    const openMixed = new Map<string, OpenDivergence>();
    settleOpenDivergences({
      open: openMixed,
      openSignatures: [mixedGroup.signature],
      confirmed: [mixedGroup],
      pendingSignatures: new Set(),
      comparable: true,
      at: 120_000,
      minRounds: 3,
    });
    for (const at of [125_000, 130_000]) {
      expect(
        settleOpenDivergences({
          open: openMixed,
          openSignatures: [mixedGroup.signature],
          confirmed: [],
          pendingSignatures: new Set(),
          comparable: true,
          at,
          minRounds: 3,
        }).has(mixedGroup.signature),
      ).toBe(true);
    }
    expect(
      settleOpenDivergences({
        open: openMixed,
        openSignatures: [mixedGroup.signature],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 135_000,
        minRounds: 3,
      }).has(mixedGroup.signature),
    ).toBe(false);
  });

  it('holds an open role finding when the subject stops answering until the blind limit', () => {
    const tracker = new DivergenceTracker();
    const roleDisagreement: TopologyDisagreement = {
      key: 'role:r1',
      kind: 'role',
      subjectIds: ['r1'],
      positions: [
        { value: 'primary', observers: ['p1', 'p2'] },
        { value: 'replica', observers: ['p3', 'r1'] },
      ],
    };

    tracker.observe({ at: 1000, disagreements: [roleDisagreement], unanswered: [], views: 4 });
    expect(tracker.tracked().map((d) => d.key)).toEqual(['role:r1']);

    // Subject 'r1' stops answering -> role disagreement is not emitted, but held within blind limit
    // even though two sides ('p1','p2' and 'p3') still answer
    tracker.observe({ at: 60_000, disagreements: [], unanswered: ['r1'], views: 3 });
    expect(tracker.tracked().map((d) => d.key)).toEqual(['role:r1']);

    // Past TOPOLOGY_DIVERGENCE_BLIND_MS without subject answering -> dropped
    tracker.observe({ at: 1000 + TOPOLOGY_DIVERGENCE_BLIND_MS + 1, disagreements: [], unanswered: ['r1'], views: 3 });
    expect(tracker.tracked()).toEqual([]);
  });

  it('requires two clean rounds for an adopted role-only event even when minRounds is 1', () => {
    const open = new Map<string, OpenDivergence<DivergenceGroup>>();
    const sig = 'role-only-adopted';

    expect(
      settleOpenDivergences({
        open,
        openSignatures: [sig],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 10_000,
        minRounds: 1,
        roleOnlySignatures: new Set([sig]),
      }).has(sig),
    ).toBe(true);

    expect(
      settleOpenDivergences({
        open,
        openSignatures: [sig],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 15_000,
        minRounds: 1,
        roleOnlySignatures: new Set([sig]),
      }).has(sig),
    ).toBe(false);
  });

  it('uses current group kinds instead of stale roleOnlySignatures when a role-only event gains config_epoch', () => {
    const sig = 'topology_divergence:role-then-mixed';
    const open = new Map<string, OpenDivergence<DivergenceGroup>>();
    const mixedGroup: DivergenceGroup = {
      signature: sig,
      dissent: ['a'],
      others: ['b', 'c'],
      disagreements: [
        {
          key: 'role:a',
          kind: 'role',
          subjectIds: ['a'],
          positions: [
            { value: 'primary', observers: ['a'] },
            { value: 'replica', observers: ['b', 'c'] },
          ],
          firstSeenAt: 0,
          lastSeenAt: 10_000,
          rounds: 3,
        },
        {
          key: 'config_epoch:a',
          kind: 'config_epoch',
          subjectIds: ['a'],
          positions: [
            { value: '1', observers: ['a'] },
            { value: '2', observers: ['b', 'c'] },
          ],
          firstSeenAt: 5_000,
          lastSeenAt: 10_000,
          rounds: 2,
        },
      ],
    };

    settleOpenDivergences({
      open,
      openSignatures: [sig],
      confirmed: [mixedGroup],
      pendingSignatures: new Set(),
      comparable: true,
      at: 10_000,
      minRounds: 3,
      roleOnlySignatures: new Set([sig]),
    });

    // Two clean rounds should keep the mixed group open when minRounds=3, even though roleOnlySignatures still has sig.
    for (const at of [15_000, 20_000]) {
      expect(
        settleOpenDivergences({
          open,
          openSignatures: [sig],
          confirmed: [],
          pendingSignatures: new Set(),
          comparable: true,
          at,
          minRounds: 3,
          roleOnlySignatures: new Set([sig]),
        }).has(sig),
      ).toBe(true);
    }

    expect(
      settleOpenDivergences({
        open,
        openSignatures: [sig],
        confirmed: [],
        pendingSignatures: new Set(),
        comparable: true,
        at: 25_000,
        minRounds: 3,
        roleOnlySignatures: new Set([sig]),
      }).has(sig),
    ).toBe(false);
  });

  it('holds a role disagreement when peers turn fail? until an eligible peer agrees or blind timeout expires', () => {
    const tracker = new DivergenceTracker();
    const roleDisagreement: TopologyDisagreement = {
      key: 'role:n1',
      kind: 'role',
      subjectIds: ['n1'],
      positions: [
        { value: 'primary', observers: ['n2'] },
        { value: 'replica', observers: ['n1'] },
      ],
    };

    tracker.observe({
      at: 0,
      disagreements: [roleDisagreement],
      unanswered: [],
      views: 2,
      roleAgreed: new Set(),
    });
    expect(tracker.tracked().map((d) => d.key)).toEqual(['role:n1']);

    // Peers report fail? -> disagreement is not reported, but no eligible peer agreed with n1, so hold it.
    tracker.observe({
      at: 10_000,
      disagreements: [],
      unanswered: [],
      views: 2,
      failing: new Set(['n1']),
      roleAgreed: new Set(),
    });
    expect(tracker.tracked().map((d) => d.key)).toEqual(['role:n1']);

    // Once blind timeout expires without usable evidence, it clears.
    tracker.observe({
      at: TOPOLOGY_DIVERGENCE_BLIND_MS + 1,
      disagreements: [],
      unanswered: [],
      views: 2,
      failing: new Set(['n1']),
      roleAgreed: new Set(),
    });
    expect(tracker.tracked()).toEqual([]);

    // Re-open and verify an eligible agreeing peer clears it immediately.
    tracker.observe({
      at: TOPOLOGY_DIVERGENCE_BLIND_MS + 10_000,
      disagreements: [roleDisagreement],
      unanswered: [],
      views: 2,
      roleAgreed: new Set(),
    });
    tracker.observe({
      at: TOPOLOGY_DIVERGENCE_BLIND_MS + 15_000,
      disagreements: [],
      unanswered: [],
      views: 2,
      roleAgreed: new Set(['n1']),
    });
    expect(tracker.tracked()).toEqual([]);
  });
});
