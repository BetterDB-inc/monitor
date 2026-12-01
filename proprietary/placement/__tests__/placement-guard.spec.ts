import { defaultPlacementSettings } from '@betterdb/shared';
import {
  guardedNodes,
  guardThresholdMs,
  guardRetryMs,
  guardTripMessage,
  pingBaselineFrom,
  pingBaselineOf,
  PingWindow,
  PLACEMENT_GUARD_PING_MS,
  PLACEMENT_GUARD_TRIP_MS,
} from '../placement-guard';

const settings = defaultPlacementSettings();

const slowFor = (window: PingWindow, nodeId: string, seconds: number, rttMs: number | null) => {
  for (let second = 0; second <= seconds; second += 1) window.add(nodeId, second * 1_000, rttMs);
};

describe('guardThresholdMs', () => {
  it('uses abortLatencyMs when the baseline is low or unknown', () => {
    expect(guardThresholdMs(settings, 5)).toBe(50);
    expect(guardThresholdMs(settings, null)).toBe(50);
  });

  it('uses three times a baseline that is higher', () => {
    expect(guardThresholdMs(settings, 30)).toBe(90);
  });

  it('never goes under the 50 ms floor', () => {
    expect(guardThresholdMs({ ...settings, abortLatencyMs: 10 }, null)).toBe(50);
  });

  it('never goes over the 900 ms PING timeout, since a PING that times out counts as slow', () => {
    expect(guardThresholdMs({ ...settings, abortLatencyMs: 2_000 }, null)).toBe(900);
    expect(guardThresholdMs(settings, 400)).toBe(900);
  });
});

describe('guardRetryMs', () => {
  it('doubles the wait after each refused cancel from 5 seconds up to a minute', () => {
    expect([1, 2, 3, 4, 5, 6].map(guardRetryMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
  });
});

describe('PingWindow', () => {
  it('pings every second and trips after 5 seconds', () => {
    expect(PLACEMENT_GUARD_PING_MS).toBe(1_000);
    expect(PLACEMENT_GUARD_TRIP_MS).toBe(5_000);
  });

  it('does not trip after 4 seconds over the threshold', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 4, 200);

    expect(window.tripped('n1', 50, 4_000)).toBe(false);
  });

  it('trips after 5 seconds over the threshold', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, 200);

    expect(window.tripped('n1', 50, 5_000)).toBe(true);
  });

  it('does not trip on one fresh slow reply after a gap in the samples', () => {
    const window = new PingWindow();
    window.add('n1', 0, 200);
    window.add('n1', 9_000, 200);

    expect(window.tripped('n1', 50, 9_000)).toBe(false);
  });

  it('trips on a slow reply every 2 seconds once they span 5 seconds', () => {
    const window = new PingWindow();
    for (const at of [0, 2_000, 4_000]) window.add('n1', at, 200);

    expect(window.tripped('n1', 50, 4_000)).toBe(false);
    window.add('n1', 6_000, 200);
    expect(window.tripped('n1', 50, 6_000)).toBe(true);
  });

  it('does not trip across a gap of more than 2.5 seconds between two replies', () => {
    const window = new PingWindow();
    for (const at of [0, 1_000, 2_000, 3_000, 5_600, 6_600, 7_600]) window.add('n1', at, 200);

    expect(window.tripped('n1', 50, 7_600)).toBe(false);
    for (const at of [8_600, 9_600, 10_600]) window.add('n1', at, 200);
    expect(window.tripped('n1', 50, 10_600)).toBe(true);
  });

  it('does not trip on three old slow replies and one fresh one', () => {
    const window = new PingWindow();
    for (const at of [0, 1_000, 2_000, 9_000]) window.add('n1', at, 200);

    expect(window.tripped('n1', 50, 9_000)).toBe(false);
  });

  it('counts a missing reply as over the threshold', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, null);

    expect(window.tripped('n1', 50, 5_000)).toBe(true);
  });

  it('starts over after one reply under the threshold', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, 200);
    window.add('n1', 6_000, 10);
    window.add('n1', 7_000, 200);

    expect(window.tripped('n1', 50, 7_000)).toBe(false);
  });

  it('does not trip on a reply that equals the threshold', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, 50);

    expect(window.tripped('n1', 50, 5_000)).toBe(false);
  });

  it('does not trip a node it has no samples of', () => {
    expect(new PingWindow().tripped('n1', 50, 5_000)).toBe(false);
  });

  it('keeps the nodes apart', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, 200);
    slowFor(window, 'n2', 5, 10);

    expect(window.tripped('n1', 50, 5_000)).toBe(true);
    expect(window.tripped('n2', 50, 5_000)).toBe(false);
  });

  it('does not trip on samples older than the window when the node went quiet', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, 200);

    expect(window.tripped('n1', 50, 60_000)).toBe(false);
  });

  it('forgets the nodes it no longer guards', () => {
    const window = new PingWindow();
    slowFor(window, 'n1', 5, 200);
    window.keepOnly([]);

    expect(window.tripped('n1', 50, 5_000)).toBe(false);
  });
});

describe('guardedNodes', () => {
  const action = (loadBefore: unknown) => ({ sourceShardId: 'src', loadBefore });
  const step = { sourceNodeId: 'src', targetNodeId: 't1' };

  it('guards the two primaries with no baseline when the action has none', () => {
    expect(guardedNodes(action(null), step)).toEqual([
      { nodeId: 'src', scope: 'source', p50Ms: null },
      { nodeId: 't1', scope: 'target', p50Ms: null },
    ]);
  });

  it('guards every baseline node of the source and target shards with its baseline', () => {
    const pings = [
      { nodeId: 'src', shardId: 'src', p50Ms: 1 },
      { nodeId: 'src-replica', shardId: 'src', p50Ms: 2 },
      { nodeId: 't1', shardId: 't1', p50Ms: null },
      { nodeId: 't2', shardId: 't2', p50Ms: 3 },
    ];

    expect(guardedNodes(action({ pings }), step)).toEqual([
      { nodeId: 'src', scope: 'source', p50Ms: 1 },
      { nodeId: 'src-replica', scope: 'source', p50Ms: 2 },
      { nodeId: 't1', scope: 'target', p50Ms: null },
    ]);
  });

  it('ignores baseline rows it cannot read', () => {
    const pings = [{ nodeId: 'src-replica', shardId: 'src', p50Ms: 'fast' }, null, 7];

    expect(pingBaselineOf({ pings })).toEqual([]);
    expect(pingBaselineOf({ pings: 'none' })).toEqual([]);
  });
});

describe('pingBaselineFrom', () => {
  const facts = {
    nodes: [
      { id: 'a', shardId: 'a' },
      { id: 'a2', shardId: 'a' },
      { id: 'b', shardId: 'b' },
      { id: 'c', shardId: 'c' },
    ],
    pingP50Ms: { a: 1, b: 2, c: 3 },
  };

  it('keeps the nodes of the shards it is asked about, with null for a node it could not ping', () => {
    expect(pingBaselineFrom(facts, ['a', 'b'])).toEqual([
      { nodeId: 'a', shardId: 'a', p50Ms: 1 },
      { nodeId: 'a2', shardId: 'a', p50Ms: null },
      { nodeId: 'b', shardId: 'b', p50Ms: 2 },
    ]);
  });

  it('has no baseline when the nodes could not be read', () => {
    expect(pingBaselineFrom(null, ['a'])).toBeUndefined();
  });
});

describe('guardTripMessage', () => {
  it('names the node, the threshold and the trip time', () => {
    expect(guardTripMessage('t1', 90)).toBe('PING to node t1 took over 90 ms for 5 seconds.');
  });
});
