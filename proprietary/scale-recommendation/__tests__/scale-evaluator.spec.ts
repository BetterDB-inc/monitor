import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  parseScaleRecommendationSettings,
  storedScaleRecommendationSettings,
  type ClusterNodeLoadSample,
  type ScaleEvaluation,
  type ScaleRecommendation,
} from '@betterdb/shared';
import {
  NO_SLOT_MOVES,
  NO_SLOT_STATS,
  evaluateScale,
  memoryForecastOf,
  notSupportedEvaluation,
  scaleSeriesOf,
  shardsFor,
} from '../scale-evaluator';
import {
  SCALE_JUDGE_DEADLINE_MS,
  advanceScaleRecommendation,
  clearScaleRecommendation,
  followActedOn,
  holdScaleRecommendation,
  judgeActedOn,
  snoozeScaleRecommendation,
} from '../scale-lifetime';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = 1_000 * HOUR;

function sample(over: Partial<ClusterNodeLoadSample> = {}): ClusterNodeLoadSample {
  return {
    clusterId: 'c',
    nodeId: 'n0',
    shardId: 'n0',
    address: '10.0.0.1:6379',
    timestamp: NOW,
    primaryCount: 3,
    cpuBusy: 0.3,
    cpuSource: 'main_thread',
    usedMemory: 300,
    maxmemory: 1000,
    maxmemoryPolicy: 'noeviction',
    evictedPerSec: 0,
    opsPerSec: 10,
    connectedClients: 5,
    ioThreadsActive: false,
    eventLoopBusy: 0.1,
    slotCpuUsecPerSec: null,
    slotCount: 5461,
    ...over,
  };
}

// Minutes back from NOW, three primaries each.
function window(
  minutes: number,
  row: (node: number, minute: number) => Partial<ClusterNodeLoadSample>,
) {
  const rows: ClusterNodeLoadSample[] = [];
  for (let minute = minutes - 1; minute >= 0; minute--) {
    for (let node = 0; node < 3; node++) {
      rows.push(
        sample({
          nodeId: `n${node}`,
          shardId: `n${node}`,
          address: `10.0.0.${node + 1}:6379`,
          timestamp: NOW - minute * MINUTE,
          ...row(node, minute),
        }),
      );
    }
  }
  return rows;
}

const evaluate = (
  samples: ClusterNodeLoadSample[],
  settings = DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
) =>
  evaluateScale({
    clusterId: 'c',
    now: NOW,
    settings,
    samples,
    totals: [],
    slotStats: NO_SLOT_STATS,
    slotMoves: NO_SLOT_MOVES,
  });

