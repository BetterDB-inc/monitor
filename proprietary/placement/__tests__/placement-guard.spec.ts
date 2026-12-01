import { defaultPlacementSettings } from '@betterdb/shared';
import {
  guardThresholdMs,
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
