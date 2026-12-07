import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import { ScaleRecommendationService } from '../scale-recommendation.service';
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
  type ModelCluster,
} from './scale-model';

// The scenarios S1 to S18 of the scaling recommendation, on a modelled cluster, through
// the real collector, evaluator, lifetime, memory storage and webhook calls of the
// service's tick.

const busy = (value: number): ModelCluster => ({
  shards: shards(3),
  cpu: flat(value),
  memory: flat(0.3),
  policy: 'allkeys-lru',
  server: 'valkey-9.1',
  ioThreads: false,
});

async function evaluationOf(h: Awaited<ReturnType<typeof harness>>) {
  const evaluation = await h.storage.getScaleEvaluation(CLUSTER_ID);
  if (!evaluation) throw new Error('no evaluation stored');
  return evaluation;
}

async function openOf(h: Awaited<ReturnType<typeof harness>>) {
  const [open] = await h.storage.listScaleRecommendations({
    clusterId: CLUSTER_ID,
    statuses: ['open'],
  });
  return open ?? null;
}

afterEach(() => jest.restoreAllMocks());

describe('scaling recommendation scenarios', () => {
  it('S1: every shard at 75% CPU for 3 hours is recommended on the CPU rule', async () => {
    const h = await harness(busy(0.75));
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('recommended');
    expect(evaluation.rules).toEqual(['cpu']);
    // ceil(3 x 0.75 / 0.5) = 5
    expect(evaluation.targetShards).toBe(5);
    expect(evaluation.cpu.avg).toBeCloseTo(0.75, 5);
    expect(evaluation.projection?.cpuAvgAfter).toBeCloseTo(0.45, 5);
    expect(evaluation.notes).toContain('hot_key_unchecked');
    const open = await openOf(h);
    expect(open).toMatchObject({ currentShards: 3, targetShards: 5, rules: ['cpu'] });
    expect(h.webhooks.recommended).toHaveLength(1);
    expect(h.webhooks.recommended[0]).toMatchObject({
      currentShards: 3,
      targetShards: 5,
      rules: ['cpu'],
      connectionId: CLUSTER_ID,
    });
    expect(h.webhooks.recommended[0].message).toContain('Add 2 shards (3 to 5)');
  });

  it('S2: 75% for 40 minutes, then 30%, recommends nothing', async () => {
    const h = await harness({
      ...busy(0),
      cpu: (_node, t) => (t <= T0 + 40 * MINUTE ? 0.75 : 0.3),
    });
    await h.runUntil(T0 + 4 * HOUR);
    expect((await evaluationOf(h)).state).toBe('ok');
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.recommended).toHaveLength(0);
  });

  it('S3: a daily one-hour peak at 90% recommends nothing', async () => {
    const h = await harness({
      ...busy(0),
      cpu: (_node, t) => ((t - T0) % DAY < HOUR ? 0.9 : 0.35),
    });
    await h.runUntil(T0 + DAY + 3 * HOUR);
    expect(await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID })).toEqual([]);
    expect(h.webhooks.recommended).toHaveLength(0);
  });

  const uneven: ModelCluster = {
    shards: shards(4),
    cpu: (node) => (node === 0 ? 0.85 : 0.45),
    memory: flat(0.3),
    policy: 'allkeys-lru',
    server: 'valkey-9.1',
    ioThreads: false,
  };

  it('S4: one shard at 85% and the rest at 45%, with a slot move plan, is rebalance first', async () => {
    const h = await harness(uneven, { slotStats: 'on' });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.cpu.fired).toBe(true);
    expect(evaluation.cpu.viaMaxOnly).toBe(true);
    expect(evaluation.state).toBe('rebalance_first');
    expect(evaluation.rebalanceShardId).toBe('node-00');
    expect(await openOf(h)).toBeNull();
  });

  it('S5: the same on a managed service is recommended, with the uneven load note', async () => {
    const h = await harness(uneven, { slotStats: 'on', managed: true });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('recommended');
    expect(evaluation.notes).toContain('uneven_load');
    expect(evaluation.notes).not.toContain('hot_key_unchecked');
  });

  const hotKeys: ModelCluster = {
    ...busy(0.75),
    hotSlotShare: () => 0.8,
  };

  it('S6: one slot carrying most of the CPU of each hot shard is key level', async () => {
    const h = await harness(hotKeys, { slotStats: 'on' });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('key_level');
    expect(evaluation.keyLevel?.nodeIds).toEqual(['node-00', 'node-01', 'node-02']);
    expect(evaluation.keyLevel?.slots).toEqual([0, 5461, 10922]);
    expect(await openOf(h)).toBeNull();
  });

  it('S7: the same with slot stats off is recommended, with the could-not-check note', async () => {
    const h = await harness(hotKeys, { slotStats: 'off' });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('recommended');
    expect(evaluation.notes).toEqual(
      expect.arrayContaining(['hot_key_unchecked', 'slot_stats_off']),
    );
  });

  it('S8: I/O threads on before Valkey 9.1 does not run the CPU rule, and says why', async () => {
    const h = await harness({ ...busy(0.3), server: 'valkey-9.0', ioThreads: true });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.cpu).toMatchObject({ ran: false, notRunReason: 'io_threads', fired: false });
    expect(evaluation.primaries.every((primary) => primary.cpuSource === 'none')).toBe(true);
    expect(evaluation.notes).toContain('cpu_left_out');
    expect(evaluation.state).toBe('ok');
  });

  it('S8, on Valkey 9.1: the active time keeps the CPU rule running with I/O threads on', async () => {
    const h = await harness({ ...busy(0.75), ioThreads: true });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.primaries[0].cpuSource).toBe('active_time');
    expect(evaluation.state).toBe('recommended');
  });

  it('S9: noeviction with memory at 72% for 3 hours is recommended on the memory rule', async () => {
    const h = await harness({ ...busy(0.2), policy: 'noeviction', memory: flat(0.72) });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('recommended');
    expect(evaluation.rules).toEqual(['memory']);
    // ceil(3 x 0.72 / 0.5) = 5
    expect(evaluation.targetShards).toBe(5);
  });

  it('S10: noeviction at 55% and growing to the limit in 5 days is recommended on the forecast', async () => {
    const now = T0 + 2 * DAY;
    // 9% a day: 55% at the end, 100% five days later.
    const h = await harness({
      ...busy(0.2),
      policy: 'noeviction',
      memory: (_node, t) => 0.55 - (0.09 * (now - t)) / DAY,
    });
    await h.runUntil(now);
    const evaluation = await evaluationOf(h);
    expect(evaluation.memory.fired).toBe(false);
    expect(evaluation.memory.forecast?.fired).toBe(true);
    expect(evaluation.memory.forecast?.reachesLimitAt).toBeGreaterThan(now + 4.9 * DAY);
    expect(evaluation.memory.forecast?.reachesLimitAt).toBeLessThan(now + 5.1 * DAY);
    expect(evaluation.state).toBe('recommended');
    expect(evaluation.rules).toEqual(['memory_forecast']);
    // 7 days ahead the line is at 118%: ceil(3 x 1.18 / 0.5) = 8, capped at 6.
    expect(evaluation.uncappedTarget).toBe(8);
    expect(evaluation.targetShards).toBe(6);
  });

  it('S11: allkeys-lru at 100% memory recommends nothing and shows the eviction rate', async () => {
    const h = await harness({ ...busy(0.2), memory: flat(1), evictionsPerSec: 120 });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.state).toBe('ok');
    expect(evaluation.memory).toMatchObject({ applies: false, leftOutReason: 'eviction_policy' });
    expect(evaluation.context?.evictedPerSec).toBeCloseTo(360, 0);
  });

  it('S12: a primary down for 20 minutes of the window is still evaluated on the covered part', async () => {
    const end = T0 + 3 * HOUR;
    const h = await harness({
      ...busy(0.75),
      down: (node, t) => node === 1 && t > end - 60 * MINUTE && t <= end - 40 * MINUTE,
    });
    await h.runUntil(end);
    const evaluation = await evaluationOf(h);
    expect(evaluation.coverage).toBeCloseTo(100 / 120, 5);
    expect(evaluation.state).toBe('recommended');
  });

  it('S12: a primary down for 30 minutes of the window drops coverage under 80% and gives collecting', async () => {
    const end = T0 + 3 * HOUR;
    const h = await harness({
      ...busy(0.75),
      down: (node, t) => node === 1 && t > end - 60 * MINUTE && t <= end - 30 * MINUTE,
    });
    await h.runUntil(end);
    const evaluation = await evaluationOf(h);
    expect(evaluation.coverage).toBeCloseTo(90 / 120, 5);
    expect(evaluation.state).toBe('collecting');
    expect(evaluation.readyInMs).toBe(6 * MINUTE);
  });

  it('S13: a restart on memory storage collects again, with a time, then gives the earlier result', async () => {
    const first = await harness(busy(0.75));
    await first.runUntil(T0 + 3 * HOUR);
    expect((await evaluationOf(first)).state).toBe('recommended');
    jest.restoreAllMocks();

    const restart = T0 + 3 * HOUR;
    const h = await harness(busy(0.75), { start: restart });
    await h.runUntil(restart + MINUTE);
    const collecting = await evaluationOf(h);
    expect(collecting.state).toBe('collecting');
    expect(collecting.readyInMs).toBe(95 * MINUTE);
    await h.runUntil(restart + 100 * MINUTE);
    expect((await evaluationOf(h)).state).toBe('recommended');
  });

  it('S14: an open recommendation stays open when the load drops for 23 hours and rises again', async () => {
    const drop = T0 + 3 * HOUR;
    const rise = drop + 23 * HOUR;
    const h = await harness({
      ...busy(0),
      cpu: (_node, t) => (t > drop && t <= rise ? 0.3 : 0.75),
    });
    await h.runUntil(drop);
    const opened = await openOf(h);
    expect(opened).not.toBeNull();
    await h.runUntil(rise + 3 * HOUR);
    const open = await openOf(h);
    expect(open?.id).toBe(opened?.id);
    expect(h.webhooks.cleared).toHaveLength(0);
    expect(h.webhooks.recommended).toHaveLength(1);
  });

  it('S15: an open recommendation clears after the load drops for 25 hours', async () => {
    const drop = T0 + 3 * HOUR;
    const h = await harness({ ...busy(0), cpu: (_node, t) => (t > drop ? 0.3 : 0.75) });
    await h.runUntil(drop + 25 * HOUR);
    expect(await openOf(h)).toBeNull();
    const [cleared] = await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID });
    expect(cleared.status).toBe('cleared');
    expect(h.webhooks.cleared).toHaveLength(1);
    expect(h.webhooks.cleared[0].reason).toBe('cleared');
    expect(scaleRecommendationInboxItem(cleared, h.now())?.open).toBe(false);
  });

  it('S16: a snoozed recommendation at target 5 ends its snooze and sends a webhook at 6', async () => {
    const rise = T0 + 4 * HOUR;
    const h = await harness({ ...busy(0), cpu: (_node, t) => (t > rise ? 0.95 : 0.75) });
    await h.runUntil(T0 + 3 * HOUR);
    const snoozed = await h.service.snooze(CLUSTER_ID, 7, 'Planned for next sprint', null);
    expect(snoozed.snooze?.target).toBe(5);
    expect(scaleRecommendationInboxItem(snoozed, h.now())).toBeNull();
    await h.runUntil(rise + 3 * HOUR);
    const open = await openOf(h);
    expect(open?.targetShards).toBe(6);
    expect(open?.snooze).toBeNull();
    expect(open?.targetHistory.map((change) => change.to)).toEqual([5, 6]);
    expect(h.webhooks.recommended.map((event) => event.targetShards)).toEqual([5, 6]);
  });

  it('S16: a snoozed recommendation whose target does not rise sends nothing and stays out of the inbox', async () => {
    const drop = T0 + 4 * HOUR;
    const h = await harness({ ...busy(0), cpu: (_node, t) => (t > drop ? 0.3 : 0.75) });
    await h.runUntil(T0 + 3 * HOUR);
    await h.service.snooze(CLUSTER_ID, 30, null, null);
    await h.runUntil(drop + 25 * HOUR);
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.cleared).toHaveLength(0);
  });

  it('S17: the shard count going 3 to 5 while open, with the load falling, is acted on and improved', async () => {
    const change = T0 + 3 * HOUR;
    const total = 3 * 0.75;
    const h = await harness({
      ...busy(0),
      shards: (t) => (t > change ? 5 : 3),
      cpu: (_node, _t, count) => total / count,
    });
    await h.runUntil(change);
    expect(await openOf(h)).not.toBeNull();
    await h.runUntil(change + 30 * MINUTE);
    const [actedOn] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(actedOn.actedOn).toMatchObject({ shardsBefore: 3, shardsAfter: 5, verdict: 'pending' });
    expect(actedOn.actedOn?.before.cpuAvg).toBeCloseTo(0.75, 2);
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['acted_on']);
    expect(scaleRecommendationOutcomeOf(actedOn)?.verdict).toBe('pending');

    await h.runUntil(change + 4 * HOUR);
    const [judged] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(judged.actedOn?.verdict).toBe('improved');
    expect(judged.actedOn?.after?.cpuAvg).toBeCloseTo(0.45, 2);
    const outcome = scaleRecommendationOutcomeOf(judged);
    expect(outcome).toMatchObject({
      source: 'scale_recommendation',
      kind: 'scale_out',
      verdict: 'improved',
      title: 'Added 2 shards (3 to 5)',
      trigger: 'manual',
    });
    expect(outcome?.detail).toContain('Recommended by BetterDB and made outside it.');
    expect(outcome?.metric?.measured).toBeCloseTo(0.45, 2);
    // No new recommendation opens: the load after the change is under the line.
    expect(await openOf(h)).toBeNull();
  });

  it('S18: a load that needs more than double caps the target at 2N and keeps the uncapped number', async () => {
    const h = await harness(busy(0.95));
    await h.service.updateSettings(CLUSTER_ID, {
      ...(await h.service.getSettings(CLUSTER_ID)),
      targetPercent: 30,
    });
    await h.runUntil(T0 + 3 * HOUR);
    const evaluation = await evaluationOf(h);
    // ceil(3 x 0.95 / 0.3) = 10, capped at 6.
    expect(evaluation.uncappedTarget).toBe(10);
    expect(evaluation.targetShards).toBe(6);
    expect(evaluation.notes).toContain('cap_applied');
    expect(h.webhooks.recommended[0].message).toContain('needs 10 shards, more than double');
  });
});

