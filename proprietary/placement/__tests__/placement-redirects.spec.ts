import { PLACEMENT_NODE_CPU_KEEP_MS, type PlacementAction } from '@betterdb/shared';
import {
  NodeRedirectHistory,
  judgeRedirects,
  movedCountOf,
  redirectsBeforeOf,
  staleClientsOf,
  type RedirectSample,
} from '../placement-redirects';

const SEC = 1000;
const MIN = 60 * SEC;

/** Counters of one node growing at the given per-second rates, read every `every` ms. */
function feed(
  history: NodeRedirectHistory,
  node: string,
  spec: {
    from: number;
    to: number;
    every: number;
    moved: (at: number) => number;
    commands: number;
  },
  start = { moved: 0, commands: 0 },
) {
  let moved = start.moved;
  let commands = start.commands;
  for (let at = spec.from; at <= spec.to; at += spec.every) {
    history.add({
      at,
      movedByNode: { [node]: moved },
      commandsByNode: { [node]: commands },
      atByNode: { [node]: at },
    });
    moved += (spec.moved(at) * spec.every) / SEC;
    commands += (spec.commands * spec.every) / SEC;
  }
}

describe('NodeRedirectHistory', () => {
  it('turns the counters into per-second rates between reads', () => {
    const history = new NodeRedirectHistory();
    feed(history, 'a', {
      from: 0,
      to: 40 * SEC,
      every: 10 * SEC,
      moved: () => 100,
      commands: 2000,
    });

    const samples = history.samples(0, 40 * SEC);

    expect(samples).toHaveLength(4);
    expect(samples[0].movedPerSecond.a).toBeCloseTo(100);
    expect(samples[0].commandsPerSecond.a).toBeCloseTo(2000);
  });

  it('times each node by its own read time', () => {
    const history = new NodeRedirectHistory();
    history.add({
      at: 10_000,
      movedByNode: { a: 0 },
      commandsByNode: { a: 0 },
      atByNode: { a: 9_000 },
    });
    history.add({
      at: 20_000,
      movedByNode: { a: 100 },
      commandsByNode: { a: 1000 },
      atByNode: { a: 19_000 },
    });
    history.add({
      at: 30_000,
      movedByNode: { a: 200 },
      commandsByNode: { a: 2000 },
      atByNode: { a: 25_000 },
    });

    const samples = history.samples(0, 30_000);

    expect(samples.map((sample) => sample.movedPerSecond.a)).toEqual([10, 100 / 6]);
  });

  it('skips only the interval where a counter went back', () => {
    const history = new NodeRedirectHistory();
    const reads = [0, 100, 200, 5, 105];
    reads.forEach((moved, index) =>
      history.add({
        at: index * 10 * SEC,
        movedByNode: { a: moved },
        commandsByNode: { a: moved * 10 },
        atByNode: {},
      }),
    );

    const samples = history.samples(0, 60 * SEC);

    expect(samples.map((sample) => sample.at)).toEqual([10 * SEC, 20 * SEC, 40 * SEC]);
    expect(samples.map((sample) => sample.movedPerSecond.a)).toEqual([10, 10, 10]);
  });

  it('skips a node without a command counter', () => {
    const history = new NodeRedirectHistory();
    for (const at of [0, 10 * SEC]) {
      history.add({ at, movedByNode: { a: at / 100 }, commandsByNode: {}, atByNode: {} });
    }

    expect(history.samples(0, 10 * SEC)).toEqual([]);
  });

  it('drops reads older than an hour', () => {
    const history = new NodeRedirectHistory();
    feed(history, 'a', {
      from: 0,
      to: PLACEMENT_NODE_CPU_KEEP_MS + 5 * MIN,
      every: MIN,
      moved: () => 1,
      commands: 10,
    });

    expect(history.samples(0, PLACEMENT_NODE_CPU_KEEP_MS + 5 * MIN)[0].at).toBeGreaterThanOrEqual(
      5 * MIN,
    );
  });

  it('sums only the increasing intervals of a rate across a reset', () => {
    const history = new NodeRedirectHistory();
    [0, 100, 200, 0, 100].forEach((moved, index) =>
      history.add({
        at: index * 10 * SEC,
        movedByNode: { a: moved },
        commandsByNode: { a: 0 },
        atByNode: {},
      }),
    );

    expect(history.rate(0, 40 * SEC).a).toBeCloseTo(10);
  });

  it('gives no rate for a node read only at the start of the window', () => {
    const history = new NodeRedirectHistory();
    const read = (at: number, moved: Record<string, number>) =>
      history.add({
        at,
        movedByNode: moved,
        commandsByNode: Object.fromEntries(Object.keys(moved).map((node) => [node, 0])),
        atByNode: {},
      });
    // a: two reads 10 s apart, then unreadable for the rest of the 10 minutes. b: every 10 s.
    read(0, { a: 0, b: 0 });
    read(10 * SEC, { a: 0, b: 300 });
    for (let at = 20 * SEC; at <= 10 * MIN; at += 10 * SEC) read(at, { b: (at / SEC) * 30 });

    const rates = history.rate(0, 10 * MIN);
    expect(rates).not.toHaveProperty('a');
    expect(rates.b).toBeCloseTo(30);
  });

  it('gives no rate for a node whose reads stop before the last third', () => {
    const history = new NodeRedirectHistory();
    for (let at = 0; at <= 6 * MIN; at += 10 * SEC) {
      history.add({ at, movedByNode: { a: at / SEC }, commandsByNode: { a: 0 }, atByNode: {} });
    }

    expect(history.rate(0, 10 * MIN)).not.toHaveProperty('a');
  });
});

