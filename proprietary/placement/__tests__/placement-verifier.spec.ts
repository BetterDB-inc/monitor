import { defaultPlacementSettings } from '@betterdb/shared';
import { PLACEMENT_GUARD_PING_TIMEOUT_MS } from '../placement-guard';
import { nodeCpuRate, verifyMove, type VerifyMoveInput } from '../placement-verifier';

const settings = defaultPlacementSettings();
const NODES = ['src', 't1', 't2', 'n4', 'n5', 'n6'];
const OVERHEAD = 200_000;

const nodeBefore: Record<string, number> = {
  src: 300_000 + OVERHEAD,
  t1: 100_000 + OVERHEAD,
  t2: 100_000 + OVERHEAD,
  n4: 100_000 + OVERHEAD,
  n5: 100_000 + OVERHEAD,
  n6: 100_000 + OVERHEAD,
};

const pingBefore = Object.fromEntries(NODES.map((node) => [node, 1]));

const moves = [
  { stepIndex: 0, sourceNodeId: 'src', targetNodeId: 't1', slotCpu: 75_000, slotCpuNow: 74_000 },
  { stepIndex: 1, sourceNodeId: 'src', targetNodeId: 't2', slotCpu: 75_000, slotCpuNow: 76_000 },
];

const windowOf = (
  nodeCpu: Record<string, number>,
  ping: Record<string, number | null> = pingBefore,
  count = 10,
) =>
  Array.from({ length: count }, (_, index) => ({
    at: 1_000_000 + index * 5_000,
    nodeCpu,
    pingP50Ms: ping,
  }));

const projected = { ...nodeBefore, src: 350_000, t1: 375_000, t2: 375_000 };

const input = (overrides: Partial<VerifyMoveInput> = {}): VerifyMoveInput => ({
  nodeBefore,
  pingBefore,
  moved: moves,
  samples: windowOf(projected),
  settings,
  window: { from: 1_000_000, to: 1_050_000 },
  ...overrides,
});

describe('nodeCpuRate', () => {
  it('turns two INFO cpu reads into microseconds of CPU per second', () => {
    expect(nodeCpuRate({ at: 0, cpuSec: 10 }, { at: 10_000, cpuSec: 13 })).toBe(300_000);
  });

  it('has no rate over no time, or when the counter went back after a restart', () => {
    expect(nodeCpuRate({ at: 5_000, cpuSec: 10 }, { at: 5_000, cpuSec: 11 })).toBeNull();
    expect(nodeCpuRate({ at: 0, cpuSec: 10 }, { at: 10_000, cpuSec: 2 })).toBeNull();
  });
});

