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
        evaluation: recommended({ targetShards: index % 2 === 0 ? 4 : 5 }),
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
      evaluation: recommended({ targetShards: 4 }),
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

  it('does not take a smaller count for acted on', () => {
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: recommended({ currentShards: 2, targetShards: 3 }),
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
      recommended({ cpu: { ...recommended().cpu, ran: true, avg, fired } });
    expect(judgeActedOn(record, after(0.85, true), window, NOW).actedOn?.verdict).toBe('worse');
    expect(judgeActedOn(record, after(0.72, true), window, NOW).actedOn?.verdict).toBe('no_change');
    expect(judgeActedOn(record, after(0.5, false), window, NOW).actedOn?.verdict).toBe('improved');
    expect(
      judgeActedOn(record, { ...after(0.5, false), coverage: 0.5 }, window, NOW).actedOn?.verdict,
    ).toBe('inconclusive');
  });
});