describe('the lifetime when the monitor or the cluster misbehaves', () => {
  it('keeps the shard count while a primary is flagged fail, and records no change when it is back', async () => {
    const failFrom = T0 + 3 * HOUR;
    const failTo = failFrom + 10 * MINUTE;
    const h = await harness({
      ...busy(0.75),
      failed: (node, t) => node === 1 && t > failFrom && t <= failTo,
    });
    await h.runUntil(failFrom);
    const opened = await openOf(h);
    expect(opened).toMatchObject({ currentShards: 3 });
    await h.runUntil(failTo + HOUR);
    const open = await openOf(h);
    expect(open).toMatchObject({ id: opened?.id, status: 'open', currentShards: 3 });
    expect(
      await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID, statuses: ['acted_on'] }),
    ).toEqual([]);
    expect(h.webhooks.cleared).toEqual([]);
    expect(h.webhooks.recommended).toHaveLength(1);
    expect(scaleRecommendationOutcomeOf(open!)).toBeNull();
  });

  it('does not count a day the monitor was down toward the clear, and keeps the snooze', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const first = await harness(busy(0.75), { storage });
    await first.runUntil(T0 + 3 * HOUR);
    const snoozed = await first.service.snooze(CLUSTER_ID, 30, 'planned', null);
    jest.restoreAllMocks();

    const restart = T0 + 3 * HOUR + 25 * HOUR;
    const h = await harness(busy(0.75), { storage, start: restart });
    await h.runUntil(restart + 3 * HOUR);
    const open = await openOf(h);
    expect(open).toMatchObject({ id: snoozed.id, status: 'open' });
    expect(open?.snooze?.note).toBe('planned');
    expect(h.webhooks.recommended).toEqual([]);
    expect(h.webhooks.cleared).toEqual([]);
  });

  it('does not count minutes with a primary that does not answer toward the clear', async () => {
    const from = T0 + 3 * HOUR;
    const h = await harness({ ...busy(0.75), down: (node, t) => node === 1 && t > from });
    await h.runUntil(from);
    const opened = await openOf(h);
    await h.runUntil(from + 26 * HOUR);
    expect((await openOf(h))?.id).toBe(opened?.id);
    expect(h.webhooks.cleared).toEqual([]);
  });

  it('clears a recommendation 24 measured hours after the state turned key level, with the load still high', async () => {
    const statsOn = T0 + 3 * HOUR;
    const h = await harness({ ...busy(0.75), hotSlotShare: () => 0.8 }, { slotStatsFrom: statsOn });
    await h.runUntil(statsOn);
    expect(await openOf(h)).not.toBeNull();
    await h.runUntil(statsOn + 23 * HOUR);
    expect((await evaluationOf(h)).state).toBe('key_level');
    expect(await openOf(h)).not.toBeNull();
    await h.runUntil(statsOn + 25 * HOUR);
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['cleared']);
  });

  it('sends one webhook per change when two monitors share the storage', async () => {
    const rise = T0 + 4 * HOUR;
    const h = await harness({ ...busy(0), cpu: (_node, t) => (t > rise ? 0.95 : 0.75) });
    h.addMonitor();
    await h.runUntil(rise + 3 * HOUR);
    expect(h.webhooks.recommended.map((event) => event.targetShards)).toEqual([5, 6]);
    const records = await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID });
    expect(records).toHaveLength(1);
    expect(records[0].targetHistory.map((change) => change.to)).toEqual([5, 6]);
  });
});

