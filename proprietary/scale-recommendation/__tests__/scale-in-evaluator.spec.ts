import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  parseScaleRecommendationSettings,
  storedScaleRecommendationSettings,
  type ClusterNodeLoadSample,
  type ScaleEvaluation,
  type ScaleInRead,
  type ScaleLoadHour,
  type ScalePrimaryRead,
  type ScaleRecommendation,
} from '@betterdb/shared';
import { notSupportedEvaluation } from '../scale-evaluator';
import {
  evaluateScaleIn,
  scaleLoadHoursOf,
  withScaleIn,
  type ScaleInInput,
} from '../scale-in-evaluator';
import {
  advanceScaleRecommendation,
  SCALE_SETTLE_MS,
  followActedOn,
  holdScaleRecommendation,
  judgeActedOn,
  snoozeScaleRecommendation,
} from '../scale-lifetime';
import { scaleInFloorOf } from '../scale-recommendation.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// The end of the last full hour is a UTC midnight, so the 14 days of hours below are the
// 14 complete UTC days.
const END = 1_000 * DAY;
const NOW = END + 30 * MINUTE;
const settings = { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, scaleIn: true };

// 14 days of full hours ending at END, every one at 30% CPU and memory on average and
// 35% on the busiest primary, on 5 shards.
function hours(over: (hour: ScaleLoadHour, index: number) => Partial<ScaleLoadHour> = () => ({})) {
  return Array.from({ length: 14 * 24 }, (_, index) => {
    const hour: ScaleLoadHour = {
      from: END - 14 * DAY + index * HOUR,
      minutes: 60,
      cpuMinutes: 60,
      memoryMinutes: 60,
      cpuAvg: 0.3,
      cpuMax: 0.35,
      memoryAvg: 0.3,
      memoryMax: 0.35,
      shardsFirst: 5,
      shardsLast: 5,
      shardsRose: false,
      shardsFell: false,
    };
    return { ...hour, ...over(hour, index) };
  });
}

const primary = (node: number, over: Partial<ScalePrimaryRead> = {}): ScalePrimaryRead => ({
  nodeId: `n${node}`,
  shardId: `n${node}`,
  address: `10.0.0.${node + 1}:6379`,
  cpuBusy: 0.3,
  cpuSource: 'main_thread',
  memoryShare: 0.3,
  usedMemory: 300,
  maxmemory: 1000,
  maxmemoryPolicy: 'noeviction',
  ioThreadsActive: false,
  ...over,
});

function evaluation(over: Partial<ScaleEvaluation> = {}): ScaleEvaluation {
  const base = notSupportedEvaluation('c', NOW, 'no_primaries');
  return {
    ...base,
    state: 'ok',
    reason: null,
    coverage: 1,
    currentShards: 5,
    cpu: { ...base.cpu, ran: true, avg: 0.3, max: 0.35, coveredMinutes: 120 },
    primaries: [0, 1, 2, 3, 4].map((node) => primary(node)),
    topology: 'n0:1,n1:1,n2:1,n3:1,n4:1',
    latestCompleteAt: NOW,
    latestMinuteMeasured: true,
    ...over,
  };
}

const input = (over: Partial<ScaleInInput> = {}): ScaleInInput => ({
  hours: hours(),
  end: END,
  floor: 3,
  memoryStorage: false,
  retentionDays: null,
  lastIncreaseAt: null,
  lastDecreaseAt: null,
  reopensAt: null,
  scaleOutActive: false,
  ...over,
});

const read = (over: Partial<ScaleInInput> = {}, of: Partial<ScaleEvaluation> = {}) =>
  evaluateScaleIn(input(over), evaluation(of), settings);