describe('verifyMove', () => {
  it('passes a skewed shard whose node CPU dropped as projected, with a fixed overhead on every node', () => {
    const verdict = verifyMove(input());

    expect(verdict.verdict).toBe('pass');
    expect(verdict.nodeRatioBefore).toBeCloseTo(500 / 300);
    expect(verdict.projectedNodeRatio).toBeCloseTo(350 / 325);
    expect(verdict.measuredNodeRatio).toBeCloseTo(350 / 325);
    expect(verdict.projectedDrop).toBeCloseTo(500 / 300 - 350 / 325);
    expect(verdict.actualDrop).toBeCloseTo(verdict.projectedDrop);
    expect(verdict.worse).toEqual([]);
    expect(verdict.reason).toBeUndefined();
  });

  it('records how much slot CPU each finished step carried', () => {
    expect(verifyMove(input()).carried).toEqual([
      { stepIndex: 0, slotCpuBefore: 75_000, slotCpuNow: 74_000 },
      { stepIndex: 1, slotCpuBefore: 75_000, slotCpuNow: 76_000 },
    ]);
  });

  it('calls a move ineffective when the node CPU stays on the source', () => {
    const verdict = verifyMove(input({ samples: windowOf({ ...projected, src: 500_000 }) }));

    expect(verdict.verdict).toBe('ineffective');
    expect(verdict.worse).toEqual([]);
    expect(verdict.actualDrop).toBeLessThan(settings.verifyTolerance * verdict.projectedDrop);
  });

  it('calls a move worse when a target goes over the node CPU limit it was under before', () => {
    const verdict = verifyMove(input({ samples: windowOf({ ...projected, t1: 850_000 }) }));

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toContainEqual({
      nodeId: 't1',
      rule: 'node_cpu_limit',
      value: 850_000,
      limit: settings.nodeCpuLimitUsecPerSecond,
    });
  });

  it('calls a move worse when a target goes over the trigger ratio it was under before', () => {
    const verdict = verifyMove(
      input({
        settings: { ...settings, nodeCpuLimitUsecPerSecond: 2_000_000 },
        samples: windowOf({ ...projected, t1: 700_000 }),
      }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      { nodeId: 't1', rule: 'trigger_ratio', value: 700 / 325, limit: settings.triggerRatio },
    ]);
  });

  it('does not call a target worse for a limit it was already over before the move', () => {
    const verdict = verifyMove(
      input({
        nodeBefore: { ...nodeBefore, t1: 850_000 },
        samples: windowOf({ ...projected, t1: 875_000 }),
      }),
    );

    expect(verdict.worse).toEqual([]);
    expect(verdict.verdict).not.toBe('worse');
  });

  it('only judges targets on node CPU, not the source or the other primaries', () => {
    const verdict = verifyMove(
      input({
        nodeBefore: { ...nodeBefore, n4: 300_000 },
        samples: windowOf({ ...projected, n4: 850_000 }),
      }),
    );

    expect(verdict.worse).toEqual([]);
  });

  it('calls a move worse when a target answers PING slower than abortLatencyMs', () => {
    const verdict = verifyMove(input({ samples: windowOf(projected, { ...pingBefore, t2: 80 }) }));

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([{ nodeId: 't2', rule: 'ping', value: 80, limit: 50 }]);
  });

  it('judges the PING of the source too, and counts a PING that failed as slow', () => {
    const verdict = verifyMove(
      input({ samples: windowOf(projected, { ...pingBefore, src: null }) }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      {
        nodeId: 'src',
        rule: 'ping',
        value: PLACEMENT_GUARD_PING_TIMEOUT_MS,
        limit: 50,
        failed: true,
      },
    ]);
    expect(JSON.parse(JSON.stringify(verdict.worse))[0].value).toBe(
      PLACEMENT_GUARD_PING_TIMEOUT_MS,
    );
  });

  it('does not mark a PING failed when most of the window answered', () => {
    const samples = [
      ...windowOf(projected, { ...pingBefore, t1: 80 }, 6),
      ...windowOf(projected, { ...pingBefore, t1: null }, 4),
    ];

    const verdict = verifyMove(input({ samples }));

    expect(verdict.worse).toEqual([{ nodeId: 't1', rule: 'ping', value: 80, limit: 50 }]);
  });

  it('keeps the 50 ms floor when abortLatencyMs is lower', () => {
    const verdict = verifyMove(
      input({
        settings: { ...settings, abortLatencyMs: 20 },
        pingBefore: { ...pingBefore, t1: 5 },
        samples: windowOf(projected, { ...pingBefore, t1: 30 }),
      }),
    );

    expect(verdict.worse).toEqual([]);
  });

  it('reports the 50 ms floor as the limit of a slow PING when abortLatencyMs is lower', () => {
    const verdict = verifyMove(
      input({
        settings: { ...settings, abortLatencyMs: 20 },
        samples: windowOf(projected, { ...pingBefore, t1: 60 }),
      }),
    );

    expect(verdict.worse).toEqual([{ nodeId: 't1', rule: 'ping', value: 60, limit: 50 }]);
  });

  it('does not judge the PING of a node outside the move', () => {
    const verdict = verifyMove(input({ samples: windowOf(projected, { ...pingBefore, n5: 80 }) }));

    expect(verdict.worse).toEqual([]);
  });

  it('does not call a node worse for a slow PING it already had before', () => {
    const verdict = verifyMove(
      input({
        pingBefore: { ...pingBefore, t2: 70 },
        samples: windowOf(projected, { ...pingBefore, t2: 80 }),
      }),
    );

    expect(verdict.worse).toEqual([]);
  });

  it('takes the median of the window, so one slow sample does not decide it', () => {
    const samples = windowOf(projected);
    samples[3] = {
      ...samples[3],
      nodeCpu: { ...projected, t1: 950_000 },
      pingP50Ms: { ...pingBefore, t1: 400 },
    };

    expect(verifyMove(input({ samples })).verdict).toBe('pass');
  });

  it('is inconclusive when the median node CPU of the cluster moved by more than 30%', () => {
    const scaled = Object.fromEntries(
      Object.entries(projected).map(([node, cpu]) => [node, cpu * 1.4]),
    );

    const verdict = verifyMove(input({ samples: windowOf(scaled) }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('cluster_moved');
    expect(verdict.actualDrop).toBeNull();
    expect(verdict.measuredNodeRatio).toBeNull();
  });

  it('judges a move that shifts the median by itself instead of calling it inconclusive', () => {
    const before = {
      src: 1_200_000,
      t1: 100_000,
      t2: 100_000,
      n4: 600_000,
      n5: 600_000,
      n6: 100_000,
    };
    const after = { ...before, src: 400_000, t1: 500_000, t2: 500_000 };
    const shifted = [
      {
        stepIndex: 0,
        sourceNodeId: 'src',
        targetNodeId: 't1',
        slotCpu: 400_000,
        slotCpuNow: 400_000,
      },
      {
        stepIndex: 1,
        sourceNodeId: 'src',
        targetNodeId: 't2',
        slotCpu: 400_000,
        slotCpuNow: 400_000,
      },
    ];

    const verdict = verifyMove(
      input({ nodeBefore: before, moved: shifted, samples: windowOf(after) }),
    );

    expect(verdict.verdict).toBe('pass');
    expect(verdict.reason).toBeUndefined();
  });

  describe('when targets run over their projection', () => {
    const before = { src: 1_000_000, t1: 100_000, t2: 100_000, n4: 100_000, n5: 100_000 };
    const spread = [
      {
        stepIndex: 0,
        sourceNodeId: 'src',
        targetNodeId: 't1',
        slotCpu: 250_000,
        slotCpuNow: 250_000,
      },
      {
        stepIndex: 1,
        sourceNodeId: 'src',
        targetNodeId: 't2',
        slotCpu: 250_000,
        slotCpuNow: 250_000,
      },
    ];
    const after = { src: 500_000, t1: 700_000, t2: 525_000, n4: 100_000, n5: 100_000 };
    const live = (overrides: Partial<VerifyMoveInput> = {}) =>
      input({ nodeBefore: before, moved: spread, samples: windowOf(after), ...overrides });

    it('judges the move when the targets alone push the median over 30% of the projection', () => {
      const verdict = verifyMove(live());

      expect(verdict.verdict).toBe('pass');
      expect(verdict.reason).toBeUndefined();
      expect(verdict.measuredNodeRatio).toBeCloseTo(1);
    });

    it('is inconclusive when the primaries outside the move moved by more than 30%', () => {
      const verdict = verifyMove(
        live({ samples: windowOf({ ...after, n4: 300_000, n5: 300_000 }) }),
      );

      expect(verdict.verdict).toBe('inconclusive');
      expect(verdict.reason).toBe('cluster_moved');
    });

    it('calls a move worse that put a target over the node CPU limit while the cluster moved', () => {
      const verdict = verifyMove(
        live({ samples: windowOf({ ...after, t1: 900_000, n4: 300_000, n5: 300_000 }) }),
      );

      expect(verdict.verdict).toBe('worse');
      expect(verdict.reason).toBeUndefined();
      expect(verdict.worse).toContainEqual({
        nodeId: 't1',
        rule: 'node_cpu_limit',
        value: 900_000,
        limit: settings.nodeCpuLimitUsecPerSecond,
      });
    });

    it('calls a move worse that slowed a PING while the cluster moved', () => {
      const ping = { ...pingBefore, t2: 80 };
      const verdict = verifyMove(
        live({ samples: windowOf({ ...after, n4: 300_000, n5: 300_000 }, ping) }),
      );

      expect(verdict.verdict).toBe('worse');
      expect(verdict.worse).toEqual([
        { nodeId: 't2', rule: 'ping', value: 80, limit: settings.abortLatencyMs },
      ]);
    });

    it('judges a move whose idle outside primaries drift by a share of their tiny load', () => {
      const idle = { src: 750_000, t1: 3_000, t2: 3_000, n4: 3_000, n5: 3_000 };
      const verdict = verifyMove(
        live({
          nodeBefore: idle,
          samples: windowOf({ src: 250_000, t1: 253_000, t2: 253_000, n4: 4_000, n5: 4_000 }),
        }),
      );

      expect(verdict.verdict).toBe('pass');
      expect(verdict.reason).toBeUndefined();
    });

    it('is inconclusive when idle outside primaries move by more than 30% of the moved slot CPU', () => {
      const idle = { src: 750_000, t1: 3_000, t2: 3_000, n4: 3_000, n5: 3_000 };
      const verdict = verifyMove(
        live({
          nodeBefore: idle,
          samples: windowOf({
            src: 250_000,
            t1: 253_000,
            t2: 253_000,
            n4: 160_000,
            n5: 160_000,
          }),
        }),
      );

      expect(verdict.verdict).toBe('inconclusive');
      expect(verdict.reason).toBe('cluster_moved');
    });

    it('bounds the drift by the slot CPU of every move, not the largest alone', () => {
      const idle = { src: 750_000, t1: 3_000, t2: 3_000, n4: 3_000, n5: 3_000 };
      const verdict = verifyMove(
        live({
          nodeBefore: idle,
          samples: windowOf({
            src: 250_000,
            t1: 253_000,
            t2: 253_000,
            n4: 113_000,
            n5: 113_000,
          }),
        }),
      );

      expect(verdict.verdict).toBe('pass');
      expect(verdict.reason).toBeUndefined();
    });

    it('bounds the drift of busy outside primaries by their projection when the move is small', () => {
      const busy = { src: 1_500_000, t1: 100_000, t2: 100_000, n4: 1_000_000, n5: 1_000_000 };
      const small = spread.map((move) => ({ ...move, slotCpu: 25_000, slotCpuNow: 25_000 }));
      const verdict = verifyMove(
        live({
          nodeBefore: busy,
          moved: small,
          samples: windowOf({
            src: 1_450_000,
            t1: 125_000,
            t2: 125_000,
            n4: 1_100_000,
            n5: 1_100_000,
          }),
        }),
      );

      expect(verdict.verdict).toBe('pass');
      expect(verdict.reason).toBeUndefined();
    });

    it('measures the drift on every primary when no primary is outside the move', () => {
      const three = { src: before.src, t1: before.t1, t2: before.t2 };
      const verdict = verifyMove(
        live({
          nodeBefore: three,
          samples: windowOf({ src: 500_000, t1: 700_000, t2: 525_000 }),
        }),
      );

      expect(verdict.verdict).toBe('inconclusive');
      expect(verdict.reason).toBe('cluster_moved');
    });
  });

  it('calls a move worse on PING when the source stopped answering and has no CPU reading in the window', () => {
    const { src: _src, ...others } = projected;

    const verdict = verifyMove(input({ samples: windowOf(others, { ...pingBefore, src: null }) }));

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      {
        nodeId: 'src',
        rule: 'ping',
        value: PLACEMENT_GUARD_PING_TIMEOUT_MS,
        limit: 50,
        failed: true,
      },
    ]);
  });

  it('calls a move worse on PING when no node CPU was read before the move', () => {
    const verdict = verifyMove(
      input({ nodeBefore: {}, samples: windowOf(projected, { ...pingBefore, t1: 80 }) }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([{ nodeId: 't1', rule: 'ping', value: 80, limit: 50 }]);
  });

  it('cannot judge a move measured over less than half of its window, even on PING', () => {
    const verdict = verifyMove(
      input({
        samples: windowOf(projected, { ...pingBefore, t1: 80 }),
        window: { from: 1_000_000 - 10 * 60_000, to: 1_050_000 },
      }),
    );

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
    expect(verdict.worse).toEqual([]);
    expect(verdict.windowMinutes).toBe(1);
  });

  it('judges a move measured over half of its window, and reports the minutes it measured', () => {
    const verdict = verifyMove(
      input({
        samples: windowOf(projected, pingBefore, 61),
        window: { from: 1_000_000 - 5 * 60_000, to: 1_000_000 + 5 * 60_000 },
      }),
    );

    expect(verdict.verdict).toBe('pass');
    expect(verdict.windowMinutes).toBe(5);
  });

  it('does not judge node CPU on two reads because the PINGs covered the window', () => {
    const pings = windowOf({}, pingBefore);
    const cpu = windowOf({ ...projected, t1: 1_200_000 }, {}, 2).map((sample, index) => ({
      ...sample,
      at: 1_040_000 + index * 5_000,
    }));

    const verdict = verifyMove(input({ samples: [...pings, ...cpu] }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
    expect(verdict.worse).toEqual([]);
  });

  it('does not judge PING on two rounds because the node CPU reads covered the window', () => {
    const cpu = windowOf(projected, {});
    const pings = windowOf({}, { ...pingBefore, t1: 80 }, 2).map((sample, index) => ({
      ...sample,
      at: 1_040_000 + index * 5_000,
    }));

    const verdict = verifyMove(input({ samples: [...cpu, ...pings] }));

    expect(verdict.verdict).toBe('pass');
    expect(verdict.worse).toEqual([]);
  });

  it('does not judge node CPU on one read at each end of the window', () => {
    const cpu = [1_000_000, 1_050_000].map((at) => ({
      at,
      nodeCpu: { ...projected, t1: 1_200_000 },
      pingP50Ms: {},
    }));

    const verdict = verifyMove(input({ samples: [...windowOf({}, pingBefore), ...cpu] }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.worse).toEqual([]);
  });

  it('does not judge a target on one node CPU read while the other nodes covered the window', () => {
    const { t1: _t1, ...others } = projected;
    const samples = [
      ...windowOf(others),
      { at: 1_020_000, nodeCpu: { t1: 850_000 }, pingP50Ms: {} },
    ];

    const verdict = verifyMove(input({ samples }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.worse).toEqual([]);
  });

  it('does not judge a node on one slow PING while the other nodes covered the window', () => {
    const { t1: _t1, ...others } = pingBefore;
    const samples = [
      ...windowOf(projected, others),
      { at: 1_020_000, nodeCpu: {}, pingP50Ms: { t1: 80 } },
    ];

    const verdict = verifyMove(input({ samples }));

    expect(verdict.verdict).toBe('pass');
    expect(verdict.worse).toEqual([]);
  });

  it('does not compare node CPU when a primary outside the move has no reading in the window', () => {
    const verdict = verifyMove(
      input({ samples: windowOf({ src: 500_000, t1: 375_000, t2: 375_000 }) }),
    );

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
    expect(verdict.worse).toEqual([]);
  });

  it('calls a move worse on PING when a node stopped answering and the latency limit is above the PING timeout', () => {
    const verdict = verifyMove(
      input({
        settings: { ...settings, abortLatencyMs: 2_000 },
        samples: windowOf(projected, { ...pingBefore, t1: null }),
      }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      {
        nodeId: 't1',
        rule: 'ping',
        value: PLACEMENT_GUARD_PING_TIMEOUT_MS,
        limit: 2_000,
        failed: true,
      },
    ]);
  });

  it('calls a move worse on PING when a node over the latency limit before the move stopped answering', () => {
    const verdict = verifyMove(
      input({
        settings: { ...settings, abortLatencyMs: 50 },
        pingBefore: { ...pingBefore, t1: 70 },
        samples: windowOf(projected, { ...pingBefore, t1: null }),
      }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      {
        nodeId: 't1',
        rule: 'ping',
        value: PLACEMENT_GUARD_PING_TIMEOUT_MS,
        limit: 50,
        failed: true,
      },
    ]);
  });

  it('does not judge a PING median on two answers while the node was unlisted in the other rounds', () => {
    const { t1: _t1, ...others } = pingBefore;
    const samples = [0, 2, 4, 6].map((minute) => ({
      at: minute * 60_000,
      nodeCpu: projected,
      pingP50Ms: minute === 2 || minute === 4 ? others : { ...pingBefore, t1: 80 },
      ...(minute === 2 || minute === 4 ? { unlisted: ['t1'] } : {}),
    }));

    const verdict = verifyMove(
      input({
        settings: { ...settings, abortLatencyMs: 50 },
        samples,
        window: { from: 0, to: 10 * 60_000 },
      }),
    );

    expect(verdict.worse).toEqual([]);
    expect(verdict.verdict).toBe('pass');
  });

  it('calls a target over the node CPU limit worse while a primary outside the move has no reading', () => {
    const verdict = verifyMove(
      input({ samples: windowOf({ src: 350_000, t1: 850_000, t2: 375_000 }) }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      {
        nodeId: 't1',
        rule: 'node_cpu_limit',
        value: 850_000,
        limit: settings.nodeCpuLimitUsecPerSecond,
      },
    ]);
    expect(verdict.actualDrop).toBeNull();
    expect(verdict.measuredNodeRatio).toBeNull();
  });

  it('is inconclusive with no samples', () => {
    const verdict = verifyMove(input({ samples: [] }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
    expect(verdict.worse).toEqual([]);
    expect(verdict.windowMinutes).toBe(0);
    expect(verdict.actualDrop).toBeNull();
    expect(verdict.measuredNodeRatio).toBeNull();
  });

  it('judges a partial action on the projection of its finished steps only', () => {
    const finished = [
      {
        stepIndex: 0,
        sourceNodeId: 'src',
        targetNodeId: 't1',
        slotCpu: 37_500,
        slotCpuNow: 37_500,
      },
      {
        stepIndex: 1,
        sourceNodeId: 'src',
        targetNodeId: 't2',
        slotCpu: 37_500,
        slotCpuNow: 37_500,
      },
    ];
    const measured = { ...nodeBefore, src: 425_000, t1: 337_500, t2: 337_500 };

    const verdict = verifyMove(input({ moved: finished, samples: windowOf(measured) }));

    expect(verdict.verdict).toBe('pass');
    expect(verdict.projectedNodeRatio).toBeCloseTo(425 / 318.75);
    expect(verdict.measuredNodeRatio).toBeCloseTo(425 / 318.75);
  });

  it('cannot judge a move whose source node has no CPU reading before it', () => {
    const { src: _src, ...others } = nodeBefore;

    const verdict = verifyMove(input({ nodeBefore: others }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
  });

  it('cannot judge a move whose source node has no CPU reading in the window', () => {
    const { src: _src, ...others } = projected;

    const verdict = verifyMove(input({ samples: windowOf(others) }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
  });

  it('calls a target over the node CPU limit worse when it had no CPU reading before the move', () => {
    const { t1: _t1, ...others } = nodeBefore;

    const verdict = verifyMove(
      input({ nodeBefore: others, samples: windowOf({ ...projected, t1: 850_000 }) }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([
      {
        nodeId: 't1',
        rule: 'node_cpu_limit',
        value: 850_000,
        limit: settings.nodeCpuLimitUsecPerSecond,
      },
    ]);
  });

  it('cannot judge a move whose target had no CPU reading before it and stays under the limit', () => {
    const { t1: _t1, ...others } = nodeBefore;

    const verdict = verifyMove(input({ nodeBefore: others, samples: windowOf(projected) }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
    expect(verdict.worse).toEqual([]);
    expect(verdict.actualDrop).toBeNull();
    expect(verdict.measuredNodeRatio).toBeNull();
  });

  it('cannot judge a move whose target has no CPU reading in the window', () => {
    const { t2: _t2, ...others } = projected;

    const verdict = verifyMove(input({ samples: windowOf(others) }));

    expect(verdict.verdict).toBe('inconclusive');
    expect(verdict.reason).toBe('no_samples');
  });

  it('still calls a move worse on PING when a target had no CPU reading before it', () => {
    const { t1: _t1, ...others } = nodeBefore;

    const verdict = verifyMove(
      input({ nodeBefore: others, samples: windowOf(projected, { ...pingBefore, t2: 80 }) }),
    );

    expect(verdict.verdict).toBe('worse');
    expect(verdict.worse).toEqual([{ nodeId: 't2', rule: 'ping', value: 80, limit: 50 }]);
  });

  describe('a node of the move that is no longer listed', () => {
    const { t1: _t1, ...listed } = pingBefore;
    const unlistedFor = (rounds: number) =>
      windowOf({ ...projected, t1: 850_000 }).map((sample, index) =>
        index < rounds
          ? { ...sample, pingP50Ms: listed, unlisted: ['t1'] }
          : { ...sample, pingP50Ms: pingBefore },
      );

    it('cannot judge the move when the node was unlisted in most of the window', () => {
      const verdict = verifyMove(input({ samples: unlistedFor(6) }));

      expect(verdict.verdict).toBe('inconclusive');
      expect(verdict.reason).toBe('node_unlisted');
      expect(verdict.worse).toEqual([]);
    });

    it('still judges the move when the node was unlisted in exactly half the window', () => {
      const verdict = verifyMove(input({ samples: unlistedFor(5) }));

      expect(verdict.verdict).toBe('worse');
      expect(verdict.reason).toBeUndefined();
    });

    it('does not count an unlisted round as a slow PING', () => {
      const verdict = verifyMove(input({ samples: unlistedFor(4) }));

      expect(verdict.worse).toEqual([
        { nodeId: 't1', rule: 'node_cpu_limit', value: 850_000, limit: expect.any(Number) },
        expect.objectContaining({ nodeId: 't1', rule: 'trigger_ratio' }),
      ]);
    });
  });
});
