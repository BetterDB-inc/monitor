import { InfoParser } from '@app/database/parsers/info.parser';
import { IncidentTimelineEntry, matchSequence, matchSequences } from '../incident-timeline';
import { ReplicationStreamSample, ReplicationStreamTracker } from '../replication-stream';
import {
  BACKLOG_COVERAGE_CRITICAL_SEC,
  BACKLOG_COVERAGE_WARNING_SEC,
  RESYNC_ESCALATION_WINDOW_MS,
  backlogCoverageSec,
  createBacklogCoverageState,
  createResyncEscalationState,
  observeBacklogCoverage,
  observeResyncEscalation,
  resyncSettled,
  stepBacklogCoverage,
} from '../recovery-amplification-detector';
import { getSequenceRules } from '../sequence-rules';
import { AnomalyPattern, AnomalySeverity, MetricType } from '../types';

const T0 = 1_700_000_000_000;

function sample(over: Partial<ReplicationStreamSample> = {}): ReplicationStreamSample {
  return {
    timestamp: T0,
    role: 'primary',
    replid: 'r',
    masterReplOffset: 1000,
    bytesPerSec: 10_000,
    bytesPerSecEwma: 10_000,
    replBacklogSize: 1_000_000,
    replicas: [
      { key: 'slave0', addr: '10.0.0.2:6379', state: 'online', offset: 1, lagSec: 0, gapBytes: 0 },
    ],
    ...over,
  };
}

const counters = (full = 0, partialOk = 0, partialErr = 0) => ({ full, partialOk, partialErr });