describe('evaluateScaleIn', () => {
  it('requires a current CPU reading from every primary', () => {
    const primaries = [0, 1, 2, 3, 4].map((node) =>
      primary(node, { latestCpuMeasured: node !== 4 }),
    );
    expect(read({}, { primaries }).blockers).toContain('cpu_unreadable');
  });

  it('recommends one shard fewer when every rule holds', () => {
    const result = read();
    expect(result).toMatchObject({
      recommended: true,
      blockers: [],
      targetShards: 4,
      floor: 3,
      coverage: 1,
      readyInMs: null,
      shortDays: 0,
      retentionDays: null,
      lastIncreaseAt: null,
      lastDecreaseAt: null,
      memoryFit: {
        nodeId: 'n0',
        usedMemory: 300,
        freeOnRest: 2800,
        needed: 450,
        fits: true,
      },
    });
    expect(result.cpu.avg).toBeCloseTo(0.3, 10);
    expect(result.cpu.max).toBeCloseTo(0.35, 10);
    expect(result.cpu.coveredMinutes).toBe(14 * 24 * 60);
    expect(result.projection?.cpuAvgAfter).toBeCloseTo(0.375, 10);
    expect(result.projection?.memoryAvgAfter).toBeCloseTo(0.375, 10);
  });

  it('needs 80% of the 14 days covered, and says how long is left', () => {
    const short = read({ hours: hours().slice(-10 * 24) });
    expect(short.blockers).toEqual(['history']);
    expect(short.coverage).toBeCloseTo(10 / 14, 10);
    // The four days without data leave the 14 complete UTC days in four days.
    expect(short.readyInMs).toBe(4 * DAY - 30 * MINUTE);
    // Every sixth hour missing: 83% covered, with data on each day.
    expect(read({ hours: hours().filter((_hour, index) => index % 6 !== 0) }).blockers).toEqual([]);
  });

  it('needs 80% of each of the 14 days covered', () => {
    const gap = read({
      hours: hours().filter((hour) => hour.from < END - 10 * DAY || hour.from >= END - 9 * DAY),
    });
    expect(gap.coverage).toBeGreaterThan(0.9);
    expect(gap.shortDays).toBe(1);
    expect(gap.blockers).toEqual(['history']);
    // Five hours missing on one day is 79% of it.
    const fiveHours = read({ hours: hours().filter((_hour, index) => index < 24 || index >= 29) });
    expect(fiveHours.blockers).toEqual(['history']);
    const fourHours = read({ hours: hours().filter((_hour, index) => index < 24 || index >= 28) });
    expect(fourHours.blockers).toEqual([]);
  });

  it('does not recommend on 13 days and one hour, and counts down to the day it would', () => {
    const result = read({ hours: hours().slice(-(13 * 24 + 1)) });
    expect(result.blockers).toEqual(['history']);
    // The oldest of the 14 UTC days has one hour; it leaves them at the next midnight.
    expect(result.readyInMs).toBe(DAY - 30 * MINUTE);
  });

  it('gives the same answer for a 30-hour gap at every hour of the day', () => {
    const [defaultHour] = hours();
    const answers = new Set<string>();
    for (let shift = 0; shift < 24; shift++) {
      const end = END + shift * HOUR;
      const gapFrom = END - 5 * DAY;
      const shifted = Array.from({ length: 14 * 24 }, (_, index) => ({
        ...defaultHour,
        from: end - 14 * DAY + index * HOUR,
      })).filter((hour) => hour.from < gapFrom || hour.from >= gapFrom + 30 * HOUR);
      answers.add(read({ hours: shifted, end }, { evaluatedAt: end }).blockers.join(','));
    }
    expect([...answers]).toEqual(['history']);
  });

  it('needs a CPU reading, and a memory reading, for 80% of each day', () => {
    const day = (index: number) => index >= 5 * 24 && index < 6 * 24;
    const noCpu = read({
      hours: hours((_hour, index) =>
        day(index) ? { cpuMinutes: 0, cpuAvg: null, cpuMax: null } : {},
      ),
    });
    // 13 of 14 days is 93% of the minutes, but one day has no CPU reading.
    expect(noCpu.blockers).toEqual(['cpu_unreadable']);
    const noMemory = read({
      hours: hours((_hour, index) =>
        day(index) ? { memoryMinutes: 0, memoryAvg: null, memoryMax: null } : {},
      ),
    });
    expect(noMemory.blockers).toEqual(['memory_unreadable']);
  });

  it('needs memory readable for 80% of the 14 days', () => {
    const result = read({
      hours: hours((hour) =>
        hour.from >= END - HOUR ? {} : { memoryMinutes: 0, memoryAvg: null, memoryMax: null },
      ),
    });
    expect(result.memory.coveredMinutes).toBe(60);
    expect(result.blockers).toEqual(['memory_unreadable']);
  });

  it('cannot be evaluated when the retention window keeps fewer than 14 days', () => {
    const result = read({ retentionDays: 7, hours: [] });
    expect(result).toMatchObject({
      recommended: false,
      blockers: ['short_retention'],
      retentionDays: 7,
      readyInMs: null,
    });
  });

  it('says there is no reading, not that history is missing, when no minute is complete', () => {
    const result = read({}, { primaries: [], currentShards: 0 });
    expect(result.blockers).toEqual(['no_reading']);
  });

  it('cannot be evaluated on memory storage', () => {
    const result = read({ memoryStorage: true, hours: [] });
    expect(result.recommended).toBe(false);
    expect(result.blockers).toEqual(['memory_storage']);
    expect(result.readyInMs).toBeNull();
  });

  it('needs the CPU rule to be readable now and over the 14 days', () => {
    const base = evaluation();
    expect(
      read({}, { cpu: { ...base.cpu, ran: false, notRunReason: 'io_threads' } }).blockers,
    ).toEqual(['cpu_unreadable']);
    const fewCpu = read({
      hours: hours((_hour, index) =>
        index < 4 * 24 ? { cpuMinutes: 0, cpuAvg: null, cpuMax: null } : {},
      ),
    });
    expect(fewCpu.blockers).toEqual(['cpu_unreadable']);
  });

  it('offers nothing on a cluster with an eviction policy', () => {
    const result = read(
      {},
      {
        primaries: [0, 1, 2, 3, 4].map((node) =>
          primary(node, { maxmemoryPolicy: node === 2 ? 'allkeys-lru' : 'noeviction' }),
        ),
      },
    );
    expect(result.blockers).toEqual(['eviction_policy']);
  });

  it('needs maxmemory on every primary', () => {
    const result = read(
      {},
      {
        primaries: [0, 1, 2, 3, 4].map((node) =>
          primary(node, node === 4 ? { maxmemory: 0, memoryShare: null } : {}),
        ),
      },
    );
    expect(result.blockers).toEqual(['no_maxmemory']);
    expect(result.memoryFit).toBeNull();
  });

  it.each([
    ['CPU average', { cpuAvg: 0.41 }],
    ['CPU busiest primary', { cpuMax: 0.61 }],
    ['memory average', { memoryAvg: 0.41 }],
    ['memory busiest primary', { memoryMax: 0.61 }],
  ])('blocks on one hour over the %s line', (_name, busy) => {
    const result = read({ hours: hours((_hour, index) => (index === 200 ? busy : {})) });
    expect(result.blockers).toContain('load');
  });

  it('allows an hour exactly on the 40% and 60% lines, which the projection then blocks', () => {
    const result = read({
      hours: hours((_hour, index) =>
        index === 200 ? { cpuAvg: 0.39, cpuMax: 0.6, memoryAvg: 0.4, memoryMax: 0.6 } : {},
      ),
    });
    // 40% over 5 shards is 50% over 4.
    expect(result.blockers).toEqual(['projection']);
    expect(result.memory.busiestHour).toEqual({
      from: END - 14 * DAY + 200 * HOUR,
      avg: 0.4,
      max: 0.6,
    });
    expect(result.cpu.peakMax).toBe(0.6);
  });

  it('does not treat an unreadable used memory as an empty primary', () => {
    const primaries = evaluation().primaries.map((each, index) =>
      index === 0 ? { ...each, usedMemory: null, memoryShare: null } : each,
    );
    const result = read({}, { primaries });
    expect(result.memoryFit).toBeNull();
    expect(result.blockers).toContain('memory_unreadable');
    expect(result.recommended).toBe(false);
  });

  it('keeps the shard count at its floor', () => {
    const at = (count: number) => ({
      hours: hours(() => ({ shardsFirst: count, shardsLast: count })),
    });
    expect(read(at(3), { currentShards: 3 }).blockers).toEqual(['floor']);
    expect(read(at(4), { currentShards: 4 }).blockers).toEqual([]);
    expect(read({ ...at(2), floor: 1 }, { currentShards: 2 }).blockers).not.toContain('floor');
  });

  it('takes one on ElastiCache and MemoryDB and three elsewhere as the floor', () => {
    expect(scaleInFloorOf('clustercfg.orders.abc123.use1.cache.amazonaws.com')).toBe(1);
    expect(scaleInFloorOf('clustercfg.orders.abc123.memorydb.us-east-1.amazonaws.com')).toBe(1);
    expect(scaleInFloorOf('orders.abc.internal.memorystore.googleapis.com')).toBe(3);
    expect(scaleInFloorOf('10.0.0.1')).toBe(3);
  });

  it('offers nothing within 14 days of a shard count increase', () => {
    const rose = read({
      hours: hours((_hour, index) =>
        index < 100
          ? { shardsFirst: 4, shardsLast: 4 }
          : index === 100
            ? { shardsFirst: 4, shardsRose: true }
            : {},
      ),
    });
    expect(rose.blockers).toEqual(['recent_scale_out']);
    expect(rose.lastIncreaseAt).toBe(END - 14 * DAY + 100 * HOUR);
    const between = read({
      hours: hours((_hour, index) => (index < 100 ? { shardsFirst: 4, shardsLast: 4 } : {})),
    });
    expect(between.lastIncreaseAt).toBe(END - 14 * DAY + 100 * HOUR);
    expect(read({}, { currentShards: 6 }).blockers).toContain('recent_scale_out');
    expect(read({ lastIncreaseAt: END - 3 * DAY }).blockers).toEqual(['recent_scale_out']);
    expect(read({ lastIncreaseAt: END - 15 * DAY }).blockers).toEqual([]);
  });

  it('sees a shard count that rose and fell in the hour in progress', () => {
    const openHour: ScaleLoadHour = {
      from: END,
      minutes: 60,
      cpuMinutes: 60,
      memoryMinutes: 60,
      cpuAvg: 0.99,
      cpuMax: 0.99,
      memoryAvg: 0.99,
      memoryMax: 0.99,
      shardsFirst: 5,
      shardsLast: 5,
      shardsRose: true,
      shardsFell: true,
    };
    const result = read({ openHour });
    expect(result.blockers).toEqual(
      expect.arrayContaining(['recent_scale_out', 'recent_scale_in']),
    );
    expect(result.lastIncreaseAt).toBe(END);
    // The hour in progress is not load, so its 99% does not move the 14-day averages.
    expect(result.cpu.avg).toBeCloseTo(0.3, 5);
    expect(result.memory.avg).toBeCloseTo(0.3, 5);
  });

  it('offers nothing within 14 days of a shard count decrease', () => {
    const fell = read({
      hours: hours((_hour, index) =>
        index < 100
          ? { shardsFirst: 6, shardsLast: 6 }
          : index === 100
            ? { shardsFirst: 6, shardsFell: true }
            : {},
      ),
    });
    expect(fell.blockers).toEqual(['recent_scale_in']);
    expect(fell.lastDecreaseAt).toBe(END - 14 * DAY + 100 * HOUR);
    const between = read({
      hours: hours((_hour, index) => (index < 100 ? { shardsFirst: 6, shardsLast: 6 } : {})),
    });
    expect(between.lastDecreaseAt).toBe(END - 14 * DAY + 100 * HOUR);
    expect(read({}, { currentShards: 4 }).blockers).toContain('recent_scale_in');
    expect(read({ lastDecreaseAt: END - 3 * DAY }).blockers).toEqual(['recent_scale_in']);
    expect(read({ lastDecreaseAt: END - 15 * DAY }).blockers).toEqual([]);
  });

  it('reads the last 60 minutes when 48 of them are covered', () => {
    const recent = (minutes: number) => ({
      ...hours()[0],
      from: NOW - HOUR,
      minutes,
      cpuMinutes: minutes,
      cpuAvg: 0.45,
      cpuMax: 0.45,
    });
    expect(read({ recent: recent(48) }).blockers).toEqual(['load', 'projection']);
    expect(read({ recent: recent(47) }).blockers).toEqual([]);
    expect(read().blockers).toEqual([]);
  });

  it('reads the load rules while the history is not ready', () => {
    const short = hours((_hour, index) => (index === 330 ? { cpuAvg: 0.45 } : {})).slice(-5 * 24);
    expect(read({ hours: short }).blockers).toEqual(['history', 'load', 'projection']);
  });

  it('does not open again before a clear for safety is a day old', () => {
    const result = read({ reopensAt: NOW + HOUR });
    expect(result.blockers).toEqual(['recently_cleared']);
    expect(result.reopensAt).toBe(NOW + HOUR);
  });

  it('counts fixed UTC days, so a gap gives the same answer at every hour of the day', () => {
    // A 5-hour gap from 02:00 to 07:00 UTC five days back leaves that day 79% covered.
    const day = Math.floor(END / DAY) * DAY;
    const gapFrom = day - 5 * DAY + 2 * HOUR;
    const [defaultHour] = hours();
    const answers = new Set<string>();
    for (let shift = 0; shift < 24; shift++) {
      const end = day + shift * HOUR;
      const shifted = Array.from({ length: 15 * 24 }, (_, index) => ({
        ...defaultHour,
        from: end - 15 * DAY + index * HOUR,
      })).filter((hour) => hour.from < gapFrom || hour.from >= gapFrom + 5 * HOUR);
      const result = read({ hours: shifted, end }, { evaluatedAt: end });
      answers.add(`${result.blockers.join(',')} ${(result.readyInMs ?? 0) + end - day}`);
    }
    // Ready once the day with the gap leaves the 14 days: ten days from today's start.
    expect([...answers]).toEqual([`history ${10 * DAY}`]);
  });

  it('gives way to scale out', () => {
    expect(read({}, { state: 'recommended', targetShards: 6 }).blockers).toContain('scale_out');
    expect(read({ scaleOutActive: true }).blockers).toEqual(['scale_out']);
  });

  it('needs the busiest hour, spread over one shard fewer, to stay under the target', () => {
    // 40% over 5 shards is 50% over 4: not under the 50% target.
    const atTarget = read({
      hours: hours((_hour, index) => (index === 10 ? { cpuAvg: 0.4 } : {})),
    });
    expect(atTarget.projection?.cpuAvgAfter).toBeCloseTo(0.5, 10);
    expect(atTarget.blockers).toEqual(['projection']);
    const under = read({
      hours: hours((_hour, index) => (index === 10 ? { memoryAvg: 0.39 } : {})),
    });
    expect(under.blockers).toEqual([]);
  });

  it('tries every primary as the one to remove, and reports the tightest', () => {
    const GB = 1_000_000_000;
    const max = [10, 2, 0.5, 0.5];
    const used = [1.1, 1.2, 0.1, 0.1];
    const result = read(
      {},
      {
        currentShards: 4,
        primaries: max.map((size, node) =>
          primary(node, { maxmemory: size * GB, usedMemory: used[node] * GB }),
        ),
      },
    );
    // The second primary has the most data, and its data fits on the large first one.
    // The first primary's 1.1 GB needs 1.65 GB; the others have 1.6 GB free.
    expect(result.memoryFit?.nodeId).toBe('n0');
    expect(result.memoryFit?.fits).toBe(false);
    expect(result.memoryFit?.freeOnRest).toBeCloseTo(1.6 * GB, -3);
    expect(result.blockers).toContain('memory_fit');
  });

  it("does not offer a removal that this cluster's scale-out lines would undo", () => {
    // Average 35% and busiest primary 58%: over 4 shards, 44% and 72.5%.
    const load = { hours: hours(() => ({ cpuAvg: 0.35, cpuMax: 0.58 })) };
    const low = { ...settings, cpuAvgPercent: 55, cpuMaxPercent: 55, cpuMaxAvgFloorPercent: 30 };
    const blocked = evaluateScaleIn(input(load), evaluation(), low);
    expect(blocked.blockers).toEqual(['projection']);
    expect(blocked.projection?.cpuMaxAfter).toBeCloseTo(0.725, 10);
    expect(evaluateScaleIn(input(load), evaluation(), settings).blockers).toEqual([]);
  });

  it('needs the data of each primary to fit on the rest with 1.5 times headroom', () => {
    const primaries = (used: number) => [
      primary(0, { usedMemory: used, maxmemory: 10_000 }),
      ...[1, 2, 3, 4].map((node) => primary(node, { usedMemory: 250, maxmemory: 1000 })),
    ];
    // 3,000 free on the rest is 1.5 times 2,000, and not 1.5 times 2,001.
    expect(read({}, { primaries: primaries(2_000) }).blockers).toEqual([]);
    const tight = read({}, { primaries: primaries(2_001) });
    expect(tight.blockers).toEqual(['memory_fit']);
    expect(tight.memoryFit).toMatchObject({ nodeId: 'n0', freeOnRest: 3_000, fits: false });
  });

  it('lists every rule that does not hold', () => {
    const result = read({ scaleOutActive: true, lastIncreaseAt: END - DAY }, { currentShards: 3 });
    expect(result.blockers).toEqual(['floor', 'recent_scale_out', 'recent_scale_in', 'scale_out']);
  });
});