describe('a minute the per-slot or placement facts cannot be read', () => {
  afterEach(() => {
    ScaleRecommendationService.CALL_TIMEOUT_MS = 5_000;
  });

  it('holds a key-level record: no reset of its 23 quiet hours, and it clears on time', async () => {
    const statsOn = T0 + 3 * HOUR;
    const settlingAt = statsOn + 23 * HOUR + MINUTE;
    const h = await harness(
      { ...busy(0.75), hotSlotShare: () => 0.8 },
      { slotStatsFrom: statsOn, settling: (t) => t === settlingAt },
    );
    await h.runUntil(statsOn + 23 * HOUR);
    const before = await openOf(h);
    expect((await evaluationOf(h)).state).toBe('key_level');
    await h.runUntil(settlingAt);
    const held = await openOf(h);
    expect(held?.quietMs).toBe(before?.quietMs);
    expect((await evaluationOf(h)).state).toBe('key_level');
    expect(h.webhooks.recommended).toHaveLength(1);
    await h.runUntil(statsOn + 25 * HOUR);
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['cleared']);
  });

  it('does not open a recommendation or send a webhook while the shard load settles', async () => {
    const settlingAt = T0 + 4 * HOUR + MINUTE;
    const h = await harness(
      { ...busy(0.75), hotSlotShare: () => 0.8 },
      { slotStats: 'on', settling: (t) => t === settlingAt },
    );
    await h.runUntil(T0 + 4 * HOUR);
    expect((await evaluationOf(h)).state).toBe('key_level');
    await h.runUntil(settlingAt);
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.recommended).toEqual([]);
    expect((await evaluationOf(h)).state).toBe('key_level');
  });

  it('holds when the placement policy read does not answer in time', async () => {
    ScaleRecommendationService.CALL_TIMEOUT_MS = 20;
    const hangAt = T0 + 4 * HOUR + MINUTE;
    const h = await harness(
      { ...busy(0.75), hotSlotShare: () => 0.8 },
      { slotStats: 'on', policyHangs: (t) => t === hangAt },
    );
    await h.runUntil(hangAt);
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.recommended).toEqual([]);
    expect((await evaluationOf(h)).evaluatedAt).toBe(hangAt - MINUTE);
  });

  it('reads the shard load once a tick, for both checks', async () => {
    const h = await harness(
      { ...busy(0), shards: shards(4), cpu: (node) => (node === 0 ? 0.85 : 0.45) },
      { slotStats: 'on' },
    );
    await h.runUntil(T0 + 3 * HOUR);
    const latest = jest.spyOn(h.shardLoad, 'getLatest');
    const slots = jest.spyOn(h.shardLoad, 'getSlots');
    await h.runUntil(T0 + 3 * HOUR + MINUTE);
    expect((await evaluationOf(h)).state).toBe('rebalance_first');
    expect(latest).toHaveBeenCalledTimes(1);
    // Once for each of the 4 primaries, at the same moment as the sample.
    expect(slots).toHaveBeenCalledTimes(4);
  });
});