describe('backlogCoverageSec', () => {
  it('divides the backlog by the write rate', () => {
    expect(backlogCoverageSec(sample())).toBe(100);
  });

  it('uses the instantaneous rate when a burst outruns the smoothing', () => {
    expect(backlogCoverageSec(sample({ bytesPerSec: 100_000 }))).toBe(10);
  });

  it('uses the smoothed rate when the instantaneous rate dips', () => {
    expect(backlogCoverageSec(sample({ bytesPerSec: 100 }))).toBe(100);
  });

  it('holds when a rate or the backlog is unknown', () => {
    expect(backlogCoverageSec(sample({ bytesPerSec: null }))).toBeNull();
    expect(backlogCoverageSec(sample({ bytesPerSecEwma: null }))).toBeNull();
    expect(backlogCoverageSec(sample({ replBacklogSize: null }))).toBeNull();
  });

  it('holds on a primary with no replicas, so a disconnect cannot read as recovery', () => {
    expect(backlogCoverageSec(sample({ replicas: [] }))).toBeNull();
  });

  it('carries no risk on an idle primary or a replica', () => {
    expect(backlogCoverageSec(sample({ bytesPerSecEwma: 10 }))).toBe(Number.POSITIVE_INFINITY);
    expect(backlogCoverageSec(sample({ role: 'replica' }))).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('observeBacklogCoverage', () => {
  const noReplicas = (timestamp: number) => sample({ timestamp, replicas: [] });

  it('holds while a disconnected replica could still return', () => {
    const state = createBacklogCoverageState();

    expect(observeBacklogCoverage(state, noReplicas(T0))).toBeNull();
    expect(observeBacklogCoverage(state, noReplicas(T0 + RESYNC_ESCALATION_WINDOW_MS))).toBeNull();
  });

  it('reads as covered once the last replica has been gone past the resync window', () => {
    const state = createBacklogCoverageState();
    observeBacklogCoverage(state, noReplicas(T0));

    expect(observeBacklogCoverage(state, noReplicas(T0 + RESYNC_ESCALATION_WINDOW_MS + 1))).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it('restarts the wait when a replica comes back', () => {
    const state = createBacklogCoverageState();
    observeBacklogCoverage(state, noReplicas(T0));
    expect(observeBacklogCoverage(state, sample({ timestamp: T0 + 1000 }))).toBe(100);

    observeBacklogCoverage(state, noReplicas(T0 + 2000));

    expect(
      observeBacklogCoverage(state, noReplicas(T0 + 2000 + RESYNC_ESCALATION_WINDOW_MS)),
    ).toBeNull();
  });
});

describe('stepBacklogCoverage', () => {
  const low = BACKLOG_COVERAGE_WARNING_SEC - 1;
  const veryLow = BACKLOG_COVERAGE_CRITICAL_SEC - 1;

  it('warns after three polls below the warning line', () => {
    const state = createBacklogCoverageState();
    expect(stepBacklogCoverage(state, low).escalatedTo).toBeNull();
    expect(stepBacklogCoverage(state, low).escalatedTo).toBeNull();
    expect(stepBacklogCoverage(state, low).escalatedTo).toBe('warning');
    expect(stepBacklogCoverage(state, low).escalatedTo).toBeNull();
  });

  it('restarts the count when coverage recovers between polls', () => {
    const state = createBacklogCoverageState();
    stepBacklogCoverage(state, low);
    stepBacklogCoverage(state, low);
    stepBacklogCoverage(state, BACKLOG_COVERAGE_WARNING_SEC + 1);
    expect(stepBacklogCoverage(state, low).escalatedTo).toBeNull();
  });

  it('escalates to critical once and does not step back down', () => {
    const state = createBacklogCoverageState();
    stepBacklogCoverage(state, veryLow);
    stepBacklogCoverage(state, veryLow);
    expect(stepBacklogCoverage(state, veryLow).escalatedTo).toBe('critical');
    expect(stepBacklogCoverage(state, low).escalatedTo).toBeNull();
    expect(state.level).toBe('critical');
  });

  it('clears only above the re-arm line', () => {
    const state = createBacklogCoverageState();
    for (let i = 0; i < 3; i += 1) stepBacklogCoverage(state, low);

    expect(stepBacklogCoverage(state, BACKLOG_COVERAGE_WARNING_SEC * 1.1).cleared).toBe(false);
    expect(stepBacklogCoverage(state, BACKLOG_COVERAGE_WARNING_SEC * 1.3).cleared).toBe(true);
    expect(state.level).toBe('none');
  });

  it('holds its state when coverage cannot be measured', () => {
    const state = createBacklogCoverageState();
    for (let i = 0; i < 3; i += 1) stepBacklogCoverage(state, low);

    expect(stepBacklogCoverage(state, null)).toEqual({ escalatedTo: null, cleared: false });
    expect(state.level).toBe('warning');
  });
});

describe('observeResyncEscalation', () => {
  const gone = (timestamp: number) => sample({ timestamp, replicas: [] });
  const back = (timestamp: number) => sample({ timestamp });

  it('emits one escalation when the replica returns through a full sync', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(1), 40);
    observeResyncEscalation(state, gone(T0 + 1000), counters(1), null);

    const [escalation, ...rest] = observeResyncEscalation(
      state,
      back(T0 + 31_000),
      counters(2),
      40,
    );

    expect(rest).toEqual([]);
    expect(escalation).toEqual({
      addr: '10.0.0.2:6379',
      occurredAt: T0 + 1000,
      disconnectedForMs: 30_000,
      coverageSec: 40,
      fullSyncs: 1,
      partialSyncErrors: 0,
      syncState: null,
    });
    expect(observeResyncEscalation(state, back(T0 + 32_000), counters(2), 40)).toEqual([]);
  });

  it('counts a sync that started on the poll that saw the disconnect', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(1), 40);
    observeResyncEscalation(state, gone(T0 + 1000), counters(2), null);

    expect(observeResyncEscalation(state, back(T0 + 2000), counters(2), 40)).toHaveLength(1);
  });

  it('escalates on a failed partial sync', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(), 40);
    observeResyncEscalation(state, gone(T0 + 1000), counters(), null);

    const [escalation] = observeResyncEscalation(state, back(T0 + 2000), counters(0, 0, 1), 40);

    expect(escalation.partialSyncErrors).toBe(1);
  });

  it('stays quiet when the backlog covered the disconnect', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(), 40);
    observeResyncEscalation(state, gone(T0 + 1000), counters(), null);

    expect(observeResyncEscalation(state, back(T0 + 2000), counters(0, 1), 40)).toEqual([]);
  });

  it('treats a replica leaving the online state as a disconnect', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(), 40);
    const syncing = sample({
      timestamp: T0 + 1000,
      replicas: [{ ...sample().replicas[0], state: 'send_bulk' }],
    });

    expect(observeResyncEscalation(state, syncing, counters(1), 40)).toHaveLength(1);
    expect(observeResyncEscalation(state, back(T0 + 2000), counters(1), 40)).toEqual([]);
  });

  describe('while the replica is syncing', () => {
    const REPLICA_A = '10.0.0.2:6379';
    const REPLICA_B = '10.0.0.3:6379';
    const line = (addr: string, state: string) => ({
      ...sample().replicas[0],
      addr,
      state,
    });
    const at = (timestamp: number, ...replicas: ReplicationStreamSample['replicas']) =>
      sample({ timestamp, replicas });

    describe('two replicas back in one poll', () => {
      const both = (timestamp: number) =>
        at(timestamp, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));

      const rejoin = (after: ReturnType<typeof counters>) => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, both(T0), counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);
        return observeResyncEscalation(state, both(T0 + 2000), after, 40);
      };

      it('gives each replica its own full sync', () => {
        const escalations = rejoin(counters(2));

        expect(escalations.map((e) => e.addr)).toEqual([REPLICA_A, REPLICA_B]);
        expect(escalations.map((e) => e.fullSyncs)).toEqual([1, 1]);
      });

      it('gives each replica its own failed partial sync', () => {
        const escalations = rejoin(counters(0, 0, 2));

        expect(escalations.map((e) => e.partialSyncErrors)).toEqual([1, 1]);
      });

      it('escalates one replica when only one sync moved', () => {
        expect(rejoin(counters(1, 1)).map((e) => e.fullSyncs)).toEqual([1]);
      });

      it('rounds a share up for the replica that comes first', () => {
        expect(rejoin(counters(3)).map((e) => e.fullSyncs)).toEqual([2, 1]);
      });
    });

    describe('after CONFIG RESETSTAT', () => {
      it('still sees a full sync of a replica that was already gone', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, back(T0), counters(10, 5, 5), 40);
        observeResyncEscalation(state, gone(T0 + 1000), counters(10, 5, 5), null);
        observeResyncEscalation(state, gone(T0 + 2000), counters(), null);

        const [escalation] = observeResyncEscalation(state, back(T0 + 3000), counters(1), 40);

        expect(escalation.fullSyncs).toBe(1);
      });

      it('rebases the full syncs already attributed', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, back(T0), counters(10), 40);
        observeResyncEscalation(state, gone(T0 + 1000), counters(10), null);
        observeResyncEscalation(state, back(T0 + 2000), counters(11), 40);
        observeResyncEscalation(state, back(T0 + 3000), counters(), 40);
        observeResyncEscalation(state, gone(T0 + 4000), counters(), null);

        const [escalation] = observeResyncEscalation(state, back(T0 + 5000), counters(1), 40);

        expect(escalation.fullSyncs).toBe(1);
      });

      it('stays quiet when the reset moved nothing', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, back(T0), counters(10), 40);
        observeResyncEscalation(state, gone(T0 + 1000), counters(10), null);
        observeResyncEscalation(state, gone(T0 + 2000), counters(), null);

        expect(observeResyncEscalation(state, back(T0 + 3000), counters(), 40)).toEqual([]);
      });
    });

    it.each(['wait_bgsave', 'send_bulk', 'bg_transfer', 'rdb_transmitted', 'send_bulk_and_stream'])(
      'emits when the replica enters %s',
      (syncState) => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, back(T0), counters(), 40);
        observeResyncEscalation(state, gone(T0 + 1000), counters(), null);

        const [escalation] = observeResyncEscalation(
          state,
          at(T0 + 3000, line(REPLICA_A, syncState)),
          counters(),
          null,
        );

        expect(escalation).toMatchObject({
          addr: REPLICA_A,
          syncState,
          disconnectedForMs: 2000,
          coverageSec: 40,
        });
      },
    );

    describe('a dual-channel sync', () => {
      // The lines a Valkey 9.1 primary gave for one replica: its RDB channel, then both
      // channels, then the main channel alone while the replica loads.
      const rdbChannel = (timestamp: number) => at(timestamp, line(REPLICA_A, 'wait_bgsave'));
      const bothChannels = (timestamp: number, ...others: ReplicationStreamSample['replicas']) =>
        at(timestamp, line(REPLICA_A, 'wait_bgsave'), line(REPLICA_A, 'bg_transfer'), ...others);
      const loading = (timestamp: number, ...others: ReplicationStreamSample['replicas']) =>
        at(timestamp, line(REPLICA_A, 'bg_transfer'), ...others);

      it('emits once across the channels and the polls', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);

        const polls = [
          rdbChannel(T0 + 2000),
          bothChannels(T0 + 3000),
          loading(T0 + 4000),
          loading(T0 + 2 * RESYNC_ESCALATION_WINDOW_MS),
          at(T0 + 2 * RESYNC_ESCALATION_WINDOW_MS + 1000, line(REPLICA_A, 'online')),
        ].map((poll) => observeResyncEscalation(state, poll, counters(1, 1, 1), null));

        expect(polls.map((escalations) => escalations.length)).toEqual([1, 0, 0, 0, 0]);
      });

      it.each([
        ['the RDB channel first', ['wait_bgsave', 'bg_transfer']],
        ['the main channel first', ['bg_transfer', 'wait_bgsave']],
        ['the RDB channel done', ['rdb_transmitted', 'bg_transfer']],
      ])('emits once when both channels are first read together, %s', (_, states) => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);

        const both = at(T0 + 2000, ...states.map((s) => line(REPLICA_A, s)));

        expect(observeResyncEscalation(state, both, counters(1), null)).toHaveLength(1);
        expect(state.attributedFullSyncs).toBe(2);
      });

      it('emits when the first state read is the main channel, past the escalation window', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);

        expect(observeResyncEscalation(state, loading(T0 + 2000), counters(1), null)).toHaveLength(
          1,
        );
        const late = T0 + 2 * RESYNC_ESCALATION_WINDOW_MS;
        expect(observeResyncEscalation(state, loading(late), counters(1), null)).toEqual([]);
        expect(
          observeResyncEscalation(
            state,
            at(late + 1000, line(REPLICA_A, 'online')),
            counters(1),
            40,
          ),
        ).toEqual([]);
      });

      it('counts the sync once, so another replica keeps its own full sync', () => {
        const state = createResyncEscalationState();
        const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
        observeResyncEscalation(state, online, counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);
        observeResyncEscalation(state, rdbChannel(T0 + 2000), counters(1), null);
        observeResyncEscalation(state, bothChannels(T0 + 3000), counters(1), null);
        observeResyncEscalation(state, loading(T0 + 4000), counters(1), null);
        observeResyncEscalation(state, at(T0 + 5000, line(REPLICA_A, 'online')), counters(1), null);

        const b = observeResyncEscalation(
          state,
          at(T0 + 6000, line(REPLICA_A, 'online'), line(REPLICA_B, 'online')),
          counters(2),
          null,
        );

        expect(b).toMatchObject([{ addr: REPLICA_B, fullSyncs: 1 }]);
      });

      // For up to one cron tick Valkey lists the main channel as online next to the RDB channel.
      it.each([
        ['the RDB channel first', ['wait_bgsave', 'online']],
        ['the main channel first', ['online', 'wait_bgsave']],
        ['the RDB channel done', ['rdb_transmitted', 'online']],
      ])('counts the sync once when the main channel is already online, %s', (_, states) => {
        const state = createResyncEscalationState();
        const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
        observeResyncEscalation(state, online, counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);
        const both = at(T0 + 2000, ...states.map((s) => line(REPLICA_A, s)));

        expect(observeResyncEscalation(state, both, counters(1), null)).toMatchObject([
          { addr: REPLICA_A, fullSyncs: 1 },
        ]);
        observeResyncEscalation(state, at(T0 + 3000, line(REPLICA_A, 'online')), counters(1), null);

        const b = observeResyncEscalation(
          state,
          at(T0 + 4000, line(REPLICA_A, 'online'), line(REPLICA_B, 'online')),
          counters(2),
          null,
        );

        expect(b).toMatchObject([{ addr: REPLICA_B, fullSyncs: 1 }]);
      });
    });

    describe('a Redis 8 RDB-channel sync', () => {
      // The line a Redis 8 primary lists for one replica, read from its source and not captured:
      // the main channel alone, in wait_bgsave and then in send_bulk_and_stream until the RDB
      // is delivered.
      const waiting = (timestamp: number) => at(timestamp, line(REPLICA_A, 'wait_bgsave'));
      const streaming = (timestamp: number) =>
        at(timestamp, line(REPLICA_A, 'send_bulk_and_stream'));

      it('emits once across the states and the polls, and counts the sync once', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);

        const polls = [
          waiting(T0 + 2000),
          streaming(T0 + 3000),
          streaming(T0 + 2 * RESYNC_ESCALATION_WINDOW_MS),
          at(T0 + 2 * RESYNC_ESCALATION_WINDOW_MS + 1000, line(REPLICA_A, 'online')),
        ].map((poll) => observeResyncEscalation(state, poll, counters(1, 0, 1), null));

        expect(polls.map((escalations) => escalations.length)).toEqual([1, 0, 0, 0]);
        expect(state.attributedFullSyncs).toBe(2);
      });

      it('emits when the first state read is send_bulk_and_stream, past the escalation window', () => {
        const state = createResyncEscalationState();
        observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);

        expect(
          observeResyncEscalation(state, streaming(T0 + 2000), counters(1), null),
        ).toHaveLength(1);
        const late = T0 + 2 * RESYNC_ESCALATION_WINDOW_MS;
        expect(observeResyncEscalation(state, streaming(late), counters(1), null)).toEqual([]);
        expect(
          observeResyncEscalation(
            state,
            at(late + 1000, line(REPLICA_A, 'online')),
            counters(1),
            40,
          ),
        ).toEqual([]);
      });

      it('counts the sync once, so another replica keeps its own full sync', () => {
        const state = createResyncEscalationState();
        const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
        observeResyncEscalation(state, online, counters(), 40);
        observeResyncEscalation(state, at(T0 + 1000), counters(), null);
        observeResyncEscalation(state, waiting(T0 + 2000), counters(0, 0, 1), null);
        observeResyncEscalation(state, streaming(T0 + 3000), counters(1, 0, 1), null);
        observeResyncEscalation(
          state,
          at(T0 + 4000, line(REPLICA_A, 'online')),
          counters(1, 0, 1),
          null,
        );

        const b = observeResyncEscalation(
          state,
          at(T0 + 5000, line(REPLICA_A, 'online'), line(REPLICA_B, 'online')),
          counters(2, 0, 1),
          null,
        );

        expect(b).toMatchObject([{ addr: REPLICA_B, fullSyncs: 1 }]);
      });
    });

    it('leaves a failed partial sync to the replica that had it, next to a forced full sync', () => {
      const state = createResyncEscalationState();
      const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
      observeResyncEscalation(state, online, counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_B, 'wait_bgsave')),
        counters(1),
        null,
      );

      const a = observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_A, 'online'), line(REPLICA_B, 'send_bulk')),
        counters(2, 0, 1),
        null,
      );

      expect(a).toMatchObject([{ addr: REPLICA_A, fullSyncs: 1, partialSyncErrors: 1 }]);
    });

    it('takes one failed partial sync for each replica seen syncing', () => {
      const state = createResyncEscalationState();
      const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
      observeResyncEscalation(state, online, counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_A, 'wait_bgsave'), line(REPLICA_B, 'wait_bgsave')),
        counters(2, 0, 1),
        null,
      );

      expect(state.attributedPartialErrors).toBe(1);
    });

    it('reports a resync that outlasts the escalation window', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, back(T0), counters(), 40);
      observeResyncEscalation(state, gone(T0 + 1000), counters(), null);
      const syncing = at(T0 + 2000, line(REPLICA_A, 'send_bulk'));

      expect(observeResyncEscalation(state, syncing, counters(1), null)).toHaveLength(1);

      const late = at(T0 + 2 * RESYNC_ESCALATION_WINDOW_MS, line(REPLICA_A, 'send_bulk'));
      expect(observeResyncEscalation(state, late, counters(1), null)).toEqual([]);
    });

    it('precedes the cost of serving the resync', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, back(T0), counters(), 40);
      const syncing = at(T0 + 1000, line(REPLICA_A, 'wait_bgsave'));
      const [{ addr }] = observeResyncEscalation(state, syncing, counters(1), null);
      const rule = getSequenceRules().find(
        (r) => r.pattern === AnomalyPattern.RECOVERY_AMPLIFICATION,
      )!;
      const entries: IncidentTimelineEntry[] = [
        [MetricType.RESYNC_ESCALATION, syncing.timestamp],
        [MetricType.FORK_MEMORY_RISK, syncing.timestamp],
      ].map(([metricType, timestamp]) => ({
        anomalyId: `${metricType}`,
        connectionId: addr,
        timestamp: timestamp as number,
        metricType: metricType as MetricType,
        severity: AnomalySeverity.WARNING,
        message: '',
        recoveredAt: null,
        recoveryState: 'open',
      }));

      expect(matchSequence(entries, rule)).toHaveLength(2);
    });

    it('places an escalation found by the counters ahead of the cost it caused', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, back(T0), counters(), 40);
      observeResyncEscalation(state, gone(T0 + 1000), counters(), null);
      const [escalation] = observeResyncEscalation(state, back(T0 + 90_000), counters(1), 40);
      const rule = getSequenceRules().find(
        (r) => r.pattern === AnomalyPattern.RECOVERY_AMPLIFICATION,
      )!;
      const entries: IncidentTimelineEntry[] = [
        [MetricType.RESYNC_ESCALATION, escalation.occurredAt],
        [MetricType.FORK_MEMORY_RISK, T0 + 5000],
        [MetricType.REPL_BUFFER_PRESSURE, T0 + 30_000],
      ].map(([metricType, timestamp]) => ({
        anomalyId: `${metricType}`,
        connectionId: REPLICA_A,
        timestamp: timestamp as number,
        metricType: metricType as MetricType,
        severity: AnomalySeverity.WARNING,
        message: '',
        recoveredAt: null,
        recoveryState: 'open',
      }));

      expect(escalation.occurredAt).toBe(T0 + 1000);
      expect(matchSequence(entries, rule)).toHaveLength(2);
    });

    it('does not blame a partial resume on the full sync of another replica', () => {
      const state = createResyncEscalationState();
      const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
      observeResyncEscalation(state, online, counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);

      const b = observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_B, 'wait_bgsave')),
        counters(1, 0, 1),
        null,
      );
      const a = observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_A, 'online'), line(REPLICA_B, 'send_bulk')),
        counters(1, 1, 1),
        null,
      );

      expect(b.map((e) => e.addr)).toEqual([REPLICA_B]);
      expect(a).toEqual([]);
    });

    it('does not blame a reconnect on the initial sync of a new replica', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_B, 'wait_bgsave')),
        counters(1),
        null,
      );
      observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_B, 'send_bulk')),
        counters(1),
        null,
      );

      const a = observeResyncEscalation(
        state,
        at(T0 + 4000, line(REPLICA_A, 'online'), line(REPLICA_B, 'send_bulk')),
        counters(1, 1),
        null,
      );

      expect(a).toEqual([]);
    });

    it('counts a failed partial sync of a reconnect next to a new replica', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_B, 'wait_bgsave')),
        counters(1),
        null,
      );

      const a = observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_A, 'online'), line(REPLICA_B, 'send_bulk')),
        counters(1, 0, 1),
        null,
      );

      expect(a).toEqual([expect.objectContaining({ fullSyncs: 0, partialSyncErrors: 1 })]);
    });

    it('does not blame a reconnect on a new replica that finished syncing between polls', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(state, at(T0 + 2000, line(REPLICA_B, 'online')), counters(1), null);

      const a = observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_A, 'online'), line(REPLICA_B, 'online')),
        counters(1, 1),
        null,
      );

      expect(a).toEqual([]);
    });

    it('does not blame two reconnects on one full sync', () => {
      const state = createResyncEscalationState();
      const both = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
      observeResyncEscalation(state, both, counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);

      const back = observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_A, 'online'), line(REPLICA_B, 'online')),
        counters(1, 1),
        null,
      );

      expect(back).toHaveLength(1);
    });

    it('counts a resync seen across several polls once', () => {
      const state = createResyncEscalationState();
      observeResyncEscalation(state, at(T0, line(REPLICA_A, 'online')), counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_B, 'wait_bgsave')),
        counters(1),
        null,
      );
      observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_B, 'send_bulk')),
        counters(1),
        null,
      );

      const a = observeResyncEscalation(
        state,
        at(T0 + 4000, line(REPLICA_A, 'online'), line(REPLICA_B, 'send_bulk')),
        counters(2),
        null,
      );

      expect(a).toMatchObject([{ addr: REPLICA_A, fullSyncs: 1 }]);
    });

    it('still blames a replica whose own failure moved the counters past that', () => {
      const state = createResyncEscalationState();
      const online = at(T0, line(REPLICA_A, 'online'), line(REPLICA_B, 'online'));
      observeResyncEscalation(state, online, counters(), 40);
      observeResyncEscalation(state, at(T0 + 1000), counters(), null);
      observeResyncEscalation(
        state,
        at(T0 + 2000, line(REPLICA_B, 'wait_bgsave')),
        counters(1),
        null,
      );

      const a = observeResyncEscalation(
        state,
        at(T0 + 3000, line(REPLICA_A, 'online'), line(REPLICA_B, 'send_bulk')),
        counters(2),
        null,
      );

      expect(a).toMatchObject([{ addr: REPLICA_A, fullSyncs: 1 }]);
    });
  });

  describe('resyncSettled', () => {
    const line = (state: string) => ({ ...sample().replicas[0], state });

    it('waits for the replica to reach online', () => {
      expect(
        resyncSettled(sample({ replicas: [line('send_bulk')] }), '10.0.0.2:6379', T0 - 1),
      ).toBe(false);
      expect(resyncSettled(sample({ replicas: [line('online')] }), '10.0.0.2:6379', T0 - 1)).toBe(
        true,
      );
    });

    it('settles a replica that never came back once the window has passed', () => {
      expect(resyncSettled(sample({ replicas: [] }), '10.0.0.2:6379', T0 - 1)).toBe(false);
      expect(
        resyncSettled(
          sample({ replicas: [] }),
          '10.0.0.2:6379',
          T0 - RESYNC_ESCALATION_WINDOW_MS - 1,
        ),
      ).toBe(true);
    });

    it('settles a row without a replica address once the window passes', () => {
      const after = T0 - RESYNC_ESCALATION_WINDOW_MS - 1;
      expect(resyncSettled(sample({ replicas: [line('send_bulk')] }), null, T0 - 1)).toBe(false);
      expect(resyncSettled(sample({ replicas: [line('send_bulk')] }), null, after)).toBe(true);
    });

    it('settles when the node is no longer a primary', () => {
      expect(
        resyncSettled(sample({ role: 'replica', replicas: [] }), '10.0.0.2:6379', T0 - 1),
      ).toBe(true);
    });
  });

  it('forgets a disconnect that outlasts the escalation window', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(), 40);
    observeResyncEscalation(state, gone(T0 + 1000), counters(), null);

    const late = T0 + 1000 + RESYNC_ESCALATION_WINDOW_MS + 1;
    observeResyncEscalation(state, gone(late), counters(1), null);

    expect(observeResyncEscalation(state, back(late + 1000), counters(1), 40)).toEqual([]);
  });

  it('ignores a counter reset from a restart', () => {
    const state = createResyncEscalationState();
    observeResyncEscalation(state, back(T0), counters(9), 40);
    observeResyncEscalation(state, gone(T0 + 1000), counters(0), null);

    expect(observeResyncEscalation(state, back(T0 + 2000), counters(0), 40)).toEqual([]);
  });
});