describe('scaleLoadHoursOf', () => {
  const sample = (node: number, timestamp: number, over: Partial<ClusterNodeLoadSample> = {}) => ({
    clusterId: 'c',
    nodeId: `n${node}`,
    shardId: `n${node}`,
    address: `10.0.0.${node + 1}:6379`,
    timestamp,
    primaryCount: 2,
    cpuBusy: node === 0 ? 0.2 : 0.4,
    cpuSource: 'main_thread' as const,
    usedMemory: node === 0 ? 100 : 300,
    maxmemory: 1000,
    maxmemoryPolicy: 'noeviction',
    evictedPerSec: 0,
    opsPerSec: 1,
    connectedClients: 1,
    ioThreadsActive: false,
    eventLoopBusy: null,
    slotCpuUsecPerSec: null,
    slotCount: 8192,
    ...over,
  });

  it('sums complete minutes into hours, and skips minutes with a primary missing', () => {
    const rows = [
      sample(0, END + MINUTE),
      sample(1, END + MINUTE),
      sample(0, END + 2 * MINUTE),
      sample(0, END + HOUR + MINUTE, { primaryCount: 3 }),
      sample(1, END + HOUR + MINUTE, { primaryCount: 3 }),
      sample(2, END + HOUR + MINUTE, { primaryCount: 3 }),
    ];
    const [first, second] = scaleLoadHoursOf(rows);
    expect(first).toMatchObject({ from: END, minutes: 1, shardsFirst: 2, shardsLast: 2 });
    expect(first.cpuAvg).toBeCloseTo(0.3, 10);
    expect(first.cpuMax).toBeCloseTo(0.4, 10);
    expect(first.memoryAvg).toBeCloseTo(0.2, 10);
    expect(first.memoryMax).toBeCloseTo(0.3, 10);
    expect(second).toMatchObject({ from: END + HOUR, minutes: 1, shardsFirst: 3 });
  });

  it('notes a shard count that grew within the hour', () => {
    const [hour] = scaleLoadHoursOf([
      sample(0, END + MINUTE),
      sample(1, END + MINUTE),
      ...[0, 1, 2].map((node) => sample(node, END + 2 * MINUTE, { primaryCount: 3 })),
    ]);
    expect(hour).toMatchObject({ minutes: 2, shardsFirst: 2, shardsLast: 3, shardsRose: true });
  });
});