describe('the lifetime against a disable and a lost write', () => {
  it('does not open a recommendation that a disable landed on during the tick', async () => {
    const h = await harness(busy(0.75));
    await h.runUntil(T0 + 3 * HOUR - 2 * MINUTE);
    const records = await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID });
    for (const record of records) {
      await h.storage.updateScaleRecommendation({ ...record, status: 'cleared', closedAt: 1 });
    }
    const save = h.storage.saveScaleEvaluation.bind(h.storage);
    let once = true;
    jest.spyOn(h.storage, 'saveScaleEvaluation').mockImplementation(async (evaluation) => {
      if (once) {
        once = false;
        await h.service.updateSettings(CLUSTER_ID, {
          ...(await h.service.getSettings(CLUSTER_ID)),
          enabled: false,
        });
      }
      return save(evaluation);
    });
    // The one tick the disable lands in.
    await h.runUntil(T0 + 3 * HOUR - MINUTE);
    expect(await openOf(h)).toBeNull();
    expect(h.webhooks.recommended).toHaveLength(1);
  });

  it('saves the settings and answers without a conflict when the record write keeps losing', async () => {
    const h = await harness(busy(0.75));
    await h.runUntil(T0 + 3 * HOUR);
    jest.spyOn(h.storage, 'updateScaleRecommendation').mockResolvedValue(false);
    const settings = { ...(await h.service.getSettings(CLUSTER_ID)), windowMinutes: 180 };
    await expect(h.service.updateSettings(CLUSTER_ID, settings)).resolves.toEqual(settings);
    expect((await h.storage.getScaleRecommendationSettings(CLUSTER_ID))?.settings).toEqual(
      settings,
    );
  });

  it('does not sample a primary flagged fail even when its INFO answers', async () => {
    const failAt = T0 + 3 * HOUR;
    const h = await harness({ ...busy(0.75), failed: (node, t) => node === 1 && t === failAt });
    await h.runUntil(failAt);
    const rows = await h.storage.getClusterNodeLoadSamples({
      clusterId: CLUSTER_ID,
      from: failAt,
      to: failAt,
    });
    expect(rows.map((row) => row.nodeId)).toEqual(['node-00', 'node-02']);
    expect((await evaluationOf(h)).latestMinuteMeasured).toBe(false);
  });
});