describe('judgeRedirects', () => {
  const window = { from: 0, to: 10 * MIN };

  function samplesOf(
    moved: (at: number) => number,
    commands: number,
    node = 'a',
    every = 10 * SEC,
  ): RedirectSample[] {
    const samples: RedirectSample[] = [];
    for (let at = every; at <= window.to; at += every) {
      samples.push({
        at,
        fromByNode: { [node]: at - every },
        movedPerSecond: { [node]: moved(at) },
        commandsPerSecond: { [node]: commands },
      });
    }
    return samples;
  }

  it('marks a flat stale rate on the source as sustained', () => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 0 },
      samples: samplesOf(() => 500, 20_000),
      window,
    });

    expect(rows).toHaveLength(1);
    expect(rows![0]).toMatchObject({ nodeId: 'a', sustained: true, beforePerSecond: 0 });
    expect(rows![0].movedPerSecond).toBeCloseTo(500);
    expect(rows![0].shareOfRequests).toBeCloseTo(500 / 20_500);
  });

  it('does not mark clients that refreshed their slot map', () => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 0 },
      samples: samplesOf((at) => (at <= MIN ? 3000 : 0), 20_000),
      window,
    });

    expect(rows![0].sustained).toBe(false);
  });

  it('does not count the background rate the node had before the move', () => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 30 },
      samples: samplesOf(() => 30, 20_000),
      window,
    });

    expect(rows![0]).toMatchObject({ movedPerSecond: 0, beforePerSecond: 30, sustained: false });
  });

  it('counts only the increase over the rate before the move, as a share of all the requests', () => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 1000 },
      samples: samplesOf(() => 1500, 8500),
      window,
    });

    expect(rows![0]).toMatchObject({ movedPerSecond: 500, beforePerSecond: 1000, sustained: true });
    expect(rows![0].shareOfRequests).toBeCloseTo(0.05);
  });

  it('keeps the row of a node without a rate from before the move, but never marks it', () => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: {},
      samples: samplesOf(() => 500, 20_000),
      window,
    });

    expect(rows).toHaveLength(1);
    expect(rows![0]).toMatchObject({
      movedPerSecond: 500,
      beforePerSecond: null,
      lastThirdPerSecond: 500,
      sustained: false,
    });
  });

  it.each([
    ['last', (at: number) => at <= 6.5 * MIN, null],
    ['first', (at: number) => at >= 3.5 * MIN, 500],
  ])('does not mark a node without a read in the %s third', (_, read, lastThirdPerSecond) => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 0 },
      samples: samplesOf(() => 500, 20_000).filter((sample) => read(sample.at)),
      window,
    });

    expect(rows).toHaveLength(1);
    expect(rows![0]).toMatchObject({ movedPerSecond: 500, lastThirdPerSecond, sustained: false });
  });

  it('does not take an interval that started before the last third as a read of it', () => {
    const history = new NodeRedirectHistory();
    const add = (at: number, moved: number) =>
      history.add({
        at,
        movedByNode: { a: moved },
        commandsByNode: { a: (at / SEC) * 1000 },
        atByNode: {},
      });
    for (let at = 0; at <= 6 * MIN; at += 10 * SEC) add(at, (at / SEC) * 500);
    // The clients refresh at 6:40, and the reads between 6:00 and 10:00 fail.
    add(10 * MIN, 400 * 500);

    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 0 },
      samples: history.samples(window.from, window.to),
      window,
    });

    expect(rows![0]).toMatchObject({
      movedPerSecond: 500,
      lastThirdPerSecond: null,
      sustained: false,
    });
  });

  it.each([
    ['before the window', 1000, false],
    ['at the start of the window', 0, true],
  ])('judges a first interval that starts %s', (_, early, sustained) => {
    const history = new NodeRedirectHistory();
    const moved = [0, 4500, 9100, 11_400, 13_700, 16_000];
    [0, 10, 30, 40, 50, 60].forEach((second, index) =>
      history.add({
        at: second * SEC,
        movedByNode: { a: moved[index] },
        commandsByNode: { a: second * 1000 },
        atByNode: { a: second * SEC - early },
      }),
    );
    const short = { from: 0, to: MIN };

    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 0 },
      samples: history.samples(short.from, short.to),
      window: short,
    });

    expect(rows![0]).toMatchObject({ lastThirdPerSecond: 230, sustained });
  });

  it('needs the redirects to be at least 1% of the requests', () => {
    const rows = judgeRedirects({
      sources: ['a'],
      before: { a: 0 },
      samples: samplesOf(() => 25, 5000),
      window,
    });

    expect(rows![0].shareOfRequests).toBeLessThan(0.01);
    expect(rows![0].sustained).toBe(false);
  });

  it('leaves out a node with fewer than 3 reads or reads over less than half the window', () => {
    const few = samplesOf(() => 500, 20_000, 'a', 3 * MIN).slice(0, 2);
    const early = samplesOf(() => 500, 20_000).filter((sample) => sample.at <= 2 * MIN);

    expect(judgeRedirects({ sources: ['a'], before: { a: 0 }, samples: few, window })).toBeNull();
    expect(judgeRedirects({ sources: ['a'], before: { a: 0 }, samples: early, window })).toBeNull();
  });

  it('gives one row per source, and omits one that was not read', () => {
    const samples = [...samplesOf(() => 500, 20_000, 'a'), ...samplesOf(() => 0, 20_000, 'b')].sort(
      (x, y) => x.at - y.at,
    );
    const merged = samples.reduce<RedirectSample[]>((all, sample) => {
      const same = all.find((each) => each.at === sample.at);
      if (!same) return [...all, sample];
      Object.assign(same.fromByNode, sample.fromByNode);
      Object.assign(same.movedPerSecond, sample.movedPerSecond);
      Object.assign(same.commandsPerSecond, sample.commandsPerSecond);
      return all;
    }, []);

    const rows = judgeRedirects({
      sources: ['a', 'b', 'c'],
      before: { a: 0, b: 0 },
      samples: merged,
      window,
    });

    expect(rows!.map((row) => [row.nodeId, row.sustained])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });
});

