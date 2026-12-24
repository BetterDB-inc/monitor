import type { ScaleDirection, ScaleRecommendationStatus } from '@betterdb/shared';
import { scaleRecommendationOutcomeOf } from '../../outcomes/sources/scale-recommendation-outcome.mapper';
import { scaleRecommendationInboxItem } from '../../actions/inbox-sources';
import { notSupportedEvaluation } from '../scale-evaluator';
import {
  CLUSTER_ID,
  DAY,
  HOUR,
  MINUTE,
  T0,
  flat,
  harness,
  shards,
  type HarnessOptions,
  type ModelCluster,
} from './scale-model';

// Scale in on a modelled cluster, through the real collector, evaluator, lifetime,
// memory storage and webhook calls of the service's tick. Each run covers 14 days of
// minutes. Storage reads as SQLite, since in-memory storage keeps too few days for scale
// in. The memory forecast is off: it plays no part in scale in, and its 7-day reads
// would slow a 14-day run.
//
// The quiet days are seeded: every minute is collected into storage as a tick would,
// but only the stretch a scenario is about, from an hour before the 14 days complete,
// runs the full tick. Ticking all 20,000 minutes of every scenario took over 15 minutes.

jest.setTimeout(120_000);

const quiet = (count: number): ModelCluster => ({
  shards: shards(count),
  cpu: flat(0.3),
  memory: flat(0.3),
  policy: 'noeviction',
  server: 'valkey-9.1',
  ioThreads: false,
});

const FOURTEEN_DAYS = T0 + 14 * DAY;
// Where full ticks start in a scenario whose first 14 days are quiet.
const TICKED_FROM = FOURTEEN_DAYS - HOUR;

async function scaleInHarness(model: ModelCluster, options: HarnessOptions = {}, on = true) {
  const h = await harness(model, { storageType: 'sqlite', ...options });
  await h.service.updateSettings(CLUSTER_ID, {
    ...(await h.service.getSettings(CLUSTER_ID)),
    scaleIn: on,
    forecastDays: null,
  });
  return h;
}

type ScaleInHarness = Awaited<ReturnType<typeof scaleInHarness>>;

async function evaluationOf(h: ScaleInHarness) {
  const evaluation = await h.storage.getScaleEvaluation(CLUSTER_ID);
  if (!evaluation) throw new Error('no evaluation stored');
  return evaluation;
}

const recordsOf = (
  h: ScaleInHarness,
  direction: ScaleDirection,
  statuses?: ScaleRecommendationStatus[],
) =>
  h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID, directions: [direction], statuses });

async function openScaleIn(h: ScaleInHarness) {
  await h.storage.createScaleRecommendation({
    id: 'rec-in',
    clusterId: CLUSTER_ID,
    direction: 'in',
    status: 'open',
    openedAt: T0,
    updatedAt: T0,
    lastRecommendedAt: T0,
    quietMs: 0,
    quietCountedAt: null,
    revision: 0,
    highestTarget: 4,
    highestShards: 5,
    closedAt: null,
    currentShards: 5,
    targetShards: 4,
    uncappedTarget: 4,
    rules: ['cpu', 'memory'],
    evidence: {
      cpu: notSupportedEvaluation(CLUSTER_ID, T0, 'no_primaries').cpu,
      memory: notSupportedEvaluation(CLUSTER_ID, T0, 'no_primaries').memory,
      notes: [],
      projection: null,
      primaries: [],
      context: null,
      slotStats: 'unsupported',
      scaleIn: null,
    },
    targetHistory: [],
    snooze: null,
    actedOn: null,
    clearedReason: null,
    clearedBlockers: null,
  });
}

afterEach(() => jest.restoreAllMocks());