describe('a held minute still follows the shard count, and a hold does not last', () => {
  afterEach(() => {
    ScaleRecommendationService.CALL_TIMEOUT_MS = 5_000;
  });

  const scaledAt = T0 + 4 * HOUR;
  const scaled: ModelCluster = {
    ...busy(0),
    shards: (t) => (t < scaledAt ? 3 : 4),
    cpu: (_node, _t, count) => (3 * 0.75) / count,
  };

  it('marks a recommendation acted on in the first minute with 4 primaries, during a 3-hour slot migration', async () => {
    const h = await harness(scaled, {
      slotStats: 'on',
      settling: (t) => t >= scaledAt && t < scaledAt + 3 * HOUR,
    });
    await h.runUntil(scaledAt - MINUTE);
    expect(await openOf(h)).not.toBeNull();
    await h.runUntil(scaledAt);
    const [actedOn] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(actedOn.actedOn).toMatchObject({ at: scaledAt, shardsBefore: 3, shardsAfter: 4 });
    expect(actedOn.actedOn?.before.cpuAvg).toBeCloseTo(0.75, 5);
    expect(h.webhooks.cleared.map((event) => event.reason)).toEqual(['acted_on']);
    await h.runUntil(scaledAt + 7 * HOUR);
    const [judged] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(judged.actedOn?.verdict).toBe('improved');
  });

  it('judges the change under a hold that does not end', async () => {
    let holdFrom = Infinity;
    const h = await harness(scaled, { slotStats: 'on', settling: (t) => t >= holdFrom });
    await h.runUntil(scaledAt + 5 * MINUTE);
    holdFrom = h.now();
    await h.runUntil(scaledAt + 6 * HOUR);
    const [record] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(record.actedOn?.verdict).not.toBe('pending');
  });

  it('removes a snooze that ran out during a hold', async () => {
    const h = await harness(busy(0.75), { slotStats: 'on' });
    await h.runUntil(T0 + 3 * HOUR);
    const holdFrom = h.now();
    await h.service.snooze(CLUSTER_ID, 7, null, null);
    const [open] = await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID });
    await h.storage.updateScaleRecommendation({
      ...open,
      snooze: { ...(open.snooze as NonNullable<typeof open.snooze>), until: holdFrom + 2 * MINUTE },
    });
    const held = await harness(busy(0.75), {
      slotStats: 'on',
      storage: h.storage,
      start: holdFrom,
      settling: () => true,
    });
    await held.runUntil(holdFrom + 5 * MINUTE);
    expect((await openOf(held))?.snooze).toBeNull();
    expect((await evaluationOf(held)).evaluatedAt).toBe(holdFrom);
  });

  it('holds the first minutes after a restart before the shard load has a sample', async () => {
    const model = { ...busy(0.75), hotSlotShare: () => 0.8 };
    const first = await harness(model, { slotStats: 'on' });
    await first.runUntil(T0 + 4 * HOUR);
    expect((await evaluationOf(first)).state).toBe('key_level');
    jest.restoreAllMocks();
    for (const usage of [true, null]) {
      const restart = await harness(model, {
        slotStats: 'on',
        storage: first.storage,
        start: T0 + 4 * HOUR,
      });
      jest.spyOn(restart.shardLoad, 'getLatest').mockReturnValue(null);
      jest
        .spyOn(restart.shardLoad as { reportsUsage: () => boolean | null }, 'reportsUsage')
        .mockReturnValue(usage);
      await restart.runUntil(T0 + 4 * HOUR + 3 * MINUTE);
      expect(await openOf(restart)).toBeNull();
      expect(restart.webhooks.recommended).toEqual([]);
      expect((await evaluationOf(restart)).evaluatedAt).toBe(T0 + 4 * HOUR);
      jest.restoreAllMocks();
    }
  });

  it('stops holding after 10 minutes and recommends with the could-not-check note', async () => {
    const model = busy(0.3);
    const h = await harness(model, { slotStats: 'on' });
    await h.runUntil(T0 + 3 * HOUR);
    jest.spyOn(h.shardLoad, 'getLatest').mockReturnValue(null);
    jest
      .spyOn(h.shardLoad as { reportsUsage: () => boolean | null }, 'reportsUsage')
      .mockReturnValue(null);
    model.cpu = flat(0.9);
    await h.runUntil(T0 + 30 * HOUR);
    const evaluation = await evaluationOf(h);
    expect(evaluation.evaluatedAt).toBe(T0 + 30 * HOUR);
    expect(evaluation.state).toBe('recommended');
    expect(evaluation.notes).toContain('hot_key_unchecked');
  });

  it('stops holding after 10 minutes of placement reads that do not answer', async () => {
    ScaleRecommendationService.CALL_TIMEOUT_MS = 20;
    const hangFrom = T0 + 4 * HOUR + MINUTE;
    const h = await harness(
      { ...busy(0.75), hotSlotShare: () => 0.8 },
      { slotStats: 'on', policyHangs: (t) => t >= hangFrom },
    );
    await h.runUntil(hangFrom + 5 * MINUTE);
    expect((await evaluationOf(h)).evaluatedAt).toBe(hangFrom - MINUTE);
    await h.runUntil(hangFrom + 15 * MINUTE);
    expect((await evaluationOf(h)).evaluatedAt).toBe(hangFrom + 15 * MINUTE);
  });

  it('does not let a settings evaluation that started earlier restart a hold that a later tick ended', async () => {
    const start = T0 + 3 * HOUR;
    let settlingFrom = start;
    let settlingTo = start + MINUTE;
    const h = await harness(
      { ...busy(0.75), hotSlotShare: () => 0.8 },
      { slotStats: 'on', settling: (t) => t >= settlingFrom && t < settlingTo },
    );
    await h.runUntil(start - MINUTE);
    // A settings update reads the samples while the shard load settles, and waits.
    const read = h.storage.getClusterNodeLoadSamples.bind(h.storage);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    jest.spyOn(h.storage, 'getClusterNodeLoadSamples').mockImplementationOnce(async (query) => {
      await gate;
      return read(query);
    });
    const settings = await h.service.getSettings(CLUSTER_ID);
    const late = h.service.updateSettings(CLUSTER_ID, { ...settings, windowMinutes: 120 });
    // The tick of the next minute reads a settled sample: no hold.
    await h.runUntil(start + MINUTE);
    release();
    await late;
    // A new outage starts two minutes in; it must hold for its full 10 minutes.
    settlingFrom = start + 2 * MINUTE;
    settlingTo = Infinity;
    await h.runUntil(start + 11 * MINUTE);
    expect((await evaluationOf(h)).evaluatedAt).toBe(start + MINUTE);
  });

  it('does not judge a change from an old topology while a new primary misses its first minute', async () => {
    const dueAt = scaledAt + 3 * HOUR;
    const h = await harness(
      {
        ...scaled,
        shards: (t) => (t < scaledAt ? 3 : t < dueAt ? 4 : 5),
        cpu: (_node, _t, count) => (3 * 0.75) / count,
        down: (node, t) => node === 4 && t === dueAt,
      },
      { slotStats: 'on', settling: (t) => t === dueAt },
    );
    await h.runUntil(dueAt);
    const [record] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(record.actedOn?.verdict).toBe('pending');
    await h.runUntil(dueAt + MINUTE);
    const [next] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(next.actedOn).toMatchObject({ verdict: 'pending', stableSince: dueAt + MINUTE });
  });

  it('does not judge a change from an old topology on a minute that is not held', async () => {
    const dueAt = scaledAt + 3 * HOUR;
    const h = await harness({
      ...scaled,
      shards: (t) => (t < scaledAt ? 3 : t < dueAt ? 4 : 5),
      cpu: (_node, _t, count) => (3 * 0.75) / count,
      down: (node, t) => node === 4 && t === dueAt,
    });
    await h.runUntil(dueAt);
    const [record] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(record.actedOn?.verdict).toBe('pending');
    await h.runUntil(dueAt + MINUTE);
    const [next] = await h.storage.listScaleRecommendations({
      clusterId: CLUSTER_ID,
      statuses: ['acted_on'],
    });
    expect(next.actedOn).toMatchObject({ verdict: 'pending', stableSince: dueAt + MINUTE });
  });

  it('ends a verdict that a primary down from the due minute on keeps from being judged, then opens again', async () => {
    const dueAt = scaledAt + 3 * HOUR;
    const deadline = scaledAt + 7 * DAY;
    const backAt = deadline + 10 * MINUTE;
    const h = await harness({
      ...scaled,
      // The load stays high after the change, so a new recommendation is due once the
      // verdict is no longer pending.
      cpu: () => 0.75,
      down: (node, t) => node === 1 && t >= dueAt && t < backAt,
    });
    await h.runUntil(deadline - MINUTE);
    const acted = async () =>
      (
        await h.storage.listScaleRecommendations({ clusterId: CLUSTER_ID, statuses: ['acted_on'] })
      )[0];
    expect((await acted()).actedOn?.verdict).toBe('pending');
    await h.runUntil(deadline);
    expect((await acted()).actedOn?.verdict).toBe('inconclusive');
    await h.runUntil(backAt + 3 * HOUR);
    expect(await openOf(h)).not.toBeNull();
  }, 300_000);

  it('reads every row of the window on a cluster with many primaries', async () => {
    const h = await harness({ ...busy(0.75), shards: shards(200) });
    await h.service.updateSettings(CLUSTER_ID, {
      ...(await h.service.getSettings(CLUSTER_ID)),
      windowMinutes: 30,
    });
    // An adapter whose default returns fewer rows than the window holds.
    const read = h.storage.getClusterNodeLoadSamples.bind(h.storage);
    jest
      .spyOn(h.storage, 'getClusterNodeLoadSamples')
      .mockImplementation((query) => read({ ...query, limit: query.limit ?? 1_000 }));
    await h.runUntil(T0 + 35 * MINUTE);
    const evaluation = await evaluationOf(h);
    expect(evaluation.coverage).toBe(1);
    expect(evaluation.state).toBe('recommended');
  });
});