describe('evaluateScale', () => {
  it('collects until 80% of the window is covered, and says how long is left', () => {
    const result = evaluate(window(60, () => ({ cpuBusy: 0.9 })));
    expect(result.state).toBe('collecting');
    expect(result.readyInMs).toBe(36 * MINUTE);
    expect(result.currentShards).toBe(3);
  });

  it('does not count a minute with a primary missing', () => {
    const rows = window(120, () => ({ cpuBusy: 0.9 })).filter(
      (row) => !(row.nodeId === 'n2' && row.timestamp > NOW - 30 * MINUTE),
    );
    expect(evaluate(rows).coverage).toBe(0.75);
  });

  it('does not run the CPU rule when fewer than half of the primaries report a source', () => {
    const result = evaluate(
      window(120, (node) => (node === 0 ? { cpuBusy: 0.9 } : { cpuBusy: null, cpuSource: 'none' })),
    );
    expect(result.cpu).toMatchObject({ ran: false, notRunReason: 'few_sources' });
  });

  it('leaves memory out without maxmemory, and says so', () => {
    const result = evaluate(window(120, () => ({ maxmemory: 0 })));
    expect(result.memory.leftOutReason).toBe('no_maxmemory');
    expect(result.notes).toContain('memory_left_out');
    expect(result.state).toBe('ok');
  });

  it('fires on the maximum clause with the average floor, and marks the load uneven', () => {
    const result = evaluate(window(120, (node) => ({ cpuBusy: node === 0 ? 0.85 : 0.4 })));
    expect(result.cpu.fired).toBe(true);
    expect(result.cpu.viaMaxOnly).toBe(true);
    expect(result.state).toBe('recommended');
    expect(result.notes).toContain('uneven_load');
  });

  it('does not fire on the maximum clause under the average floor', () => {
    const result = evaluate(window(120, (node) => ({ cpuBusy: node === 0 ? 0.9 : 0.2 })));
    expect(result.cpu.fired).toBe(false);
  });

  const withSlotStats = (
    samples: ClusterNodeLoadSample[],
    pinned: Map<string, { share: number; slots: number[] }>,
  ) =>
    evaluateScale({
      clusterId: 'c',
      now: NOW,
      settings: DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      samples,
      totals: [],
      slotStats: { state: 'on', pinned },
      slotMoves: NO_SLOT_MOVES,
    });

  it('keeps a recommendation when one hot slot hides it but the other primaries are over the line', () => {
    // 72% each; the hot slot of n0 carries 15 points of it, stored on that minute.
    const result = withSlotStats(
      window(120, (node) => ({
        cpuBusy: 0.72,
        slotCpuUsecPerSec: 750_000,
        ...(node === 0 ? { pinnedSlotShare: 0.2, pinnedSlots: [42] } : {}),
      })),
      new Map([['n0', { share: 0.2, slots: [42] }]]),
    );
    expect(result.state).toBe('recommended');
    expect(result.keyLevel).toBeNull();
    expect(result.hotKeys).toEqual({ nodeIds: ['n0'], slots: [42] });
    expect(result.notes).toContain('hot_key_present');
  });

  it('is still key level when only the primary with the hot slot is over the line', () => {
    const result = withSlotStats(
      window(120, (node) =>
        node === 0
          ? { cpuBusy: 0.85, slotCpuUsecPerSec: 850_000, pinnedSlotShare: 0.5, pinnedSlots: [42] }
          : { cpuBusy: 0.45, slotCpuUsecPerSec: 450_000 },
      ),
      new Map([['n0', { share: 0.5, slots: [42] }]]),
    );
    expect(result.state).toBe('key_level');
    expect(result.keyLevel).toEqual({ nodeIds: ['n0'], slots: [42] });
    expect(result.notes).not.toContain('hot_key_present');
  });

  it('keeps the CPU recommendation when the hot primary has no pinned slot now', () => {
    const result = withSlotStats(
      window(120, (node) =>
        node === 0
          ? { cpuBusy: 0.85, slotCpuUsecPerSec: 850_000, pinnedSlotShare: 0.5, pinnedSlots: [42] }
          : { cpuBusy: 0.45, slotCpuUsecPerSec: 450_000 },
      ),
      new Map([['n1', { share: 0.5, slots: [7] }]]),
    );
    expect(result.keyLevel).toBeNull();
    expect(result.hotKeys).toBeNull();
    expect(result.state).toBe('recommended');
  });

  it('does not subtract an older hot slot when the same primary has a different pinned slot now', () => {
    const result = withSlotStats(
      window(120, (node, minute) => node === 0
        ? { cpuBusy: 0.85, slotCpuUsecPerSec: 850_000, pinnedSlotShare: 0.5,
            pinnedSlots: [minute === 0 ? 7 : 42] }
        : { cpuBusy: 0.45 }),
      new Map([['n0', { share: 0.5, slots: [7] }]]),
    );

    expect(result.state).toBe('recommended');
    expect(result.keyLevel).toBeNull();
  });

  it('does not treat a hot slot recorded only on the latest minute as the cause of the window', () => {
    const result = withSlotStats(
      window(120, (node, minute) => ({
        cpuBusy: 0.72,
        slotCpuUsecPerSec: 750_000,
        ...(minute === 0 && node === 0 ? { pinnedSlotShare: 0.2, pinnedSlots: [42] } : {}),
      })),
      new Map([['n0', { share: 0.2, slots: [42] }]]),
    );
    expect(result.state).toBe('recommended');
    expect(result.keyLevel).toBeNull();
  });

  it('asks placement for a plan for the busiest primary only', () => {
    const asked: string[] = [];
    const result = evaluateScale({
      clusterId: 'c',
      now: NOW,
      settings: DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      samples: window(120, (node) => ({ cpuBusy: node === 1 ? 0.85 : 0.4 })),
      totals: [],
      slotStats: NO_SLOT_STATS,
      slotMoves: { supported: true, planFor: (nodeId) => (asked.push(nodeId), true) },
    });
    expect(asked).toEqual(['n1']);
    expect(result).toMatchObject({ state: 'rebalance_first', rebalanceShardId: 'n1' });
  });

  it('applies changed thresholds to the stored series', () => {
    const rows = window(120, () => ({ cpuBusy: 0.6 }));
    expect(evaluate(rows).state).toBe('ok');
    const result = evaluate(rows, {
      ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      cpuAvgPercent: 55,
      targetPercent: 40,
    });
    expect(result.state).toBe('recommended');
    // ceil(3 x 0.6 / 0.4) = 5
    expect(result.targetShards).toBe(5);
  });

  it('builds the chart series from complete minutes', () => {
    const series = scaleSeriesOf(
      window(3, (node) => ({ cpuBusy: 0.2 * (node + 1) })),
      NOW,
      120,
    );
    expect(series).toHaveLength(3);
    expect(series[0].cpuAvg).toBeCloseTo(0.4, 5);
    expect(series[0].cpuMax).toBeCloseTo(0.6, 5);
    expect(series[0].memoryAvg).toBeCloseTo(0.3, 5);
  });
});