describe('scale in scenarios', () => {
  it('recommends one shard fewer after 14 quiet days, and not before', async () => {
    const h = await scaleInHarness(quiet(5));
    // The first of the 14 days has no data yet.
    await h.seedUntil(FOURTEEN_DAYS - DAY - HOUR);
    await h.runUntil(FOURTEEN_DAYS - DAY);
    expect((await evaluationOf(h)).scaleIn?.blockers).toEqual(['history']);
    expect(await recordsOf(h, 'in')).toEqual([]);

    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('ok');
    expect(evaluation.scaleIn).toMatchObject({
      recommended: true,
      blockers: [],
      targetShards: 4,
      floor: 3,
      shortDays: 0,
      memoryFit: { fits: true },
    });
    expect(evaluation.scaleIn?.cpu.avg).toBeCloseTo(0.3, 5);
    expect(evaluation.scaleIn?.cpu.busiestHour?.avg).toBeCloseTo(0.3, 5);
    // 30% over 5 shards, spread over 4.
    expect(evaluation.scaleIn?.projection?.cpuAvgAfter).toBeCloseTo(0.375, 5);
    expect(evaluation.scaleIn?.projection?.memoryAvgAfter).toBeCloseTo(0.375, 5);

    const [open] = await recordsOf(h, 'in', ['open']);
    expect(open).toMatchObject({ direction: 'in', currentShards: 5, targetShards: 4 });
    expect(h.webhooks.recommended).toHaveLength(1);
    expect(h.webhooks.recommended[0]).toMatchObject({
      direction: 'in',
      currentShards: 5,
      targetShards: 4,
    });
    expect(h.webhooks.recommended[0].cpu.avg).toBeCloseTo(0.3, 5);
    expect(h.webhooks.recommended[0].message).toContain('Remove 1 shard (5 to 4)');
    expect(scaleRecommendationInboxItem(open, h.now())).toMatchObject({
      kind: 'scale_in',
      title: 'Remove 1 shard (5 to 4)',
      decidable: false,
    });
    expect(await h.service.communityView(CLUSTER_ID)).toMatchObject({ direction: 'in' });
  });

  it('recommends nothing after one busy hour on day 9', async () => {
    const busyFrom = T0 + 8 * DAY + 14 * HOUR;
    const h = await scaleInHarness({
      ...quiet(5),
      cpu: (_node, t) => (t > busyFrom && t <= busyFrom + HOUR ? 0.7 : 0.3),
    });
    // The busy hour is ticked, so scale out sees it as it would.
    await h.seedUntil(busyFrom - HOUR);
    await h.runUntil(busyFrom + 2 * HOUR);
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    // 70% at the busiest hour is over the 40% line, and over 5 shards spread over 4 it
    // would reach 87.5%.
    expect(scaleIn?.blockers).toEqual(['load', 'projection']);
    expect(scaleIn?.cpu.busiestHour?.from).toBe(busyFrom);
    expect(scaleIn?.cpu.busiestHour?.avg).toBeGreaterThan(0.6);
    expect(await recordsOf(h, 'in')).toEqual([]);
    expect(h.webhooks.recommended).toEqual([]);
  });

  it('recommends nothing on a cluster with an eviction policy, and says why', async () => {
    const h = await scaleInHarness({ ...quiet(5), policy: 'allkeys-lru' });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    expect((await evaluationOf(h)).scaleIn?.blockers).toEqual(['eviction_policy']);
    expect(await recordsOf(h, 'in')).toEqual([]);
  });

  it('recommends nothing at the floor of 3 shards', async () => {
    const h = await scaleInHarness(quiet(3));
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    expect(scaleIn?.floor).toBe(3);
    expect(scaleIn?.blockers).toContain('floor');
    expect(await recordsOf(h, 'in')).toEqual([]);
  });

  it('goes down to one shard on ElastiCache', async () => {
    const h = await scaleInHarness(
      { ...quiet(2), cpu: flat(0.2), memory: flat(0.2) },
      { host: 'clustercfg.orders.abc123.use1.cache.amazonaws.com' },
    );
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS);
    expect((await evaluationOf(h)).scaleIn).toMatchObject({
      floor: 1,
      recommended: true,
      targetShards: 1,
    });
  });

  it('recommends nothing within 14 days of a shard count increase', async () => {
    const h = await scaleInHarness({
      ...quiet(5),
      shards: (t) => (t <= T0 + 4 * DAY ? 4 : 5),
    });
    // The increase is ticked, so it is recorded as a tick would.
    await h.seedUntil(T0 + 4 * DAY - HOUR);
    await h.runUntil(T0 + 4 * DAY + HOUR);
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    expect(scaleIn?.blockers).toEqual(['recent_scale_out']);
    expect(scaleIn?.lastIncreaseAt).toBe(T0 + 4 * DAY);
    expect(await recordsOf(h, 'in')).toEqual([]);
  });

  it('recommends nothing when the data of the fullest primary does not fit 1.5 times on the rest', async () => {
    // One large primary holds 4 GB of 10; the three others hold 0.2 GB of 1 GB each.
    const h = await scaleInHarness({
      ...quiet(4),
      memory: (node) => (node === 0 ? 0.4 : 0.2),
      maxmemory: (node) => (node === 0 ? 10_000_000_000 : 1_000_000_000),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    expect(scaleIn?.blockers).toEqual(['memory_fit']);
    expect(scaleIn?.memoryFit).toMatchObject({
      nodeId: 'node-00',
      usedMemory: 4_000_000_000,
      freeOnRest: 2_400_000_000,
      needed: 6_000_000_000,
      fits: false,
    });
    expect(await recordsOf(h, 'in')).toEqual([]);
  });

  it('recommends nothing with the setting off', async () => {
    const h = await scaleInHarness(quiet(5), {}, false);
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    expect((await evaluationOf(h)).scaleIn).toBeNull();
    expect(await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID })).toEqual([]);
    expect(h.webhooks.recommended).toEqual([]);
  });

  it('marks it acted on when the shard count drops while open, judges it, and offers no second shard for 14 days', async () => {
    // Six shards, 20% all day and 38% from noon to one.
    const change = FOURTEEN_DAYS + HOUR;
    const atNoon = (t: number) => Math.floor(((t - 1) % DAY) / HOUR) === 12;
    const total = (t: number) => (atNoon(t) ? 0.38 : 0.2) * 6;
    const h = await scaleInHarness({
      ...quiet(6),
      shards: (t) => (t > change ? 5 : 6),
      cpu: (_node, t, count) => total(t) / count,
      memory: (_node, _t, count) => 1.2 / count,
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(change);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    await h.runUntil(change + 30 * MINUTE);
    const [actedOn] = await recordsOf(h, 'in', ['acted_on']);
    expect(actedOn.actedOn).toMatchObject({ shardsBefore: 6, shardsAfter: 5, verdict: 'pending' });
    expect(h.webhooks.cleared.map((event) => [event.direction, event.reason])).toEqual([
      ['in', 'acted_on'],
    ]);

    await h.runUntil(change + 4 * HOUR);
    const [judged] = await recordsOf(h, 'in', ['acted_on']);
    expect(judged.actedOn?.verdict).toBe('improved');
    expect(judged.actedOn?.after?.cpuAvg).toBeCloseTo(0.24, 2);
    expect(scaleRecommendationOutcomeOf(judged)).toMatchObject({
      kind: 'scale_in',
      verdict: 'improved',
      title: 'Removed 1 shard (6 to 5)',
      trigger: 'manual',
    });
    // The hours before the change were measured on six shards. Before the next noon
    // they still read as quiet, but no second shard is offered: the count just went down.
    await h.runUntil(FOURTEEN_DAYS + 11 * HOUR);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    expect(scaleIn?.blockers).toContain('recent_scale_in');
    // The first minute with five primaries.
    expect(scaleIn?.lastDecreaseAt).toBe(change + MINUTE);
    await h.runUntil(FOURTEEN_DAYS + 38 * HOUR);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    expect(h.webhooks.recommended).toHaveLength(1);
    expect((await evaluationOf(h)).scaleIn?.blockers).toContain('recent_scale_in');
  });

  it('judges a removal only on a minute in which every primary answered', async () => {
    const change = FOURTEEN_DAYS + HOUR;
    // Acted on in the first minute with four primaries; the after window ends three hours
    // after that minute.
    const due = change + MINUTE + 3 * HOUR;
    const total = 5 * 0.3;
    const h = await scaleInHarness({
      ...quiet(5),
      shards: (t) => (t > change ? 4 : 5),
      cpu: (_node, _t, count) => total / count,
      memory: (_node, _t, count) => total / count,
      down: (node, t) => node === 1 && t === due,
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(due);
    const [waiting] = await recordsOf(h, 'in', ['acted_on']);
    expect(waiting.actedOn?.verdict).toBe('pending');
    await h.runUntil(due + MINUTE);
    const [judged] = await recordsOf(h, 'in', ['acted_on']);
    expect(judged.actedOn?.verdict).toBe('improved');
  });

  it('clears an open scale-in recommendation within about 20 minutes of a lasting rise, and does not open it again', async () => {
    const rise = FOURTEEN_DAYS + HOUR;
    const h = await scaleInHarness({ ...quiet(5), cpu: (_node, t) => (t > rise ? 0.68 : 0.3) });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(rise);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    // The last 60 minutes average over 40% after 16 minutes at 68%.
    await h.runUntil(rise + 20 * MINUTE);
    const [cleared] = await recordsOf(h, 'in');
    expect(cleared).toMatchObject({ status: 'cleared', clearedReason: 'conditions_changed' });
    expect(cleared.closedAt).toBeLessThanOrEqual(rise + 20 * MINUTE);
    expect(h.webhooks.cleared.map((event) => [event.direction, event.reason])).toEqual([
      ['in', 'conditions_changed'],
    ]);
    expect(h.webhooks.cleared[0].message).toContain('no longer safe');
    await h.runUntil(rise + 3 * HOUR);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    expect(h.webhooks.cleared).toHaveLength(1);
    expect(h.webhooks.recommended).toHaveLength(1);
  });

  // A short burst does not clear an open recommendation: the last 60 minutes and the
  // complete hours both stay under the lines.
  it.each([
    [
      'a cluster average of 45% for the first minute of an hour',
      (_node: number, t: number) => (t === FOURTEEN_DAYS + HOUR ? 0.45 : 0.3),
    ],
    [
      'one primary at 65% for one minute',
      (node: number, t: number) => (node === 0 && t === FOURTEEN_DAYS + HOUR ? 0.65 : 0.3),
    ],
    [
      'one minute at 90%, four minutes into the hour',
      (_node: number, t: number) => (t === FOURTEEN_DAYS + HOUR + 4 * MINUTE ? 0.9 : 0.3),
    ],
  ])('keeps an open scale-in recommendation through %s', async (_name, cpu) => {
    const h = await scaleInHarness({ ...quiet(5), cpu });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + 3 * HOUR);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    expect(h.webhooks.cleared).toEqual([]);
  });

  it('keeps an open scale-in recommendation through a 2-minute job at 70% every hour', async () => {
    const h = await scaleInHarness({
      ...quiet(5),
      cpu: (_node, t) => (t > FOURTEEN_DAYS && t % HOUR < 2 * MINUTE ? 0.7 : 0.3),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + 12 * HOUR);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    expect(h.webhooks.cleared).toEqual([]);
  });

  it('does not open again for 14 days after the load cleared it', async () => {
    // 24 minutes at 75% across the top of an hour: each clock hour stays at 39%, but the
    // last 60 minutes reach 48%.
    const burst = FOURTEEN_DAYS + 2 * HOUR;
    const h = await scaleInHarness({
      ...quiet(5),
      cpu: (_node, t) => (t > burst - 12 * MINUTE && t <= burst + 12 * MINUTE ? 0.75 : 0.3),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(burst + 12 * MINUTE);
    const [cleared] = await recordsOf(h, 'in');
    expect(cleared).toMatchObject({ status: 'cleared', clearedReason: 'conditions_changed' });
    expect(cleared.clearedBlockers).toContain('load');
    const closedAt = cleared.closedAt as number;
    await h.runUntil(closedAt + 24 * HOUR + MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    expect(scaleIn?.blockers).toEqual(['recently_cleared']);
    expect(scaleIn?.reopensAt).toBe(closedAt + 14 * DAY);
    expect(h.webhooks.recommended).toHaveLength(1);
    expect(h.webhooks.cleared).toHaveLength(1);
  });

  it('opens and clears once, not every day, for a daily 40-minute job across the top of an hour', async () => {
    // 55% from 01:40 to 02:20 UTC every day: each clock hour stays at 38%, but the last
    // 60 minutes reach 47%.
    const h = await scaleInHarness({
      ...quiet(5),
      cpu: (_node, t) => {
        const since = (t - (2 * HOUR - 20 * MINUTE)) % DAY;
        return since > 0 && since <= 40 * MINUTE ? 0.55 : 0.3;
      },
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + 5 * DAY);
    const records = await recordsOf(h, 'in');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'cleared', clearedReason: 'conditions_changed' });
    expect(h.webhooks.recommended).toHaveLength(1);
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['conditions_changed']);
    const scaleIn = (await evaluationOf(h)).scaleIn;
    expect(scaleIn?.blockers).toContain('recently_cleared');
    expect(scaleIn?.reopensAt).toBe((records[0].closedAt as number) + 14 * DAY);
  });

  it('opens again 24 hours after the memory fit cleared it', async () => {
    const from = FOURTEEN_DAYS + HOUR;
    const until = from + 10 * MINUTE;
    const tight = (t: number) => t > from && t <= until;
    // For ten minutes one primary holds 4 GB of 10, which does not fit on the rest.
    const h = await scaleInHarness({
      ...quiet(5),
      memory: (node, t) => (node === 0 && tight(t) ? 0.4 : 0.3),
      maxmemory: (node, t) => (node === 0 && tight(t) ? 10_000_000_000 : 1_000_000_000),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(until);
    const [cleared] = await recordsOf(h, 'in');
    expect(cleared).toMatchObject({ status: 'cleared', clearedBlockers: ['memory_fit'] });
    const closedAt = cleared.closedAt as number;
    expect((await evaluationOf(h)).scaleIn?.reopensAt).toBe(closedAt + 24 * HOUR);
    await h.runUntil(closedAt + 24 * HOUR - MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    await h.runUntil(closedAt + 24 * HOUR + MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
  });

  it.each([
    ['4', 56 * MINUTE, false],
    ['48', 12 * MINUTE, true],
  ])(
    'clears from an hour with %s measured minutes at 70% only when 48 are measured',
    async (_count, downUntil, clears) => {
      const hour = FOURTEEN_DAYS + 3 * HOUR;
      // One primary does not answer from 20 minutes before the hour; then the rest of the
      // hour runs at 70%.
      const h = await scaleInHarness({
        ...quiet(5),
        cpu: (_node, t) => (t > hour + downUntil && t <= hour + HOUR ? 0.7 : 0.3),
        down: (node, t) => node === 0 && t > hour - 20 * MINUTE && t <= hour + downUntil,
      });
      await h.seedUntil(TICKED_FROM);
      await h.runUntil(hour + 2 * HOUR);
      expect(await recordsOf(h, 'in', ['open'])).toHaveLength(clears ? 0 : 1);
      expect(h.webhooks.cleared).toHaveLength(clears ? 1 : 0);
    },
  );

  it('clears once, and stays closed, when one primary moves across the memory-fit line each minute', async () => {
    const GB = 1_000_000_000;
    // 1.9 GB needs 2.85 GB on the rest and does not fit; 1.8 GB needs 2.7 GB and does.
    const h = await scaleInHarness({
      ...quiet(5),
      memory: (node, t) =>
        node === 0 ? (t > FOURTEEN_DAYS && Math.floor(t / MINUTE) % 2 === 0 ? 0.19 : 0.18) : 0.3,
      maxmemory: (node) => (node === 0 ? 10 * GB : GB),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + 2 * HOUR);
    expect(await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID })).toHaveLength(1);
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['conditions_changed']);
    expect(h.webhooks.recommended).toHaveLength(1);
  });

  it('clears an open scale-in recommendation at once when the data no longer fits', async () => {
    const grow = FOURTEEN_DAYS + HOUR;
    // One primary gets 10 GB of maxmemory and fills 4 GB of it; the rest have 0.7 GB free each.
    const h = await scaleInHarness({
      ...quiet(5),
      memory: (node, t) => (node === 0 && t > grow ? 0.4 : 0.3),
      maxmemory: (node, t) => (node === 0 && t > grow ? 10_000_000_000 : 1_000_000_000),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(grow);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    await h.runUntil(grow + 2 * MINUTE);
    expect((await evaluationOf(h)).scaleIn?.blockers).toContain('memory_fit');
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['conditions_changed']);
  });

  it('clears an open scale-in recommendation at once when an eviction policy appears', async () => {
    const change = FOURTEEN_DAYS + HOUR;
    const h = await scaleInHarness({
      ...quiet(5),
      policy: (t) => (t > change ? 'allkeys-lru' : 'noeviction'),
    });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(change);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    await h.runUntil(change + 2 * MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['conditions_changed']);
  });

  it('clears a snoozed scale-in recommendation when the load rises, without a webhook', async () => {
    const rise = FOURTEEN_DAYS + HOUR;
    const h = await scaleInHarness({ ...quiet(5), cpu: (_node, t) => (t > rise ? 0.68 : 0.3) });
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(rise);
    await h.service.snooze(CLUSTER_ID, 7, null, null);
    await h.runUntil(rise + 20 * MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    expect(h.webhooks.cleared).toEqual([]);
  });

  it('clears an open scale-in recommendation when scale out is recommended', async () => {
    // On memory storage scale in has no history, so nothing but scale out clears the
    // record: the rule that scale out wins is what is tested.
    const h = await scaleInHarness({ ...quiet(5), cpu: flat(0.75) }, { storageType: 'memory' });
    await openScaleIn(h);
    await h.runUntil(T0 + 3 * HOUR);
    const [cleared] = await recordsOf(h, 'in');
    expect(cleared.status).toBe('cleared');
    expect(h.webhooks.cleared.map((event) => [event.direction, event.reason])).toEqual([
      ['in', 'scale_out'],
    ]);
    const [out] = await recordsOf(h, 'out', ['open']);
    expect(out).toMatchObject({ direction: 'out', currentShards: 5 });
  });

  it('does not open again from a minute read before another monitor cleared it for safety', async () => {
    const h = await scaleInHarness(quiet(5));
    await h.seedUntil(TICKED_FROM);
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    const save = h.storage.saveScaleEvaluation.bind(h.storage);
    let once = true;
    jest.spyOn(h.storage, 'saveScaleEvaluation').mockImplementation(async (evaluation) => {
      if (once) {
        once = false;
        // Another monitor clears the record for the load, at a later minute, between this
        // monitor's read of the minute and its write.
        const [open] = await recordsOf(h, 'in', ['open']);
        await h.storage.updateScaleRecommendation({
          ...open,
          status: 'cleared',
          closedAt: h.now() + MINUTE,
          updatedAt: h.now() + MINUTE,
          clearedReason: 'conditions_changed',
          clearedBlockers: ['load'],
        });
      }
      return save(evaluation);
    });
    await h.runUntil(FOURTEEN_DAYS + HOUR + MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    expect(await recordsOf(h, 'in')).toHaveLength(1);
  });

  it('clears a scale-in record on a held minute when scale in is turned off', async () => {
    const h = await scaleInHarness(quiet(5), {
      storageType: 'memory',
      slotStats: 'on',
      settling: () => true,
    });
    await openScaleIn(h);
    await h.runUntil(T0 + 2 * MINUTE);
    await h.service.updateSettings(CLUSTER_ID, {
      ...(await h.service.getSettings(CLUSTER_ID)),
      scaleIn: false,
    });
    await h.runUntil(T0 + 3 * MINUTE);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
    expect(h.webhooks.cleared.map((event) => [event.reason, event.message])).toEqual([
      ['disabled', expect.stringContaining('scale in was turned off')],
    ]);
  });

  it('says the whole feature was turned off when it was, and scale in when only it was', async () => {
    for (const [off, text] of [
      [{ enabled: false }, 'scaling recommendations were turned off'],
      [{ scaleIn: false }, 'scale in was turned off'],
    ] as const) {
      const h = await scaleInHarness(quiet(5), { storageType: 'memory' });
      await openScaleIn(h);
      await h.runUntil(T0 + 2 * MINUTE);
      await h.service.updateSettings(CLUSTER_ID, {
        ...(await h.service.getSettings(CLUSTER_ID)),
        ...off,
      });
      expect(h.webhooks.cleared.map((event) => [event.reason, event.message])).toEqual([
        ['disabled', expect.stringContaining(text)],
      ]);
      jest.restoreAllMocks();
    }
  });

  it('needs a retention window of 15 days, for 14 complete days and the part of today', async () => {
    for (const [days, short] of [
      [14, true],
      [15, false],
    ] as const) {
      const h = await scaleInHarness(quiet(5), { retentionDays: days });
      await h.runUntil(T0 + 5 * MINUTE);
      const blockers = (await evaluationOf(h)).scaleIn?.blockers;
      if (short) expect(blockers).toContain('short_retention');
      else expect(blockers).not.toContain('short_retention');
      jest.restoreAllMocks();
    }
  });

  it('says scale in cannot be evaluated when the retention window is under 14 days', async () => {
    const h = await scaleInHarness(quiet(5), { retentionDays: 7 });
    const read = jest.spyOn(h.storage, 'getClusterNodeLoadSamples');
    await h.runUntil(T0 + 3 * HOUR);
    expect((await evaluationOf(h)).scaleIn).toMatchObject({
      recommended: false,
      blockers: ['short_retention'],
      retentionDays: 7,
      readyInMs: null,
    });
    // Only the scale-out window is read, never the 14 days.
    expect(read.mock.calls.every(([query]) => query.to - query.from <= 2 * HOUR)).toBe(true);
  });

  it('says on memory storage that scale in cannot be evaluated', async () => {
    const h = await scaleInHarness(quiet(5), { storageType: 'memory' });
    await h.runUntil(T0 + 3 * HOUR);
    expect((await evaluationOf(h)).scaleIn).toMatchObject({
      recommended: false,
      blockers: ['memory_storage'],
      readyInMs: null,
    });
  });
});