describe('withScaleIn', () => {
  it('reads scale in only when its setting is on and the cluster is supported', () => {
    expect(withScaleIn(evaluation(), null, settings).scaleIn).toBeNull();
    expect(
      withScaleIn(notSupportedEvaluation('c', NOW, 'not_cluster'), input(), settings).scaleIn,
    ).toBeNull();
    expect(withScaleIn(evaluation(), input(), settings).scaleIn?.recommended).toBe(true);
  });
});

describe('the scale-in setting', () => {
  it('is off by default, and saved as a boolean', () => {
    expect(DEFAULT_SCALE_RECOMMENDATION_SETTINGS.scaleIn).toBe(false);
    expect(parseScaleRecommendationSettings(settings)).toEqual({ settings });
    expect(
      'errors' in
        parseScaleRecommendationSettings({
          ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
          scaleIn: 'yes',
        }),
    ).toBe(true);
    const { scaleIn: _left, ...missing } = DEFAULT_SCALE_RECOMMENDATION_SETTINGS;
    expect(parseScaleRecommendationSettings(missing)).toEqual({
      errors: [expect.stringMatching(/^scaleIn:/)],
    });
  });

  it('reads as off from settings stored without it', () => {
    const { scaleIn: _left, ...stored } = settings;
    expect(storedScaleRecommendationSettings(stored).scaleIn).toBe(false);
    expect(storedScaleRecommendationSettings({ ...stored, scaleIn: true }).scaleIn).toBe(true);
  });
});