describe('shardsFor', () => {
  it('rounds up, and keeps an exact result exact', () => {
    expect(shardsFor(3, 0.75, 0.5)).toBe(5);
    expect(shardsFor(3, 0.5, 0.5)).toBe(3);
    expect(shardsFor(10, 0.7, 0.5)).toBe(14);
  });
});

describe('memoryForecastOf', () => {
  const totals = (hours: number, perHour: number) =>
    Array.from({ length: hours + 1 }, (_, i) => ({
      timestamp: NOW - (hours - i) * HOUR,
      rows: 3,
      primaryCount: 3,
      usedMemory: 1_000 + perHour * i,
      maxmemory: 10_000,
    }));

  it('needs a day of complete ticks', () => {
    expect(memoryForecastOf(totals(12, 10), NOW, 7)).toBeNull();
  });

  it('does not fire on a flat line', () => {
    expect(memoryForecastOf(totals(48, 0), NOW, 7)?.fired).toBe(false);
  });

  it('skips ticks with a primary missing', () => {
    const points = totals(48, 100).map((point, i) => (i % 2 ? { ...point, rows: 2 } : point));
    expect(memoryForecastOf(points, NOW, 7)?.bytesPerDay).toBeCloseTo(2_400, 5);
  });
});

describe('settings', () => {
  it('accepts the defaults', () => {
    expect(parseScaleRecommendationSettings(DEFAULT_SCALE_RECOMMENDATION_SETTINGS)).toEqual({
      settings: DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
    });
  });

  it('refuses a target at or over an average threshold, and fields out of range', () => {
    const result = parseScaleRecommendationSettings({
      ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      targetPercent: 65,
      memoryAvgPercent: 60,
    });
    expect(result).toEqual({
      errors: ['targetPercent: must be below the CPU and memory average thresholds'],
    });
    const out = parseScaleRecommendationSettings({
      ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      windowMinutes: 10,
      forecastDays: 31,
    });
    expect('errors' in out && out.errors).toEqual([
      expect.stringMatching(/^windowMinutes:/),
      expect.stringMatching(/^forecastDays:/),
    ]);
  });

  it('refuses a maximum under its average, or a floor over it, and unknown fields', () => {
    const result = parseScaleRecommendationSettings({
      ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      cpuMaxPercent: 60,
      memoryMaxAvgFloorPercent: 75,
    });
    expect('errors' in result && result.errors).toEqual([
      'cpuMaxPercent: must not be below cpuAvgPercent',
      'memoryMaxAvgFloorPercent: must not be above memoryAvgPercent',
    ]);
    expect(
      'errors' in
        parseScaleRecommendationSettings({ ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, extra: 1 }),
    ).toBe(true);
  });

  it('reads stored settings field by field, with defaults for what does not read', () => {
    expect(storedScaleRecommendationSettings({ windowMinutes: 240, cpuAvgPercent: 'x' })).toEqual({
      ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      windowMinutes: 240,
    });
    expect(storedScaleRecommendationSettings(null)).toEqual(DEFAULT_SCALE_RECOMMENDATION_SETTINGS);
  });
});

