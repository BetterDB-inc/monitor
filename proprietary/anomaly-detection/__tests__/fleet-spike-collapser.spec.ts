import { FleetOutagePolicy, FleetSpikeCollapser, FleetSpikeDeps } from '../fleet-spike-collapser';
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
  let nodeKeys: Record<string, string>;
  let updated: AnomalyEvent[];
  let gone: Set<string>;

  function make(
    windowMs = WINDOW,
    outages?: Partial<Record<MetricType, FleetOutagePolicy>>,
  ): FleetSpikeCollapser {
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
      nodeKeyOf: (id) => nodeKeys[id] ?? id,
      update: (leader) => updated.push(leader),
      isLive: (id) => !gone.has(id),
    };
    return new FleetSpikeCollapser(
      { windowMs, minFraction: 0.5, minNodes: 3, holdMs: HOLD, outages },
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
    nodeKeys = {};
    updated = [];
    gone = new Set();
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

  it('the leader is the most severe finding even when an alias of its node reported first', () => {
    nodeKeys = { a: 'n0', b: 'n0' };
    registered = 4;
    polled = 4;
    const c = make();
    c.offer(spike('a'));
    c.offer(spike('b', { severity: AnomalySeverity.CRITICAL, value: 900, message: 'critical on b' }));
    c.offer(spike('c1'));
    c.offer(spike('c2'));
    jest.advanceTimersByTime(WINDOW);
    const notified = emitted.filter((e) => e.notify);
    expect(notified).toHaveLength(1);
    const leader = notified[0].anomaly;
    expect(leader.connectionId).toBe('b');
    expect(leader.value).toBe(900);
    expect(leader.affectedConnections).toBe(3);
    expect(leader.message).toContain('Example: critical on b');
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

  describe('outage policies', () => {
    const MAX_HOLD = 86_400_000;
    const COPY: Partial<Record<MetricType, Partial<Record<AnomalyType, (x: number, y: number) => string>>>> = {
      [MetricType.CLUSTER_STATE]: {
        [AnomalyType.DROP]: (x, y) => `Cluster state is fail on ${x} of ${y} nodes — slots may be uncovered`,
        [AnomalyType.SPIKE]: (x, y) => `Cluster state recovered to ok on ${x} of ${y} nodes`,
      },
      [MetricType.RAFT_HEALTH]: {
        [AnomalyType.DROP]: (x, y) => `Raft has no reachable leader on ${x} of ${y} nodes`,
        [AnomalyType.SPIKE]: (x, y) => `Raft leadership is flapping on ${x} of ${y} nodes`,
      },
    };

    function policy(
      metricType: MetricType,
      outageType: AnomalyType,
      recoveryType?: AnomalyType,
    ): FleetOutagePolicy {
      return {
        windowMs: WINDOW,
        minNodes: 2,
        maxHoldMs: MAX_HOLD,
        outageType,
        recoveryType,
        describe: (anomalyType, affected, inScope) => COPY[metricType]![anomalyType]!(affected, inScope),
      };
    }

    const outages = () => ({
      [MetricType.CLUSTER_STATE]: policy(MetricType.CLUSTER_STATE, AnomalyType.DROP, AnomalyType.SPIKE),
      [MetricType.RAFT_HEALTH]: policy(MetricType.RAFT_HEALTH, AnomalyType.DROP),
    });

    const fail = (id: string) =>
      spike(id, {
        metricType: MetricType.CLUSTER_STATE,
        anomalyType: AnomalyType.DROP,
        severity: AnomalySeverity.CRITICAL,
        value: 0,
        message: `cluster_state fail on ${id}`,
      });
    const ok = (id: string) =>
      spike(id, {
        metricType: MetricType.CLUSTER_STATE,
        anomalyType: AnomalyType.SPIKE,
        severity: AnomalySeverity.INFO,
        value: 1,
        message: `cluster_state ok on ${id}`,
      });
    const noLeader = (id: string) =>
      spike(id, {
        metricType: MetricType.RAFT_HEALTH,
        anomalyType: AnomalyType.DROP,
        severity: AnomalySeverity.CRITICAL,
        value: 0,
        message: `raft has no leader on ${id}`,
      });

    beforeEach(() => {
      registered = 36;
      polled = 36;
    });

    it('two nodes failing group into one alert', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(2_000);
      c.offer(fail('c1'));
      jest.advanceTimersByTime(WINDOW - 2_000);
      const notified = emitted.filter((e) => e.notify);
      expect(notified).toHaveLength(1);
      const leader = notified[0].anomaly;
      expect(leader.clusterWide).toBe(true);
      expect(leader.affectedConnections).toBe(2);
      expect(
        leader.message.startsWith('Cluster state is fail on 2 of 36 nodes — slots may be uncovered. Example:'),
      ).toBe(true);
    });

    it('a lone outage pages and opens a hold', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].notify).toBe(true);
      const leader = emitted[0].anomaly;
      expect(leader.clusterWide).toBeUndefined();
      expect(leader.message).toBe('cluster_state fail on c0');
      expect(leader.affectedConnections).toBe(1);
      jest.advanceTimersByTime(60_000);
      c.offer(fail('c1'));
      expect(emitted).toHaveLength(2);
      expect(emitted[1]).toEqual({
        anomaly: expect.objectContaining({ connectionId: 'c1', fleetJoinedLate: true, fleetEpisodeId: leader.id }),
        notify: false,
        audience: ['c1'],
      });
      expect(updated).toHaveLength(1);
      expect(updated[0]).toBe(leader);
      expect(leader.clusterWide).toBe(true);
      expect(leader.affectedConnections).toBe(2);
      expect(leader.scopeConnections).toBe(36);
      expect(leader.message).toBe(
        'Cluster state is fail on 2 of 36 nodes — slots may be uncovered. Example: cluster_state fail on c0',
      );
    });

    it('a node already counted joins the hold without an update', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      emitted = [];
      c.offer(fail('c0'));
      expect(emitted).toEqual([{ anomaly: expect.objectContaining({ connectionId: 'c0' }), notify: false, audience: undefined }]);
      expect(updated).toHaveLength(0);
    });

    it('the outage hold outlives holdMs', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted[0].anomaly;
      emitted = [];
      jest.advanceTimersByTime(400_000);
      c.offer(fail('c1'));
      expect(emitted).toEqual([
        { anomaly: expect.objectContaining({ fleetJoinedLate: true, fleetEpisodeId: leader.id }), notify: false, audience: ['c1'] },
      ]);
    });

    it('a fault after recovery pages again', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      c.offer(fail('c1'));
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.filter((e) => e.notify)).toHaveLength(1);
      c.offer(ok('c0'));
      jest.advanceTimersByTime(30_000);
      emitted = [];
      const again = fail('c0');
      c.offer(again);
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted).toEqual([expect.objectContaining({ anomaly: again, notify: true })]);
      expect(again.fleetJoinedLate).toBeUndefined();
    });

    it('a recovery keeps the timed hold', () => {
      const c = make(WINDOW, outages());
      c.offer(ok('c0'));
      c.offer(ok('c1'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted.find((e) => e.notify)!.anomaly;
      expect(leader.message.startsWith('Cluster state recovered to ok on 2 of 36 nodes. Example:')).toBe(true);
      emitted = [];
      c.offer(ok('c2'));
      expect(emitted.map((e) => e.notify)).toEqual([false]);
      jest.advanceTimersByTime(HOLD + 1);
      emitted = [];
      c.offer(ok('c3'));
      expect(emitted).toHaveLength(0);
    });

    it('a new outage ends the recovery hold', () => {
      const c = make(WINDOW, outages());
      c.offer(ok('c0'));
      c.offer(ok('c1'));
      jest.advanceTimersByTime(WINDOW);
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      emitted = [];
      const recovered = ok('c0');
      c.offer(recovered);
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted).toEqual([expect.objectContaining({ anomaly: recovered, notify: true })]);
    });

    it('a recovery inside the window opens no outage hold', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(3_000);
      c.offer(ok('c0'));
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.filter((e) => e.anomaly.anomalyType === AnomalyType.DROP).map((e) => e.notify)).toEqual([true]);
      jest.advanceTimersByTime(60_000);
      emitted = [];
      const next = fail('c1');
      c.offer(next);
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted).toEqual([expect.objectContaining({ anomaly: next, notify: true })]);
      expect(next.fleetJoinedLate).toBeUndefined();
    });

    it('a hold whose counted connections are all gone does not absorb a new outage', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => e.notify)).toEqual([true]);
      gone.add('c0');
      jest.advanceTimersByTime(3 * 3_600_000);
      emitted = [];
      const next = fail('c1');
      c.offer(next);
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted).toEqual([expect.objectContaining({ anomaly: next, notify: true })]);
      expect(next.fleetJoinedLate).toBeUndefined();
      expect(updated).toHaveLength(0);
    });

    it('a hold with one counted connection still live absorbs a new outage', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      c.offer(fail('c1'));
      jest.advanceTimersByTime(WINDOW);
      gone.add('c0');
      emitted = [];
      c.offer(fail('c2'));
      expect(emitted.map((e) => [e.anomaly.connectionId, e.notify])).toEqual([['c2', false]]);
    });

    it('fail, ok, fail inside one window pages fail, recovered, fail in order', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(2_000);
      c.offer(ok('c0'));
      jest.advanceTimersByTime(2_000);
      const again = fail('c0');
      c.offer(again);
      jest.advanceTimersByTime(30_000);
      expect(emitted.map((e) => [e.anomaly.anomalyType, e.notify])).toEqual([
        [AnomalyType.DROP, true],
        [AnomalyType.SPIKE, true],
        [AnomalyType.DROP, true],
      ]);
      expect(emitted[2].anomaly).toBe(again);
      expect(again.fleetEpisodeId).toBeUndefined();
    });

    it('a fail inside a grouped recovery window still lets the next recovery page', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      c.offer(fail('c1'));
      jest.advanceTimersByTime(WINDOW);
      c.offer(ok('c0'));
      c.offer(ok('c1'));
      jest.advanceTimersByTime(2_000);
      c.offer(fail('c0'));
      jest.advanceTimersByTime(30_000);
      c.offer(ok('c0'));
      jest.advanceTimersByTime(30_000);
      expect(emitted.filter((e) => e.notify).map((e) => e.anomaly.anomalyType)).toEqual([
        AnomalyType.DROP,
        AnomalyType.SPIKE,
        AnomalyType.DROP,
        AnomalyType.SPIKE,
      ]);
    });

    it('endHoldLedBy ends only the hold that leader opened', () => {
      const c = make(WINDOW, outages());
      c.offer(noLeader('c0'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted[0].anomaly;
      c.endHoldLedBy('another-leader');
      emitted = [];
      c.offer(noLeader('c1'));
      expect(emitted.map((e) => e.notify)).toEqual([false]);

      c.endHoldLedBy(leader.id);
      emitted = [];
      c.offer(noLeader('c2'));
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => e.notify)).toEqual([true]);
    });

    it('endHoldLedBy ends a spike hold that leader opened', () => {
      const c = make(WINDOW, outages());
      const churn = (id: string) => spike(id, { metricType: MetricType.RAFT_HEALTH });
      ['c0', 'c1'].forEach((id) => c.offer(churn(id)));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted.find((e) => e.notify)!.anomaly;
      emitted = [];
      c.offer(churn('c0'));
      expect(emitted.map((e) => e.notify)).toEqual([false]);

      c.endHoldLedBy(leader.id);
      emitted = [];
      ['c0', 'c1'].forEach((id) => c.offer(churn(id)));
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => e.notify)).toEqual([true, false]);
    });

    it('endOutageLedBy leaves a spike hold that leader opened', () => {
      const c = make(WINDOW, outages());
      const churn = (id: string) => spike(id, { metricType: MetricType.RAFT_HEALTH });
      ['c0', 'c1'].forEach((id) => c.offer(churn(id)));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted.find((e) => e.notify)!.anomaly;

      c.endOutageLedBy(leader.id);
      emitted = [];
      c.offer(churn('c2'));

      expect(emitted.map((e) => [e.anomaly.fleetEpisodeId, e.notify])).toEqual([[leader.id, false]]);
    });

    it('maxHoldMs ends a forgotten hold', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW + MAX_HOLD + 1);
      emitted = [];
      c.offer(fail('c1'));
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => e.notify)).toEqual([true]);
    });

    it('a more severe finding still escalates out of the outage hold', () => {
      const c = make(WINDOW, outages());
      c.offer({ ...fail('c0'), severity: AnomalySeverity.WARNING });
      jest.advanceTimersByTime(WINDOW);
      emitted = [];
      c.offer(fail('c1'));
      expect(emitted).toHaveLength(0);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => e.notify)).toEqual([true]);
    });

    it('nodes are counted once across alias connections', () => {
      nodeKeys = { seed: 'n0', c0: 'n0' };
      const c = make(WINDOW, outages());
      c.offer(fail('seed'));
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      const notified = emitted.filter((e) => e.notify);
      expect(notified).toHaveLength(1);
      expect(notified[0].anomaly.clusterWide).toBeUndefined();
      expect(notified[0].anomaly.affectedConnections).toBe(1);
      expect(emitted.some((e) => e.anomaly.clusterWide)).toBe(false);
    });

    it('a node identified after its hold opened is not counted twice', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted[0].anomaly;
      nodeKeys = { c0: 'n0', alias: 'n0' };
      c.offer(fail('alias'));
      expect(leader.affectedConnections).toBe(1);
      expect(leader.clusterWide).toBeUndefined();
      expect(updated).toHaveLength(0);
    });

    it("an alias connection's first report during the hold reaches its own webhooks once", () => {
      nodeKeys = { c0: 'n0', alias: 'n0' };
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      jest.advanceTimersByTime(WINDOW);
      emitted = [];
      c.offer(fail('alias'));
      c.offer(fail('alias'));
      expect(emitted.map((e) => e.audience)).toEqual([['alias'], undefined]);
      expect(updated).toHaveLength(0);
    });

    it('a removed alias keeps its node when another node joins', () => {
      nodeKeys = { c0: 'n0', c1: 'n1', alias: 'n1' };
      const c = make(WINDOW, outages());
      ['c0', 'c1', 'alias'].forEach((id) => c.offer(fail(id)));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted.find((e) => e.notify)!.anomaly;
      expect(leader.affectedConnections).toBe(2);
      delete nodeKeys.alias;
      gone.add('alias');

      c.offer(fail('c2'));

      expect(leader.affectedConnections).toBe(3);
      expect(leader.message.startsWith('Cluster state is fail on 3 of 36 nodes')).toBe(true);
    });

    it('a removed connection drops its report still held in the window', () => {
      const c = make(WINDOW, outages());
      c.offer(noLeader('c0'));
      c.offer(noLeader('c1'));
      c.forgetConnection('c0');
      expect(c.hasPending('c0', MetricType.RAFT_HEALTH, AnomalyType.DROP)).toBe(false);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => [e.anomaly.connectionId, e.notify])).toEqual([['c1', true]]);
    });

    it('a report during a paused hold pages on its own once the hold ends', () => {
      const c = make(WINDOW, outages());
      c.offer(noLeader('c0'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted[0].anomaly;
      emitted = [];
      c.pauseHoldLedBy(leader.id);
      const late = noLeader('c1');
      c.offer(late);
      expect(emitted).toHaveLength(0);
      expect(c.hasPending('c1', MetricType.RAFT_HEALTH, AnomalyType.DROP)).toBe(true);
      expect(c.pendingOf('c1')).toEqual([late]);

      c.endHoldLedBy(leader.id);
      c.resumeHoldLedBy(leader.id);

      expect(emitted).toEqual([expect.objectContaining({ anomaly: late, notify: true })]);
      expect(late.fleetEpisodeId).toBeUndefined();
      expect(late.fleetJoinedLate).toBeUndefined();
      emitted = [];
      c.offer(noLeader('c2'));
      expect(emitted.map((e) => [e.anomaly.fleetEpisodeId, e.notify])).toEqual([[late.id, false]]);
    });

    it('a report during a paused hold joins it when the hold resumes', () => {
      const c = make(WINDOW, outages());
      c.offer(noLeader('c0'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted[0].anomaly;
      emitted = [];
      c.pauseHoldLedBy(leader.id);
      c.pauseHoldLedBy(leader.id);
      const late = noLeader('c1');
      c.offer(late);
      c.resumeHoldLedBy(leader.id);
      expect(emitted).toHaveLength(0);

      c.resumeHoldLedBy(leader.id);

      expect(emitted).toEqual([{ anomaly: late, notify: false, audience: ['c1'] }]);
      expect(late.fleetEpisodeId).toBe(leader.id);
      expect(leader.affectedConnections).toBe(2);
    });

    it('a removed connection drops its report waiting on a paused hold', () => {
      const c = make(WINDOW, outages());
      c.offer(noLeader('c0'));
      jest.advanceTimersByTime(WINDOW);
      const leader = emitted[0].anomaly;
      emitted = [];
      c.pauseHoldLedBy(leader.id);
      c.offer(noLeader('c1'));
      c.forgetConnection('c1');
      c.endHoldLedBy(leader.id);
      jest.advanceTimersByTime(WINDOW);
      expect(emitted).toHaveLength(0);
    });

    it('hasPending is true only inside the window', () => {
      const c = make(WINDOW, outages());
      c.offer(fail('c0'));
      expect(c.hasPending('c0', MetricType.CLUSTER_STATE, AnomalyType.DROP)).toBe(true);
      expect(c.hasPending('c1', MetricType.CLUSTER_STATE, AnomalyType.DROP)).toBe(false);
      expect(c.hasPending('c0', MetricType.CLUSTER_STATE, AnomalyType.SPIKE)).toBe(false);
      jest.advanceTimersByTime(WINDOW);
      expect(c.hasPending('c0', MetricType.CLUSTER_STATE, AnomalyType.DROP)).toBe(false);
    });

    it('spike metrics keep the #712 rules alongside outage policies', () => {
      const c = make(WINDOW, outages());
      c.offer(spike('c0'));
      c.offer(spike('c1'));
      jest.advanceTimersByTime(WINDOW);
      expect(emitted.map((e) => e.notify)).toEqual([true, true]);
      expect(emitted.every((e) => e.anomaly.clusterWide === undefined)).toBe(true);
    });
  });
});
