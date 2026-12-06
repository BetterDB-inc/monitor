import type { ScaleDirection, ScaleRecommendationStatus } from '@betterdb/shared';
import { scaleRecommendationOutcomeOf } from '../../outcomes/sources/scale-recommendation-outcome.mapper';
import { scaleRecommendationInboxItem } from '../../actions/inbox-sources';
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

afterEach(() => jest.restoreAllMocks());

describe('scale in scenarios', () => {
  it('recommends one shard fewer after 14 quiet days, and not before', async () => {
    const h = await scaleInHarness(quiet(5));
    // The first of the 14 days has no data yet.
    await h.runUntil(FOURTEEN_DAYS - DAY);
    expect((await evaluationOf(h)).scaleIn?.blockers).toEqual(['history']);
    expect(await recordsOf(h, 'in')).toEqual([]);

    await h.runUntil(FOURTEEN_DAYS);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('ok');
    expect(evaluation.scaleIn).toMatchObject({
      recommended: true,
      blockers: [],
      targetShards: 4,
      floor: 3,
      daysWithoutData: 0,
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
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    expect((await evaluationOf(h)).scaleIn?.blockers).toEqual(['eviction_policy']);
    expect(await recordsOf(h, 'in')).toEqual([]);
  });

  it('recommends nothing at the floor of 3 shards', async () => {
    const h = await scaleInHarness(quiet(3));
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
    await h.runUntil(FOURTEEN_DAYS + HOUR);
    expect((await evaluationOf(h)).scaleIn).toBeNull();
    expect(await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID })).toEqual([]);
    expect(h.webhooks.recommended).toEqual([]);
  });

  it('marks it acted on when the shard count drops while open, and judges the load after', async () => {
    const change = FOURTEEN_DAYS + HOUR;
    const total = 5 * 0.3;
    const h = await scaleInHarness({
      ...quiet(5),
      shards: (t) => (t > change ? 4 : 5),
      cpu: (_node, _t, count) => total / count,
      memory: (_node, _t, count) => total / count,
    });
    await h.runUntil(change);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    await h.runUntil(change + 30 * MINUTE);
    const [actedOn] = await recordsOf(h, 'in', ['acted_on']);
    expect(actedOn.actedOn).toMatchObject({ shardsBefore: 5, shardsAfter: 4, verdict: 'pending' });
    expect(h.webhooks.cleared.map((event) => [event.direction, event.reason])).toEqual([
      ['in', 'acted_on'],
    ]);

    await h.runUntil(change + 4 * HOUR);
    const [judged] = await recordsOf(h, 'in', ['acted_on']);
    expect(judged.actedOn?.verdict).toBe('improved');
    expect(judged.actedOn?.after?.cpuAvg).toBeCloseTo(0.375, 2);
    expect(scaleRecommendationOutcomeOf(judged)).toMatchObject({
      kind: 'scale_in',
      verdict: 'improved',
      title: 'Removed 1 shard (5 to 4)',
      trigger: 'manual',
    });
    // 37.5% over 4 shards would reach 50% over 3: no second shard is offered.
    expect((await evaluationOf(h)).scaleIn?.blockers).toEqual(['projection']);
    expect(await recordsOf(h, 'in', ['open'])).toEqual([]);
  });

  it('clears an open scale-in recommendation when scale out is recommended', async () => {
    const rise = FOURTEEN_DAYS + HOUR;
    const h = await scaleInHarness({
      ...quiet(5),
      cpu: (_node, t) => (t > rise ? 0.75 : 0.3),
    });
    await h.runUntil(rise);
    expect(await recordsOf(h, 'in', ['open'])).toHaveLength(1);
    await h.runUntil(rise + 3 * HOUR);
    const [cleared] = await recordsOf(h, 'in');
    expect(cleared.status).toBe('cleared');
    expect(h.webhooks.cleared.map((event) => [event.direction, event.reason])).toEqual([
      ['in', 'scale_out'],
    ]);
    const [out] = await recordsOf(h, 'out', ['open']);
    expect(out).toMatchObject({ direction: 'out', currentShards: 5 });
    expect(h.webhooks.recommended.map((event) => event.direction)).toEqual(['in', 'out']);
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