function recommended(over: Partial<ScaleEvaluation> = {}): ScaleEvaluation {
  return {
    ...notSupportedEvaluation('c', NOW, 'no_primaries'),
    state: 'recommended',
    reason: null,
    coverage: 1,
    currentShards: 3,
    targetShards: 5,
    uncappedTarget: 5,
    rules: ['cpu'],
    topology: 'a:1,b:1,c:1',
    latestCompleteAt: NOW,
    latestMinuteMeasured: true,
    ...over,
  };
}

describe('the lifetime of a recommendation', () => {
  const newId = () => 'rec-1';

  function opened(): ScaleRecommendation {
    const step = advanceScaleRecommendation({
      now: NOW,
      evaluation: recommended(),
      open: null,
      hold: false,
      newId,
    });
    return step.created as ScaleRecommendation;
  }

  it('opens once, and not while an acted-on recommendation is still judged', () => {
    expect(opened()).toMatchObject({
      id: 'rec-1',
      status: 'open',
      currentShards: 3,
      targetShards: 5,
    });
    expect(
      advanceScaleRecommendation({
        now: NOW,
        evaluation: recommended(),
        open: null,
        hold: true,
        newId,
      }).created,
    ).toBeNull();
  });

  it('announces a raised target only when it passes the highest target so far', () => {
    let record = advanceScaleRecommendation({
      now: NOW,
      evaluation: recommended({ currentShards: 12, targetShards: 20, uncappedTarget: 20 }),
      open: null,
      hold: false,
      newId,
    }).created as ScaleRecommendation;
    const raised: number[] = [];
    [21, 20, 21, 22].forEach((target, index) => {
      const step = advanceScaleRecommendation({
        now: NOW + (index + 1) * MINUTE,
        evaluation: recommended({
          latestCompleteAt: NOW + (index + 1) * MINUTE,
          currentShards: 12,
          targetShards: target,
          uncappedTarget: target,
        }),
        open: record,
        hold: false,
        newId,
      });
      raised.push(...step.events.map((event) => event.record.targetShards));
      record = step.updated as ScaleRecommendation;
    });
    expect(raised).toEqual([21, 22]);
  });

  it('keeps the first target and the most recent 50 in the history', () => {
    let record = opened();
    for (let index = 0; index < 120; index++) {
      record = advanceScaleRecommendation({
        now: NOW + (index + 1) * MINUTE,
        evaluation: recommended({
          latestCompleteAt: NOW + (index + 1) * MINUTE,
          targetShards: index % 2 === 0 ? 4 : 5,
        }),
        open: record,
        hold: false,
        newId,
      }).updated as ScaleRecommendation;
    }
    expect(record.targetHistory).toHaveLength(51);
    expect(record.targetHistory[0]).toMatchObject({ from: null, to: 5 });
    expect(record.targetHistory[50].at).toBe(NOW + 120 * MINUTE);
  });

  it('keeps a lowered target in the history without sending a webhook', () => {
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: recommended({
        latestCompleteAt: NOW + MINUTE,
        targetShards: 4,
      }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(step.updated?.targetHistory.map((change) => change.to)).toEqual([5, 4]);
    expect(step.events).toEqual([]);
  });

  it('lets an expired snooze lapse', () => {
    const snoozed = snoozeScaleRecommendation(opened(), 7, null, null, NOW);
    const step = advanceScaleRecommendation({
      now: NOW + 8 * 24 * HOUR,
      evaluation: { ...recommended(), state: 'ok', latestMinuteOver: true },
      open: snoozed,
      hold: false,
      newId,
    });
    expect(step.updated?.snooze).toBeNull();
  });

  it('clears at once when turned off, and sends nothing when snoozed', () => {
    const open = opened();
    expect(clearScaleRecommendation(open, NOW).events.map((event) => event.kind)).toEqual([
      'cleared',
    ]);
    const snoozed = snoozeScaleRecommendation(open, 30, 'later', null, NOW);
    expect(clearScaleRecommendation(snoozed, NOW).events).toEqual([]);
  });

  it('takes the load before a change from the recommendation, not the window that saw the change', () => {
    const record = opened();
    record.evidence = {
      ...record.evidence,
      cpu: { ...record.evidence.cpu, avg: 0.8 },
      memory: { ...record.evidence.memory, avg: null },
    };
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: recommended({
        latestCompleteAt: NOW + MINUTE,
        currentShards: 4,
        cpu: { ...recommended().cpu, avg: 0.6 },
        memory: { ...recommended().memory, avg: 0.4 },
      }),
      open: record,
      hold: false,
      newId,
    });
    expect(step.updated?.actedOn?.before).toEqual({ cpuAvg: 0.8, memoryAvg: 0.4 });
  });

  it('marks acted on and ends a snooze that ran out in a held minute, and nothing else', () => {
    const record = snoozeScaleRecommendation(opened(), 7, null, null, NOW - 8 * 24 * HOUR);
    const quiet = holdScaleRecommendation(
      record,
      recommended({ state: 'ok', latestMinuteMeasured: true }),
      NOW,
    );
    expect(quiet.updated).toMatchObject({ status: 'open', snooze: null, quietMs: 0 });
    expect(quiet.events).toEqual([]);
    const grown = holdScaleRecommendation(record, recommended({ currentShards: 4 }), NOW);
    expect(grown.updated?.status).toBe('acted_on');
    const higher = holdScaleRecommendation(opened(), recommended({ targetShards: 9 }), NOW);
    expect(higher.updated).toBeNull();
  });

  it('does not take a smaller count for acted on', () => {
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: recommended({
        latestCompleteAt: NOW + MINUTE,
        currentShards: 2,
        targetShards: 3,
      }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(step.updated?.status).toBe('open');
    expect(step.updated?.currentShards).toBe(2);
  });

  function actedOn(): ScaleRecommendation {
    return advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: recommended({
        latestCompleteAt: NOW + MINUTE,
        currentShards: 4,
        topology: 'a:1,b:1,c:1,d:1',
        cpu: { ...recommended().cpu, avg: 0.8 },
      }),
      open: opened(),
      hold: false,
      newId,
    }).updated as ScaleRecommendation;
  }

  it('judges inconclusive when the count does not settle within the deadline', () => {
    const record = actedOn();
    const step = followActedOn(
      record,
      recommended({ topology: 'moving' }),
      120,
      NOW + SCALE_JUDGE_DEADLINE_MS + MINUTE,
    );
    expect(step.record.actedOn?.verdict).toBe('inconclusive');
  });

  it('judges worse when the average rose, and no change when a rule still fires', () => {
    const record = actedOn();
    const window = { from: NOW, to: NOW + 2 * HOUR };
    const after = (avg: number, fired: boolean) =>
      recommended({
        currentShards: 4,
        cpu: { ...recommended().cpu, ran: true, avg, fired, coveredMinutes: 120 },
      });
    expect(judgeActedOn(record, after(0.85, true), window, NOW).actedOn?.verdict).toBe('worse');
    expect(judgeActedOn(record, after(0.72, true), window, NOW).actedOn?.verdict).toBe('no_change');
    expect(judgeActedOn(record, after(0.5, false), window, NOW).actedOn?.verdict).toBe('improved');
    expect(
      judgeActedOn(record, { ...after(0.5, false), coverage: 0.5 }, window, NOW).actedOn?.verdict,
    ).toBe('inconclusive');
  });

  it('judges inconclusive, not improved, when the rule that fired has no reading after the change', () => {
    const record = actedOn();
    const window = { from: NOW - 2 * HOUR, to: NOW };
    const noCpu = evaluate(
      window2h(() => ({ cpuBusy: null, cpuSource: 'none', ioThreadsActive: true })),
    );
    expect(judgeActedOn(record, { ...noCpu, currentShards: 4 }, window, NOW).actedOn?.verdict).toBe(
      'inconclusive',
    );
    // CPU read on only the last 30 minutes of the two hours.
    const partial = evaluate(
      window2h((_node, minute) =>
        minute < 30 ? { cpuBusy: 0.9 } : { cpuBusy: null, cpuSource: 'main_thread' },
      ),
    );
    expect(judgeActedOn(record, { ...partial, currentShards: 4 }, window, NOW).actedOn).toMatchObject({
      verdict: 'inconclusive',
      detail: 'The CPU rule could not be read in the 120-minute window after the change.',
    });
  });

  it('re-tests the forecast for a forecast recommendation', () => {
    const record = { ...actedOn(), rules: ['memory_forecast' as const] };
    const window = { from: NOW - 2 * HOUR, to: NOW };
    const growing = (perHour: number) =>
      evaluateScale({
        clusterId: 'c',
        now: NOW,
        settings: DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
        samples: window2h(() => ({ cpuBusy: 0.3 })),
        totals: Array.from({ length: 49 }, (_, i) => ({
          timestamp: NOW - (48 - i) * HOUR,
          rows: 3,
          primaryCount: 3,
          usedMemory: 900 + perHour * i,
          maxmemory: 3_000,
        })),
        slotStats: NO_SLOT_STATS,
        slotMoves: NO_SLOT_MOVES,
      });
    const stayed = (evaluation: ScaleEvaluation) => ({ ...evaluation, currentShards: 4 });
    expect(judgeActedOn(record, stayed(growing(20)), window, NOW).actedOn?.verdict).toBe('no_change');
    expect(judgeActedOn(record, stayed(growing(0)), window, NOW).actedOn?.verdict).toBe('improved');
    expect(
      judgeActedOn(record, stayed(evaluate(window2h(() => ({})))), window, NOW).actedOn?.verdict,
    ).toBe('inconclusive');
  });
});

