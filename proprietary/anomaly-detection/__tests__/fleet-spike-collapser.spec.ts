import { FleetSpikeCollapser, FleetSpikeDeps } from '../fleet-spike-collapser';
import { AnomalyEvent, AnomalySeverity, AnomalyType, MetricType } from '../types';

const WINDOW = 10_000;
const HOLD = 300_000;

let seq = 0;
function spike(
  connectionId: string,
  over: Partial<AnomalyEvent> = {},
): AnomalyEvent {
  seq += 1;
  return {
    id: `a${seq}`,
    timestamp: Date.now(),
    metricType: MetricType.OPS_PER_SEC,
    anomalyType: AnomalyType.SPIKE,
    severity: AnomalySeverity.WARNING,
    value: 400,
    baseline: 100,
    stdDev: 50,
    zScore: 6,
    threshold: 2,
    message: `ops spike on ${connectionId}`,
    resolved: false,
    connectionId,
    ...over,
  };
}

describe('FleetSpikeCollapser', () => {
  let emitted: Array<{ anomaly: AnomalyEvent; notify: boolean; audience?: string[] }>;
  let pollInterval: number;
  let polledSince: number | undefined;
  let registered: number;
  let polled: number;
  let scopes: Record<string, string>;
  let floor: number;

  function make(windowMs = WINDOW): FleetSpikeCollapser {
    const deps: FleetSpikeDeps = {
      now: () => Date.now(),
      scopeOf: (id) => scopes[id] ?? 's',
      registeredInScope: () => registered,
      polledInScope: (_scope, since) => {
        polledSince = since;
        return polled;
      },
      pollIntervalMs: () => pollInterval,
      floorOf: () => floor,
      emit: (anomaly, notify, audience) => emitted.push({ anomaly, notify, audience }),
    };
    return new FleetSpikeCollapser(
      { windowMs, minFraction: 0.5, minNodes: 3, holdMs: HOLD },
      deps,
    );
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    emitted = [];
    registered = 10;
    polled = 10;
    scopes = {};
    floor = 0;
    pollInterval = 1000;
    polledSince = undefined;
  });

  afterEach(() => jest.useRealTimers());

  const nodes = (count: number) => Array.from({ length: count }, (_, i) => `c${i}`);

  it('collapses ten nodes into one notified leader', () => {
    const c = make();
    nodes(10).forEach((id, i) => {
      jest.setSystemTime(1_000_000 + i * 200);
      c.offer(spike(id));
    });
    expect(emitted).toHaveLength(0);
    jest.advanceTimersByTime(WINDOW);
    expect(emitted).toHaveLength(10);
    const notified = emitted.filter((e) => e.notify);
    expect(notified).toHaveLength(1);
    const leader = notified[0].anomaly;
    expect(leader.clusterWide).toBe(true);
    expect(leader.affectedConnections).toBe(10);
    expect(leader.scopeConnections).toBe(10);
    expect(leader.message).toContain('on 10 of 10 nodes');
    const members = emitted.filter((e) => !e.notify).map((e) => e.anomaly);
    expect(members).toHaveLength(9);
    members.forEach((m) => expect(m.fleetEpisodeId).toBe(leader.id));
    expect(emitted[0].anomaly).toBe(leader);
  });

  it('two of ten stay per node', () => {
    const c = make();
    c.offer(spike('c0'));
    c.offer(spike('c1'));
    expect(emitted).toHaveLength(0);
    jest.advanceTimersByTime(WINDOW);
    expect(emitted.map((e) => e.notify)).toEqual([true, true]);
    emitted.forEach((e) => {
      expect(e.anomaly.clusterWide).toBeUndefined();
      expect(e.anomaly.fleetEpisodeId).toBeUndefined();
    });
  });

  it('leader takes the highest severity', () => {
    polled = 3;
    const c = make();
    c.offer(spike('c0'));
    c.offer(spike('c1', { severity: AnomalySeverity.CRITICAL }));
    c.offer(spike('c2'));
    jest.advanceTimersByTime(WINDOW);
    const leader = emitted.find((e) => e.notify)!.anomaly;
    expect(leader.connectionId).toBe('c1');
    expect(leader.severity).toBe(AnomalySeverity.CRITICAL);
  });

  it('absorbs a re-fire during the hold', () => {
    const c = make();
    nodes(5).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    const leader = emitted.find((e) => e.notify)!.anomaly;
    emitted = [];
    jest.advanceTimersByTime(60_000);
    c.offer(spike('c3'));
    expect(emitted).toHaveLength(1);
    expect(emitted[0].notify).toBe(false);
    expect(emitted[0].anomaly.fleetEpisodeId).toBe(leader.id);
  });

  it('a node outside the alert notifies its own webhooks once during the hold', () => {
    const c = make();
    nodes(5).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    const leader = emitted.find((e) => e.notify)!.anomaly;
    emitted = [];
    c.offer(spike('c5', { value: 300 }));
    c.offer(spike('c5', { value: 300 }));
    c.offer(spike('c3'));
    expect(emitted.map((e) => [e.anomaly.connectionId, e.notify, e.audience])).toEqual([
      ['c5', false, ['c5']],
      ['c5', false, undefined],
      ['c3', false, undefined],
    ]);
    expect(emitted.every((e) => e.anomaly.fleetEpisodeId === leader.id)).toBe(true);
    expect(emitted.every((e) => e.anomaly.fleetJoinedLate === true)).toBe(true);
  });

  it('members of the alert itself are not marked as joining late', () => {
    const c = make();
    nodes(5).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    expect(emitted.some((e) => e.anomaly.fleetJoinedLate)).toBe(false);
  });

  it('escalation is not absorbed', () => {
    const c = make();
    nodes(5).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    emitted = [];
    jest.advanceTimersByTime(60_000);
    c.offer(spike('c3', { severity: AnomalySeverity.CRITICAL }));
    expect(emitted).toHaveLength(0);
    jest.advanceTimersByTime(WINDOW);
    expect(emitted).toEqual([expect.objectContaining({ notify: true })]);
  });

  it('a value above the episode max by more than the floor is not absorbed', () => {
    floor = 100;
    const c = make();
    nodes(5).forEach((id) => c.offer(spike(id, { value: 400 })));
    jest.advanceTimersByTime(WINDOW);
    emitted = [];
    c.offer(spike('c1', { value: 450 }));
    expect(emitted.map((e) => e.notify)).toEqual([false]);
    c.offer(spike('c2', { value: 600 }));
    expect(emitted).toHaveLength(1);
  });

  it('the hold ends after holdMs', () => {
    const c = make();
    nodes(5).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW + HOLD + 1);
    emitted = [];
    c.offer(spike('c1'));
    expect(emitted).toHaveLength(0);
  });

  it('separate scopes never share an episode', () => {
    nodes(10).forEach((id, i) => (scopes[id] = i < 5 ? 's1' : 's2'));
    registered = 20;
    polled = 20;
    const c = make();
    nodes(10).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    expect(emitted).toHaveLength(10);
    expect(emitted.every((e) => e.notify && !e.anomaly.clusterWide)).toBe(true);
  });

  it('standalone bypasses', () => {
    registered = 1;
    const c = make();
    c.offer(spike('c0'));
    expect(emitted).toEqual([expect.objectContaining({ notify: true })]);
  });

  it('windowMs 0 bypasses', () => {
    const c = make(0);
    nodes(10).forEach((id) => c.offer(spike(id)));
    expect(emitted).toHaveLength(10);
    expect(emitted.every((e) => e.notify)).toBe(true);
  });

  it('a node firing twice counts once', () => {
    registered = 4;
    polled = 4;
    const c = make();
    c.offer(spike('c0'));
    c.offer(spike('c0'));
    c.offer(spike('c1'));
    jest.advanceTimersByTime(WINDOW);
    expect(emitted.filter((e) => e.anomaly.clusterWide)).toHaveLength(0);
    expect(emitted).toHaveLength(3);
  });

  it('silent nodes do not count toward m', () => {
    polled = 6;
    const c = make();
    nodes(4).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    const leader = emitted.find((e) => e.notify)!.anomaly;
    expect(leader.clusterWide).toBe(true);
    expect(leader.message).toContain('on 4 of 6 nodes');
  });

  it('flush sends the findings of a per-node episode on their own', () => {
    const c = make();
    nodes(4).forEach((id) => c.offer(spike(id)));
    c.flush();
    expect(emitted).toHaveLength(4);
    expect(emitted.every((e) => e.notify)).toBe(true);
    jest.advanceTimersByTime(WINDOW);
    expect(emitted).toHaveLength(4);
  });

  it('flush sends one alert for a cluster-wide episode', () => {
    polled = 4;
    const c = make();
    nodes(4).forEach((id) => c.offer(spike(id)));
    c.flush();
    expect(emitted).toHaveLength(4);
    expect(emitted.filter((e) => e.notify)).toHaveLength(1);
    expect(emitted.find((e) => e.notify)!.anomaly.clusterWide).toBe(true);
  });

  it('ordinary findings fold into the hold while an escalation is open', () => {
    const c = make();
    nodes(7).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    const leader = emitted.find((e) => e.notify)!.anomaly;
    emitted = [];
    jest.advanceTimersByTime(60_000);
    c.offer(spike('c7', { severity: AnomalySeverity.CRITICAL }));
    c.offer(spike('c8'));
    c.offer(spike('c9'));
    jest.advanceTimersByTime(WINDOW);
    expect(emitted.filter((e) => e.notify).map((e) => e.anomaly.connectionId)).toEqual(['c7']);
    const folded = emitted.filter((e) => !e.notify);
    expect(folded.map((e) => e.anomaly.connectionId)).toEqual(['c8', 'c9']);
    expect(folded.every((e) => e.anomaly.fleetEpisodeId === leader.id)).toBe(true);
  });

  it('spike and drop are separate episodes', () => {
    const c = make();
    c.offer(spike('c0'));
    c.offer(spike('c1'));
    c.offer(spike('c2', { anomalyType: AnomalyType.DROP }));
    c.offer(spike('c3', { anomalyType: AnomalyType.DROP }));
    jest.advanceTimersByTime(WINDOW);
    expect(emitted).toHaveLength(4);
    expect(emitted.every((e) => e.notify)).toBe(true);
  });

  it('a finding offered after flush is sent at once', () => {
    const c = make();
    c.flush();
    c.offer(spike('c1'));
    expect(emitted).toEqual([expect.objectContaining({ notify: true })]);
  });

  describe('a drop episode hold', () => {
    const drop = (id: string, value: number) => spike(id, { anomalyType: AnomalyType.DROP, value });

    function openDropHold(): FleetSpikeCollapser {
      floor = 50;
      const c = make();
      nodes(5).forEach((id) => c.offer(drop(id, 300)));
      jest.advanceTimersByTime(WINDOW);
      emitted = [];
      return c;
    }

    it('does not absorb a deeper drop', () => {
      const c = openDropHold();
      c.offer(drop('c1', 100));
      expect(emitted).toHaveLength(0);
    });

    it('absorbs a drop no deeper than the floor', () => {
      const c = openDropHold();
      c.offer(drop('c1', 280));
      expect(emitted).toEqual([expect.objectContaining({ notify: false })]);
    });
  });

  it('counts nodes polled up to one poll interval before the first finding', () => {
    pollInterval = 30_000;
    const c = make();
    nodes(3).forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    expect(polledSince).toBe(1_000_000 - 30_000);
  });

  it("sends the leader's alert to the members' connections too", () => {
    polled = 4;
    const c = make();
    ['c0', 'c1', 'c2', 'c2'].forEach((id) => c.offer(spike(id)));
    jest.advanceTimersByTime(WINDOW);
    const leader = emitted.find((e) => e.notify)!;
    expect(leader.audience?.sort()).toEqual(['c0', 'c1', 'c2'].filter((id) => id !== leader.anomaly.connectionId));
  });
});