describe('the lifetime of a scale-in recommendation', () => {
  const newId = () => 'rec-in';
  const scaleIn = (over: Partial<ScaleInRead> = {}): ScaleInRead => ({
    ...read(),
    ...over,
  });
  const at = (now: number, over: Partial<ScaleEvaluation> = {}) =>
    evaluation({ latestCompleteAt: now, scaleIn: scaleIn(), ...over });

  function opened(): ScaleRecommendation {
    return advanceScaleRecommendation({
      now: NOW,
      evaluation: at(NOW),
      open: null,
      hold: false,
      newId,
      direction: 'in',
    }).created as ScaleRecommendation;
  }

  it('opens in direction in with one shard fewer, and not while held', () => {
    const record = opened();
    expect(record).toMatchObject({
      id: 'rec-in',
      direction: 'in',
      status: 'open',
      currentShards: 5,
      targetShards: 4,
      uncappedTarget: 4,
      highestTarget: 4,
      rules: ['cpu', 'memory'],
    });
    expect(record.evidence.scaleIn?.recommended).toBe(true);
    expect(
      advanceScaleRecommendation({
        now: NOW,
        evaluation: at(NOW),
        open: null,
        hold: true,
        newId,
        direction: 'in',
      }).created,
    ).toBeNull();
    // The scale-out state does not open a scale-in record.
    expect(
      advanceScaleRecommendation({
        now: NOW,
        evaluation: at(NOW, { scaleIn: scaleIn({ recommended: false, blockers: ['load'] }) }),
        open: null,
        hold: false,
        newId,
        direction: 'in',
      }).created,
    ).toBeNull();
  });

  it('clears after 24 measured hours in which one shard fewer is not recommended', () => {
    let record = opened();
    const notNow = scaleIn({ recommended: false, blockers: ['recent_scale_out'] });
    // The scale-out evaluation sees minutes over its line; they do not keep a scale-in
    // record open.
    let events: string[] = [];
    let at24 = 0;
    for (let minute = 1; minute <= 24 * 60 + 1; minute++) {
      const now = NOW + minute * MINUTE;
      const step = advanceScaleRecommendation({
        now,
        evaluation: at(now, { scaleIn: notNow, latestMinuteOver: true }),
        open: record,
        hold: false,
        newId,
      });
      record = step.updated ?? record;
      events = step.events.map((event) => event.kind);
      at24 = minute;
      if (record.status !== 'open') break;
    }
    expect(record.status).toBe('cleared');
    expect(at24).toBe(24 * 60 + 1);
    expect(events).toEqual(['cleared']);
  });

  it.each(['load', 'projection', 'memory_fit', 'eviction_policy', 'no_maxmemory'] as const)(
    'clears at once on a measured minute with %s, with its own reason',
    (blocker) => {
      const step = advanceScaleRecommendation({
        now: NOW + MINUTE,
        evaluation: at(NOW + MINUTE, {
          scaleIn: scaleIn({ recommended: false, blockers: [blocker] }),
        }),
        open: opened(),
        hold: false,
        newId,
      });
      expect(step.updated).toMatchObject({ status: 'cleared', closedAt: NOW + MINUTE });
      expect(step.events).toEqual([
        expect.objectContaining({ kind: 'cleared', reason: 'conditions_changed' }),
      ]);
    },
  );

  it.each([
    [{ maxmemory: 0 }, 'no_maxmemory'],
    [{ usedMemory: null }, 'memory_unreadable'],
  ] as const)('clears held scale in for current memory fault %s', (primaryPatch, blocker) => {
    const now = NOW + MINUTE;
    const record = { ...opened(), quietMs: MINUTE, quietCountedAt: NOW };
    const held = at(now, {
      latestMinuteMeasured: false,
      primaries: evaluation().primaries.map((node, index) =>
        index === 0 ? { ...node, ...primaryPatch } : node,
      ),
    });
    const result = holdScaleRecommendation(record, held, now);

    expect(result.created).toBeNull();
    expect(result.updated).toMatchObject({
      status: 'cleared',
      clearedReason: 'conditions_changed',
      clearedBlockers: [blocker],
      quietMs: MINUTE,
      quietCountedAt: NOW,
    });
    expect(result.events).toMatchObject([{ kind: 'cleared', reason: 'conditions_changed' }]);

    const stale = holdScaleRecommendation(record, { ...held, latestCompleteAt: NOW }, now);
    expect(stale.updated?.status ?? record.status).toBe('open');
    expect(stale.events).toEqual([]);
  });

  it('clears a snoozed record at once without a webhook, and waits on a minute not measured', () => {
    const unsafe = scaleIn({ recommended: false, blockers: ['load'] });
    const snoozed = snoozeScaleRecommendation(opened(), 7, null, null, NOW);
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, { scaleIn: unsafe }),
      open: snoozed,
      hold: false,
      newId,
    });
    expect(step.updated?.status).toBe('cleared');
    expect(step.events).toEqual([]);
    const unmeasured = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, { scaleIn: unsafe, latestMinuteMeasured: false }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(unmeasured.updated).toBeNull();
    const noMaxmemory = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        scaleIn: scaleIn({ recommended: false, blockers: ['no_maxmemory'] }),
        latestMinuteMeasured: false,
      }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(noMaxmemory.updated).toMatchObject({
      status: 'cleared',
      clearedBlockers: ['no_maxmemory'],
    });
    const unreadable = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        primaries: evaluation().primaries.map((each, index) =>
          index === 0 ? { ...each, usedMemory: null } : each,
        ),
        scaleIn: scaleIn({ recommended: false, blockers: ['history'] }),
        latestMinuteMeasured: false,
      }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(unreadable.updated).toMatchObject({
      status: 'cleared',
      clearedBlockers: ['memory_unreadable'],
    });
    // A gap in the history is not the current primaries. It waits on the quiet clock.
    const historyGap = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        scaleIn: scaleIn({ recommended: false, blockers: ['memory_unreadable'] }),
      }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(historyGap.updated?.status).toBe('open');
  });

  it('restarts the clear clock on a minute in which it is recommended again', () => {
    const record = { ...opened(), quietMs: 23 * HOUR, quietCountedAt: NOW };
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE),
      open: record,
      hold: false,
      newId,
    });
    expect(step.updated).toMatchObject({ status: 'open', quietMs: 0 });
  });

  it('keeps a snooze of 7 or 30 days, and sends nothing while snoozed', () => {
    for (const days of [7, 30] as const) {
      const snoozed = snoozeScaleRecommendation(opened(), days, 'after the sale', null, NOW);
      expect(snoozed.snooze).toMatchObject({ until: NOW + days * DAY, target: 4 });
      const step = advanceScaleRecommendation({
        now: NOW + MINUTE,
        evaluation: at(NOW + MINUTE),
        open: snoozed,
        hold: false,
        newId,
      });
      expect(step.updated?.snooze?.until).toBe(NOW + days * DAY);
      expect(step.events).toEqual([]);
    }
  });

  function droppedTo(count: number, over: Partial<ScaleEvaluation> = {}) {
    return advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        ...over,
        currentShards: count,
        topology: 'n0:1,n1:1,n2:1,n3:1',
        cpu: { ...evaluation().cpu, avg: 0.375 },
      }),
      open: opened(),
      hold: false,
      newId,
    });
  }

  it('does not clear or follow the count from a minute older than the record', () => {
    const record = { ...opened(), updatedAt: NOW + 2 * MINUTE };
    const unsafe = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        scaleIn: scaleIn({ recommended: false, blockers: ['load'] }),
      }),
      open: record,
      hold: false,
      newId,
    });
    expect(unsafe).toEqual({ created: null, updated: null, events: [] });
    const grown = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        currentShards: 6,
        scaleIn: scaleIn({ recommended: false, blockers: ['recent_scale_out'] }),
      }),
      open: record,
      hold: false,
      newId,
    });
    expect(grown.updated).toBeNull();
  });

  it('opens only from a minute that is itself complete', () => {
    const step = advanceScaleRecommendation({
      now: NOW,
      evaluation: at(NOW - MINUTE),
      open: null,
      hold: false,
      newId,
      direction: 'in',
    });
    expect(step.created).toBeNull();
  });

  it('does not take a lower count observed before the record was last written', () => {
    const record = { ...opened(), updatedAt: NOW + 2 * MINUTE };
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, { currentShards: 4 }),
      open: record,
      hold: false,
      newId,
    });
    expect(step.updated?.status ?? 'open').toBe('open');
    expect(step.events).toEqual([]);
  });

  it('is acted on when the shard count goes down', () => {
    const step = droppedTo(4);
    expect(step.updated?.status).toBe('acted_on');
    expect(step.updated?.actedOn).toMatchObject({
      shardsBefore: 5,
      shardsAfter: 4,
      verdict: 'pending',
      before: { cpuAvg: 0.3 },
    });
    expect(step.events.map((event) => event.kind)).toEqual(['acted_on']);
  });

  it('moves the baseline up after a higher count lasts an hour, so the removal back is acted on', () => {
    const blocked = {
      scaleIn: scaleIn({ recommended: false, blockers: ['recent_scale_out'], targetShards: 5 }),
    };
    const grown = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, { currentShards: 6, ...blocked }),
      open: opened(),
      hold: false,
      newId,
    });
    expect(grown.updated).toMatchObject({
      status: 'open',
      currentShards: 6,
      targetShards: 5,
      highestShards: 5,
      targetHistory: expect.arrayContaining([{ at: NOW + MINUTE, from: 4, to: 5 }]),
    });
    const tooSoon = advanceScaleRecommendation({
      now: NOW + MINUTE + SCALE_SETTLE_MS - 1,
      evaluation: at(NOW + MINUTE + SCALE_SETTLE_MS - 1, { currentShards: 6, ...blocked }),
      open: grown.updated as ScaleRecommendation,
      hold: false,
      newId,
    });
    expect(tooSoon.updated).toMatchObject({ status: 'open', highestShards: 5, currentShards: 6 });
    const incomplete = advanceScaleRecommendation({
      now: NOW + MINUTE + SCALE_SETTLE_MS,
      evaluation: at(NOW + MINUTE + SCALE_SETTLE_MS, {
        currentShards: 6,
        latestCompleteAt: NOW + SCALE_SETTLE_MS,
        ...blocked,
      }),
      open: tooSoon.updated as ScaleRecommendation,
      hold: false,
      newId,
    });
    expect(incomplete.updated?.highestShards ?? tooSoon.updated?.highestShards).toBe(5);
    const settled = advanceScaleRecommendation({
      now: NOW + MINUTE + SCALE_SETTLE_MS,
      evaluation: at(NOW + MINUTE + SCALE_SETTLE_MS, { currentShards: 6, ...blocked }),
      open: tooSoon.updated as ScaleRecommendation,
      hold: false,
      newId,
    });
    expect(settled.events).toEqual([]);
    expect(settled.updated).toMatchObject({
      status: 'open',
      highestShards: 6,
      currentShards: 6,
      targetShards: 5,
    });
    const removed = advanceScaleRecommendation({
      now: NOW + MINUTE + SCALE_SETTLE_MS + MINUTE,
      evaluation: at(NOW + MINUTE + SCALE_SETTLE_MS + MINUTE, { currentShards: 5, ...blocked }),
      open: settled.updated as ScaleRecommendation,
      hold: false,
      newId,
    });
    expect(removed.updated?.status).toBe('acted_on');
    expect(removed.updated?.actedOn).toMatchObject({ shardsBefore: 6, shardsAfter: 5 });
    expect(removed.events.map((event) => event.kind)).toEqual(['acted_on']);
  });

  it('does not treat a primary that leaves within the hour as a shard removed', () => {
    const blocked = {
      scaleIn: scaleIn({ recommended: false, blockers: ['recent_scale_out'], targetShards: 5 }),
    };
    const grown = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, { currentShards: 6, ...blocked }),
      open: opened(),
      hold: false,
      newId,
    }).updated as ScaleRecommendation;
    const back = advanceScaleRecommendation({
      now: NOW + 2 * MINUTE,
      evaluation: at(NOW + 2 * MINUTE, { currentShards: 5, ...blocked }),
      open: grown,
      hold: false,
      newId,
    });
    expect(back.events).toEqual([]);
    expect(back.updated).toMatchObject({
      status: 'open',
      currentShards: 5,
      highestShards: 5,
      targetShards: 4,
    });
  });

  it('does not treat an increase already stored as settled on the first tick', () => {
    const record = opened();
    record.currentShards = 6;
    record.highestShards = 5;
    record.targetShards = 5;
    record.countSince = null;
    record.updatedAt = NOW;
    const step = advanceScaleRecommendation({
      now: NOW + SCALE_SETTLE_MS,
      evaluation: at(NOW + SCALE_SETTLE_MS, {
        currentShards: 6,
        scaleIn: scaleIn({ recommended: false, blockers: ['recent_scale_out'], targetShards: 5 }),
      }),
      open: record,
      hold: false,
      newId,
    });
    expect(step.events).toEqual([]);
    expect(step.updated).toMatchObject({
      status: 'open',
      highestShards: 5,
      countSince: NOW + SCALE_SETTLE_MS,
    });
  });

  it('is not acted on when the shard count goes up, and keeps one shard fewer than now', () => {
    const step = droppedTo(6, {
      scaleIn: scaleIn({ recommended: false, blockers: ['recent_scale_out'], targetShards: 5 }),
    });
    expect(step.updated).toMatchObject({
      status: 'open',
      currentShards: 6,
      targetShards: 5,
      uncappedTarget: 5,
      updatedAt: NOW + MINUTE,
    });
  });

  it('records the 14-day averages as the load from before the change', () => {
    const record = opened();
    record.evidence = {
      ...record.evidence,
      cpu: { ...record.evidence.cpu, avg: 0.9 },
      memory: { ...record.evidence.memory, avg: 0.8 },
      scaleIn: record.evidence.scaleIn
        ? {
            ...record.evidence.scaleIn,
            cpu: { ...record.evidence.scaleIn.cpu, avg: 0.22 },
            memory: { ...record.evidence.scaleIn.memory, avg: 0.18 },
          }
        : null,
    };
    const step = advanceScaleRecommendation({
      now: NOW + MINUTE,
      evaluation: at(NOW + MINUTE, {
        currentShards: 4,
        cpu: { ...evaluation().cpu, avg: 0.1 },
      }),
      open: record,
      hold: false,
      newId,
    });
    expect(step.updated?.actedOn?.before).toEqual({ cpuAvg: 0.22, memoryAvg: 0.18 });
  });

  it('judges inconclusive when the shard count is back where it started', () => {
    const acted = droppedTo(4).updated as ScaleRecommendation;
    const due = followActedOn(
      acted,
      at(NOW + 4 * HOUR, { currentShards: 4, topology: 'n0:1,n1:1,n2:1,n3:1' }),
      120,
      NOW + 4 * HOUR,
    );
    const window = due.due as { from: number; to: number };
    const memory = { ...evaluation().memory, applies: true, avg: 0.3, coveredMinutes: 120 };
    const restored = evaluation({
      currentShards: 5,
      cpu: { ...evaluation().cpu, avg: 0.3 },
      memory,
    });
    expect(judgeActedOn(due.record, restored, window, NOW + 4 * HOUR).actedOn).toMatchObject({
      verdict: 'inconclusive',
      detail: 'The shard count is no longer past the count from before the change.',
    });
  });

  it('judges improved while the load stays under the scale-out lines, worse when a rule fires', () => {
    const acted = droppedTo(4).updated as ScaleRecommendation;
    const due = followActedOn(
      acted,
      at(NOW + 4 * HOUR, { currentShards: 4, topology: 'n0:1,n1:1,n2:1,n3:1' }),
      120,
      NOW + 4 * HOUR,
    );
    expect(due.due).not.toBeNull();
    const window = due.due as { from: number; to: number };
    const memory = { ...evaluation().memory, applies: true, avg: 0.375, coveredMinutes: 120 };
    const after = evaluation({
      currentShards: 4,
      cpu: { ...evaluation().cpu, avg: 0.375 },
      memory,
    });
    expect(judgeActedOn(due.record, after, window, NOW + 4 * HOUR).actedOn).toMatchObject({
      verdict: 'improved',
      detail: expect.stringContaining('The load stays under the scale-out lines.'),
    });
    const fired = evaluation({
      currentShards: 4,
      cpu: { ...evaluation().cpu, avg: 0.72, fired: true },
      memory,
    });
    expect(judgeActedOn(due.record, fired, window, NOW + 4 * HOUR).actedOn?.verdict).toBe('worse');
    const unread = evaluation({ currentShards: 4, cpu: { ...evaluation().cpu, avg: 0.375 } });
    expect(judgeActedOn(due.record, unread, window, NOW + 4 * HOUR).actedOn).toMatchObject({
      verdict: 'inconclusive',
      detail: 'The memory rule could not be read in the 120-minute window after the change.',
    });
  });

  it('follows a count that keeps going down as the count after', () => {
    const acted = droppedTo(4).updated as ScaleRecommendation;
    const step = followActedOn(
      acted,
      at(NOW + 2 * MINUTE, { currentShards: 3, topology: 'n0:1,n1:1,n2:1' }),
      120,
      NOW + 2 * MINUTE,
    );
    expect(step.record.actedOn).toMatchObject({ shardsAfter: 3, stableSince: NOW + 2 * MINUTE });
  });
});