describe('redirectsBeforeOf', () => {
  it('reads the stored rates and ignores anything else', () => {
    expect(redirectsBeforeOf({ redirects: { a: 5, b: 'x', c: NaN } })).toEqual({ a: 5 });
    expect(redirectsBeforeOf({})).toEqual({});
    expect(redirectsBeforeOf(null)).toEqual({});
  });
});

describe('movedCountOf', () => {
  it.each([
    [{ errorstat_MOVED: 'count=12' }, true, 12],
    [{ errorstat_OTHER: 'count=3' }, true, 0],
    [undefined, true, 0],
    [undefined, false, null],
    [{ errorstat_MOVED: 'count=abc' }, true, null],
    [{ errorstat_MOVED: 'garbage' }, true, null],
  ])('reads %j (stats read: %s) as %s', (errorstats, statsRead, expected) => {
    expect(movedCountOf(errorstats, statsRead)).toBe(expected);
  });
});

describe('staleClientsOf', () => {
  const NOW = 100 * 60 * MIN;
  const row = (sustained: boolean) => ({
    nodeId: 'a',
    movedPerSecond: 500,
    beforePerSecond: 0,
    commandsPerSecond: 20_000,
    shareOfRequests: 0.02,
    lastThirdPerSecond: 500,
    sustained,
  });
  const action = (id: string, verifiedAt: number | null, sustained: boolean) =>
    ({
      id,
      verifiedAt,
      verdict: { verdict: 'pass', redirects: [row(sustained)] },
    }) as unknown as PlacementAction;

  it('returns the newest action verified in the last 24 hours with a sustained row', () => {
    const found = staleClientsOf(
      [action('old', NOW - 5 * 60 * MIN, true), action('new', NOW - 60 * MIN, true)],
      NOW,
    );

    expect(found).toMatchObject({ actionId: 'new', verifiedAt: NOW - 60 * MIN });
    expect(found!.rows).toHaveLength(1);
  });

  it.each([
    ['not sustained', action('a', NOW - MIN, false)],
    ['older than 24 hours', action('a', NOW - 25 * 60 * MIN, true)],
    ['not verified', action('a', null, true)],
  ])('ignores an action that is %s', (_, each) => {
    expect(staleClientsOf([each], NOW)).toBeNull();
  });
});