describe('a dual-channel resync read on a Valkey 9.2.2 primary', () => {
  // INFO stats and INFO replication of the primary while its replica dropped and came back
  // through a dual-channel full sync, at the milliseconds since the first read. The address is
  // an example one.
  const read = (ms: number, syncs: number[], offset: number, ...replicas: string[]) => ({
    ms,
    text: [
      '# Stats',
      `sync_full:${syncs[0]}`,
      `sync_partial_ok:${syncs[1]}`,
      `sync_partial_err:${syncs[2]}`,
      '',
      '# Replication',
      'role:master',
      `connected_slaves:${replicas.length}`,
      ...replicas,
      'master_replid:23cbcb4423d41fa8fa1a9ae271c783657713b167',
      `master_repl_offset:${offset}`,
      'repl_backlog_active:1',
      'repl_backlog_size:20480',
      '',
    ].join('\r\n'),
  });
  const READS = [
    read(
      0,
      [1, 2, 0],
      92743,
      'slave0:ip=10.0.0.2,port=6379,state=online,offset=28,lag=4,type=replica',
    ),
    read(542, [1, 2, 0], 92757),
    read(
      6644,
      [2, 2, 1],
      92757,
      'slave0:ip=10.0.0.2,port=6379,state=wait_bgsave,offset=0,lag=0,type=rdb-channel',
    ),
    read(
      7760,
      [2, 3, 1],
      92757,
      'slave0:ip=10.0.0.2,port=6379,state=wait_bgsave,offset=0,lag=0,type=rdb-channel',
      'slave1:ip=10.0.0.2,port=6379,state=bg_transfer,offset=0,lag=0,type=main-channel',
    ),
    read(
      17142,
      [2, 3, 1],
      92771,
      'slave0:ip=10.0.0.2,port=6379,state=bg_transfer,offset=0,lag=0,type=main-channel',
    ),
    read(
      29195,
      [2, 4, 1],
      92785,
      'slave0:ip=10.0.0.2,port=6379,state=online,offset=0,lag=0,type=replica',
    ),
    read(
      30287,
      [2, 4, 1],
      92785,
      'slave0:ip=10.0.0.2,port=6379,state=online,offset=92785,lag=0,type=replica',
    ),
  ];

  it('escalates once and counts the sync once', () => {
    const tracker = new ReplicationStreamTracker();
    const state = createResyncEscalationState();

    const escalations = READS.map(({ ms, text }) => {
      const { stats, replication } = InfoParser.parse(text) as Record<
        string,
        Record<string, string>
      >;
      const sample = tracker.observe('primary', { ...stats, ...replication }, T0 + ms)!;
      const syncs = counters(
        Number(stats.sync_full),
        Number(stats.sync_partial_ok),
        Number(stats.sync_partial_err),
      );
      return observeResyncEscalation(state, sample, syncs, null);
    });

    expect(escalations.map((each) => each.length)).toEqual([0, 0, 1, 0, 0, 0, 0]);
    expect(escalations[2]).toMatchObject([
      { addr: '10.0.0.2:6379', syncState: 'wait_bgsave', disconnectedForMs: 6102, fullSyncs: 1 },
    ]);
    // One for the replica first read as online and one for the resync: sync_full moved by one.
    expect(state.attributedFullSyncs).toBe(2);
  });
});