const window2h = (row: (node: number, minute: number) => Partial<ClusterNodeLoadSample>) =>
  window(120, row);

describe('the clear clock and what may change a recommendation', () => {
  const newId = () => 'rec-1';
  const at = (minutesAfter: number) => NOW + minutesAfter * MINUTE;
  const open = (over: Partial<ScaleRecommendation> = {}): ScaleRecommendation => ({
    ...(advanceScaleRecommendation({
      now: NOW,
      evaluation: recommended(),
      open: null,
      hold: false,
      newId,
    }).created as ScaleRecommendation),
    ...over,
  });
  const quiet = (now: number, over: Partial<ScaleEvaluation> = {}): ScaleEvaluation =>
    recommended({
      state: 'ok',
      targetShards: null,
      rules: [],
      latestCompleteAt: now,
      latestMinuteMeasured: true,
      latestMinuteOver: false,
      ...over,
    });

  it('credits only consecutive one-minute ticks, not a two-minute gap', () => {
    const record = open({ quietMs: 0, quietCountedAt: at(0) });
    const next = (now: number) =>
      advanceScaleRecommendation({ now, evaluation: quiet(now), open: record, hold: false, newId })
        .updated?.quietMs;
    expect(next(at(1))).toBe(MINUTE);
    expect(next(at(2))).toBe(0);
  });

  it('does not reset the clock on a recommended minute that is not measured', () => {
    const record = open({ quietMs: 23 * HOUR, quietCountedAt: at(0) });
    const step = advanceScaleRecommendation({
      now: at(1),
      evaluation: recommended({ latestCompleteAt: at(1), latestMinuteMeasured: false }),
      open: record,
      hold: false,
      newId,
    });
    expect(step.updated?.quietMs).toBe(23 * HOUR);
  });

  it('does not open, raise or end a snooze from a window whose latest complete minute is old', () => {
    const stale = recommended({ latestCompleteAt: at(-10), targetShards: 6 });
    expect(
      advanceScaleRecommendation({ now: NOW, evaluation: stale, open: null, hold: false, newId })
        .created,
    ).toBeNull();
    const snoozed = open({
      snooze: { at: 0, until: at(9_999), note: null, target: 5, by: null },
    });
    const step = advanceScaleRecommendation({
      now: NOW,
      evaluation: stale,
      open: snoozed,
      hold: false,
      newId,
    });
    expect(step.events).toEqual([]);
    expect(step.updated).toBeNull();
  });

  it('announces a target that returns above everything after the history was capped only once', () => {
    let record = open();
    const step = (target: number, minutes: number) => {
      const result = advanceScaleRecommendation({
        now: at(minutes),
        evaluation: recommended({ latestCompleteAt: at(minutes), targetShards: target }),
        open: record,
        hold: false,
        newId,
      });
      record = result.updated as ScaleRecommendation;
      return result.events.length;
    };
    expect(step(6, 1)).toBe(1);
    let events = 0;
    for (let index = 0; index < 60; index++) events += step(index % 2 ? 5 : 4, 2 + index);
    expect(events).toBe(0);
    expect(Math.max(...record.targetHistory.map((change) => change.to))).toBe(5);
    expect(step(6, 100)).toBe(0);
    expect(record.highestTarget).toBe(6);
  });

  it('counts a minute with no usable signal as not measured', () => {
    const result = evaluate(
      window2h(() => ({
        cpuBusy: null,
        cpuSource: 'none',
        ioThreadsActive: true,
        maxmemoryPolicy: 'allkeys-lru',
      })),
    );
    expect(result.latestMinuteMeasured).toBe(false);
    expect(evaluate(window2h(() => ({ cpuBusy: 0.3 }))).latestMinuteMeasured).toBe(true);
  });

  it('does not count a minute with unreadable memory unless the cluster can be shown to be over', () => {
    const under = evaluate(window2h((node) => (node === 0 ? { usedMemory: null } : {})));
    expect(under.latestMinuteMeasured).toBe(false);
    expect(under.latestMinuteOver).toBe(false);

    const uncertain = evaluate(
      window2h((node) => ({ usedMemory: [null, 750, 50][node] })),
    );
    expect(uncertain.latestMinuteMeasured).toBe(false);
    expect(uncertain.latestMinuteOver).toBe(false);

    const memoryOver = evaluate(
      window2h((node) => {
        if (node === 0) return { usedMemory: null };
        if (node === 1) return { usedMemory: 950 };
        if (node === 2) return { usedMemory: 600 };
        return {};
      }),
    );
    expect(memoryOver.latestMinuteMeasured).toBe(true);
    expect(memoryOver.latestMinuteOver).toBe(true);

    const cpuOver = evaluate(
      window2h((node) => ({
        cpuBusy: 0.9,
        ...(node === 0 ? { usedMemory: null } : {}),
      })),
    );
    expect(cpuOver.latestMinuteMeasured).toBe(true);
    expect(cpuOver.latestMinuteOver).toBe(true);

    // Memory is complete, so the minute counts even though one CPU reading is missing.
    expect(
      evaluate(window2h((node) => (node === 0 ? { cpuBusy: null, cpuSource: 'none' } : {})))
        .latestMinuteMeasured,
    ).toBe(true);

    // Memory does not apply. An incomplete CPU reading stays unmeasured even when the
    // primaries that did answer are over the line.
    expect(
      evaluate(
        window2h((node) =>
          node === 0
            ? { cpuBusy: null, cpuSource: 'none', maxmemoryPolicy: 'allkeys-lru' }
            : { cpuBusy: 0.9, maxmemoryPolicy: 'allkeys-lru' },
        ),
      ).latestMinuteMeasured,
    ).toBe(false);
  });

  it('does not open, raise or end a snooze when this minute is incomplete, even with a complete minute 60 seconds old', () => {
    const lastMinute = recommended({ latestCompleteAt: at(-1), targetShards: 6 });
    expect(
      advanceScaleRecommendation({
        now: NOW,
        evaluation: lastMinute,
        open: null,
        hold: false,
        newId,
      }).created,
    ).toBeNull();
    const snoozed = open({ snooze: { at: 0, until: at(9_999), note: null, target: 5, by: null } });
    const step = advanceScaleRecommendation({
      now: NOW,
      evaluation: lastMinute,
      open: snoozed,
      hold: false,
      newId,
    });
    expect(step.events).toEqual([]);
    expect(step.updated).toBeNull();
  });

  it('ignores a shard count observed before the record was last written', () => {
    // Another monitor wrote the record after this observation was taken.
    const record = open({ currentShards: 3, updatedAt: at(1) });
    const older = recommended({ latestCompleteAt: NOW, currentShards: 4 });
    expect(holdScaleRecommendation(record, older, NOW).updated).toBeNull();
    expect(
      advanceScaleRecommendation({ now: NOW, evaluation: older, open: record, hold: false, newId })
        .updated?.status,
    ).not.toBe('acted_on');
    const later = recommended({ latestCompleteAt: at(2), currentShards: 4 });
    expect(holdScaleRecommendation(record, later, at(2)).updated?.status).toBe('acted_on');
  });

  it('leaves the record unchanged for a complete minute older than its last write, so a later growth is still acted on', () => {
    // A slow tick of one monitor finishes after another monitor wrote the record.
    let record = open({ currentShards: 3, updatedAt: at(1) });
    const older = recommended({ latestCompleteAt: NOW, currentShards: 4, targetShards: 6 });
    const step = advanceScaleRecommendation({
      now: NOW,
      evaluation: older,
      open: record,
      hold: false,
      newId,
    });
    expect(step.updated).toBeNull();
    expect(step.events).toEqual([]);
    if (step.updated) record = step.updated;
    const later = advanceScaleRecommendation({
      now: at(2),
      evaluation: recommended({ latestCompleteAt: at(2), currentShards: 4 }),
      open: record,
      hold: false,
      newId,
    });
    expect(later.updated?.status).toBe('acted_on');
    expect(later.updated?.actedOn).toMatchObject({ shardsBefore: 3, shardsAfter: 4 });
  });

  it('never moves the time of the last write backward', () => {
    const record = open({ updatedAt: at(5) });
    expect(clearScaleRecommendation(record, NOW).updated.updatedAt).toBe(at(5));
    expect(snoozeScaleRecommendation(record, 7, null, null, NOW).updatedAt).toBe(at(5));
    expect(
      holdScaleRecommendation(record, recommended({ currentShards: 4 }), NOW).updated,
    ).toBeNull();
  });

  describe('the shard count while open', () => {
    const count = (record: ScaleRecommendation, shards: number, minutes: number) =>
      advanceScaleRecommendation({
        now: at(minutes),
        evaluation: recommended({
          state: 'ok',
          targetShards: null,
          currentShards: shards,
          latestCompleteAt: at(minutes),
          latestMinuteMeasured: false,
        }),
        open: record,
        hold: false,
        newId,
      });

    it('does not take a drained primary refilled on a replacement node for a shard added', () => {
      let record = open({ currentShards: 4, highestShards: 4 });
      record = count(record, 3, 1).updated as ScaleRecommendation;
      expect(record).toMatchObject({ status: 'open', currentShards: 3, highestShards: 4 });
      const back = count(record, 4, 2);
      expect(back.events).toEqual([]);
      expect(back.updated).toMatchObject({ status: 'open', currentShards: 4, highestShards: 4 });
    });

    it('marks acted on above the highest count seen, from that count', () => {
      let record = open({ currentShards: 4, highestShards: 4 });
      record = count(record, 3, 1).updated as ScaleRecommendation;
      const grown = count(record, 5, 2);
      expect(grown.updated?.actedOn).toMatchObject({ shardsBefore: 4, shardsAfter: 5 });
      expect(grown.events.map((event) => event.kind)).toEqual(['acted_on']);
      const plain = count(open({ currentShards: 4, highestShards: 4 }), 5, 1);
      expect(plain.updated?.actedOn).toMatchObject({ shardsBefore: 4, shardsAfter: 5 });
    });
  });

  it('judges a change inconclusive 7 days on, even when its after window was due and never judged', () => {
    const acted = advanceScaleRecommendation({
      now: NOW,
      evaluation: recommended({ latestCompleteAt: NOW, currentShards: 4 }),
      open: open({ currentShards: 3, highestShards: 3 }),
      hold: false,
      newId,
    }).updated as ScaleRecommendation;
    const same = recommended({ currentShards: 4, topology: acted.actedOn?.topology });
    const due = followActedOn(acted, same, 120, NOW + 4 * HOUR);
    expect(due.due).not.toBeNull();
    expect(due.record.actedOn?.verdict).toBe('pending');
    const late = followActedOn(acted, same, 120, NOW + SCALE_JUDGE_DEADLINE_MS);
    expect(late.due).toBeNull();
    expect(late.record.actedOn).toMatchObject({
      verdict: 'inconclusive',
      detail: 'The load after the change could not be measured within 7 days.',
    });
  });
});
