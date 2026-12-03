import { NODE_CPU_KEEP_MS, NodeCpuHistory, nodeCpuBeforeOf } from '../placement-node-cpu';

const SECOND = 1_000;

describe('NodeCpuHistory', () => {
  const history = () => {
    const kept = new NodeCpuHistory();
    kept.add(0, { a: 10, b: 20 });
    kept.add(10 * SECOND, { a: 11, b: 22 });
    kept.add(20 * SECOND, { a: 13, b: 23 });
    kept.add(30 * SECOND, { a: 16, b: 26 });
    return kept;
  };

  it('gives the rate of each node between its first and last read in a span', () => {
    expect(history().rate(0, 30 * SECOND)).toEqual({ a: 200_000, b: 200_000 });
    expect(history().rate(5 * SECOND, 30 * SECOND)).toEqual({ a: 250_000, b: 200_000 });
  });

  it('has no rate for a node read once, or not at all, in the span', () => {
    expect(history().rate(25 * SECOND, 40 * SECOND)).toEqual({});
  });

  it('leaves out the read after a restart, whose counter went back', () => {
    const kept = history();
    kept.add(40 * SECOND, { a: 1, b: 27 });

    expect(kept.rate(0, 40 * SECOND)).toEqual({ a: 200_000, b: 175_000 });
  });

  it('adds up the reads on both sides of a restart and skips only the one across it', () => {
    const kept = history();
    kept.add(40 * SECOND, { a: 1, b: 27 });
    kept.add(50 * SECOND, { a: 3, b: 28 });

    expect(kept.rate(0, 50 * SECOND)).toEqual({ a: 200_000, b: 160_000 });
  });

  it('has no rate for a node whose only pair of reads spans a restart', () => {
    const kept = new NodeCpuHistory();
    kept.add(0, { a: 10, b: 20 });
    kept.add(10 * SECOND, { a: 1, b: 21 });

    expect(kept.rate(0, 10 * SECOND)).toEqual({ b: 100_000 });
  });

  it('times each node by when its own counter was read', () => {
    const kept = new NodeCpuHistory();
    kept.add(10 * SECOND, { a: 10, b: 20 }, { a: 0, b: 10 * SECOND });
    kept.add(30 * SECOND, { a: 13, b: 22 }, { a: 25 * SECOND, b: 30 * SECOND });

    expect(kept.rate(0, 30 * SECOND)).toEqual({ a: 120_000, b: 100_000 });
    expect(kept.samples(0, 30 * SECOND)).toEqual([
      { at: 30 * SECOND, nodeCpu: { a: 120_000, b: 100_000 } },
    ]);
  });

  it('turns each pair of reads in a span into one sample', () => {
    expect(history().samples(10 * SECOND, 30 * SECOND)).toEqual([
      { at: 20 * SECOND, nodeCpu: { a: 200_000, b: 100_000 } },
      { at: 30 * SECOND, nodeCpu: { a: 300_000, b: 300_000 } },
    ]);
  });

  it('pairs a node only with its own previous read', () => {
    const kept = new NodeCpuHistory();
    kept.add(0, { a: 10 });
    kept.add(10 * SECOND, { b: 20 });
    kept.add(20 * SECOND, { a: 12, b: 21 });

    expect(kept.samples(0, 20 * SECOND)).toEqual([
      { at: 20 * SECOND, nodeCpu: { a: 100_000, b: 100_000 } },
    ]);
  });

  it('forgets reads older than an hour', () => {
    const kept = history();
    kept.add(NODE_CPU_KEEP_MS + 15 * SECOND, { a: 20, b: 30 });

    expect(kept.size).toBe(3);
    expect(kept.rate(0, 30 * SECOND)).toEqual({ a: 300_000, b: 300_000 });
  });

  it('ignores a read older than the last one', () => {
    const kept = history();
    kept.add(25 * SECOND, { a: 99, b: 99 });

    expect(kept.size).toBe(4);
  });
});

describe('nodeCpuBeforeOf', () => {
  it('reads the node CPU stored as the load before a move', () => {
    expect(nodeCpuBeforeOf({ pings: [], nodeCpu: { a: 1, b: 2 } })).toEqual({ a: 1, b: 2 });
  });

  it('drops values that are not numbers and reads nothing from an old load', () => {
    expect(nodeCpuBeforeOf({ nodeCpu: { a: 1, b: 'x', c: null } })).toEqual({ a: 1 });
    expect(nodeCpuBeforeOf({ pings: [] })).toEqual({});
    expect(nodeCpuBeforeOf(null)).toEqual({});
  });
});