describe('recovery amplification rule', () => {
  it('registers a resync followed by a recovery cost', () => {
    const rule = getSequenceRules().find(
      (r) => r.pattern === AnomalyPattern.RECOVERY_AMPLIFICATION,
    );

    expect(rule?.steps[0]).toEqual([MetricType.RESYNC_ESCALATION]);
    expect(rule?.steps[1]).toContain(MetricType.FORK_MEMORY_RISK);
    expect(rule?.maxSpanMs).toBe(10 * 60_000);
  });

  const entry = (metricType: MetricType, timestamp: number): IncidentTimelineEntry => ({
    anomalyId: `${metricType}-${timestamp}`,
    connectionId: 'c',
    timestamp,
    metricType,
    severity: AnomalySeverity.WARNING,
    message: '',
    recoveredAt: null,
    recoveryState: 'open',
  });
  const rule = () =>
    getSequenceRules().find((r) => r.pattern === AnomalyPattern.RECOVERY_AMPLIFICATION)!;

  it('matches a resync followed by fork memory risk', () => {
    const entries = [
      entry(MetricType.RESYNC_ESCALATION, T0),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 60_000),
    ];

    expect(matchSequence(entries, rule())).toHaveLength(2);
  });

  it('adds reconnect churn on the same connection to the match', () => {
    const churn = entry(MetricType.CONNECTION_CHURN, T0 - 30_000);
    const entries = [
      churn,
      entry(MetricType.RESYNC_ESCALATION, T0),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 60_000),
    ];

    expect(matchSequence(entries, rule())).toContain(churn);
  });

  it('does not match on reconnect churn without a cost', () => {
    const entries = [
      entry(MetricType.RESYNC_ESCALATION, T0),
      entry(MetricType.CONNECTION_CHURN, T0 + 60_000),
    ];

    expect(matchSequence(entries, rule())).toBeNull();
  });

  it('leaves out reconnect churn from another connection or outside the span', () => {
    const entries = [
      { ...entry(MetricType.CONNECTION_CHURN, T0), connectionId: 'other-shard' },
      entry(MetricType.CONNECTION_CHURN, T0 - 11 * 60_000),
      entry(MetricType.RESYNC_ESCALATION, T0),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 60_000),
    ];

    expect(matchSequence(entries, rule())).toHaveLength(2);
  });

  it('records every repeat of the pattern in one incident', () => {
    const entries = [
      entry(MetricType.RESYNC_ESCALATION, T0),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 60_000),
      entry(MetricType.RESYNC_ESCALATION, T0 + 120_000),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 180_000),
    ];

    expect(matchSequences(entries, rule()).map((m) => m.map((e) => e.timestamp))).toEqual([
      [T0, T0 + 60_000],
      [T0 + 120_000, T0 + 180_000],
    ]);
  });

  it('attaches reconnect churn to every repeat it falls within', () => {
    const entries = [
      entry(MetricType.RESYNC_ESCALATION, T0),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 60_000),
      entry(MetricType.CONNECTION_CHURN, T0 + 90_000),
      entry(MetricType.RESYNC_ESCALATION, T0 + 120_000),
      entry(MetricType.FORK_MEMORY_RISK, T0 + 180_000),
    ];

    expect(matchSequences(entries, rule()).map((m) => m.map((e) => e.timestamp))).toEqual([
      [T0, T0 + 60_000, T0 + 90_000],
      [T0 + 120_000, T0 + 180_000, T0 + 90_000],
    ]);
  });

  it('ignores a cost on another connection', () => {
    const entries = [
      entry(MetricType.RESYNC_ESCALATION, T0),
      { ...entry(MetricType.FORK_MEMORY_RISK, T0 + 60_000), connectionId: 'other-shard' },
    ];

    expect(matchSequence(entries, rule())).toBeNull();
  });

  it('ignores a cost that came before the resync or outside the span', () => {
    expect(
      matchSequence(
        [entry(MetricType.FORK_MEMORY_RISK, T0), entry(MetricType.RESYNC_ESCALATION, T0 + 1)],
        rule(),
      ),
    ).toBeNull();
    expect(
      matchSequence(
        [
          entry(MetricType.RESYNC_ESCALATION, T0),
          entry(MetricType.FORK_MEMORY_RISK, T0 + 10 * 60_000 + 1),
        ],
        rule(),
      ),
    ).toBeNull();
  });
});
