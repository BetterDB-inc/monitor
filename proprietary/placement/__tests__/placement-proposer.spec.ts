import {
  defaultPlacementSettings,
  PLACEMENT_PROPOSAL_ENDED,
  PLACEMENT_PROPOSAL_TTL_MS,
  type PlacementAction,
  type PlacementBlocker,
  type PlacementMode,
  type PlacementPolicy,
  type PlacementSettings,
  type PlacementStep,
  type PlacementTriggerRead,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type {
  RebalanceNoPlanReason,
  RebalancePlan,
} from '../../anomaly-detection/rebalance-planner';
import { hotShardRatio } from '../../anomaly-detection/hot-shard-detector';
import { PlacementProposer, trimPlan, type PlacementProposalPolicy } from '../placement-proposer';
import { PlacementRunner } from '../placement-runner';
import type { PlacementPingBaseline } from '../placement-guard';

const START = Date.UTC(2026, 11, 1, 12, 0);
const MINUTE = 60_000;

const move = (targetShardId: string, ranges: Array<[number, number]>, cpu = 1000) => ({
  targetShardId,
  targetAddr: `${targetShardId}:6379`,
  ranges,
  slotCount: ranges.reduce((total, [start, end]) => total + end - start + 1, 0),
  keyCount: 100,
  cpuUsecPerSecond: cpu,
  shareOfShard: cpu / 5000,
});

const plan = (sourceShardId = 'src', targets = ['t1', 't2']): RebalancePlan => ({
  kind: 'plan',
  action: 'spread',
  effect: 'resolves',
  sourceShardId,
  moves: targets.map((target, index) => move(target, [[index * 10, index * 10 + 9]])),
  pinnedSlots: [],
  projection: [
    {
      shardId: sourceShardId,
      nodeAddr: `${sourceShardId}:6379`,
      role: 'source',
      before: { cpuUsecPerSecond: 5000, share: 0.5, ratio: 2.5 },
      after: { cpuUsecPerSecond: 3000, share: 0.3, ratio: 1.2 },
    },
    ...targets.map((target) => ({
      shardId: target,
      nodeAddr: `${target}:6379`,
      role: 'target' as const,
      before: { cpuUsecPerSecond: 1000, share: 0.1, ratio: 0.5 },
      after: { cpuUsecPerSecond: 2000, share: 0.2, ratio: 0.8 },
    })),
    {
      shardId: 'quiet',
      nodeAddr: 'quiet:6379',
      role: 'other',
      before: { cpuUsecPerSecond: 2000, share: 0.2, ratio: 1 },
      after: { cpuUsecPerSecond: 2000, share: 0.2, ratio: 1 },
    },
  ],
  medianBefore: 2000,
  medianAfter: 2000,
  warnings: [
    { code: 'source_fork', shardId: sourceShardId },
    ...targets.map((target) => ({ code: 'fewer_replicas' as const, shardId: target })),
  ],
  plannedAfter: [],
  support: 'valkey_atomic',
});

const over = (state: PlacementTriggerRead['state'] = 'over'): PlacementTriggerRead => ({
  state,
  overShare: 1,
  coveredMs: 30 * MINUTE,
  firedAt: state === 'over' ? START - MINUTE : null,
  warmUntil: null,
  autoWarmUntil: null,
});

function setup() {
  const store = new MemoryAdapter();
  let now = START;
  let ids = 0;
  const plans = new Map<string, RebalancePlan[]>([['seed', [plan()]]]);
  const triggers = new Map<string, PlacementTriggerRead>([
    ['src', over()],
    ['t1', over('under')],
    ['t2', over('under')],
  ]);
  const budget = { jobsUsed: 0, bytesUsed: 0 };
  const budgetReads = { count: 0 };
  const policy: PlacementProposalPolicy = {
    mode: 'approve',
    settings: defaultPlacementSettings(),
    version: 3,
    invalid: null,
    paused: false,
  };
  let bytesPerKey: number | null = 50;
  const owners: { ids: string[] | null } = { ids: null };
  const noPlans = new Map<string, RebalanceNoPlanReason>();
  const nodes: { list: Array<{ id: string; master: string }> | null } = { list: null };
  const churn = { cooldown: 0, noReturn: 0 };
  const churned: Array<RebalancePlan['moves']> = [];
  const proposed: Array<{ action: PlacementAction; steps: PlacementStep[] }> = [];
  const launched: Array<{ action: PlacementAction; steps: PlacementStep[] }> = [];
  const recheck: { failure: string | null; plans: RebalancePlan[] } = { failure: null, plans: [] };
  const autoGate: {
    blockers: PlacementBlocker[];
    plans: RebalancePlan[];
    pingBaseline: PlacementPingBaseline[];
  } = {
    blockers: [],
    plans: [],
    pingBaseline: [{ nodeId: 'src', shardId: 'src', p50Ms: 1 }],
  };
  const runner = new PlacementRunner({ store, port: {} as never, now: () => now });
  const proposer = new PlacementProposer({
    monitorId: 'monitor-1',
    store,
    plansOf: (seedId) => plans.get(seedId) ?? [],
    triggerOf: (_seedId, shardId) => triggers.get(shardId) ?? null,
    slotOwnersOf: () => owners.ids,
    noPlanOf: (_seedId, shardId) => noPlans.get(shardId) ?? null,
    clusterNodesOf: () => nodes.list,
    churnOf: async (_seedId, moves) => {
      churned.push(moves);
      return churn;
    },
    policyOf: async () => policy,
    budgetOf: async () => {
      budgetReads.count += 1;
      return budget;
    },
    bytesPerKeyOf: async () => bytesPerKey,
    knows: () => true,
    expire: (actionId, message) => runner.expireProposal(actionId, message),
    proposed: (action, steps) => proposed.push({ action, steps }),
    launch: async (action, steps) => {
      launched.push({ action, steps });
    },
    loadBeforeOf: (_seedId, _policy, pingBaseline) => ({
      pings: pingBaseline,
      monitorId: 'monitor-1',
      nodeCpu: { src: 100_000 },
    }),
    recheckOf: async (_seedId, checked) => {
      recheck.plans.push(checked);
      return recheck.failure;
    },
    autoGateOf: async (_seedId, gated) => {
      autoGate.plans.push(gated);
      return {
        gate: {
          allowed: autoGate.blockers.length === 0,
          blockers: autoGate.blockers,
          warnings: [],
        },
        pingBaseline: autoGate.pingBaseline,
      };
    },
    now: () => now,
    newId: () => `p${++ids}`,
  });
  return {
    store,
    runner,
    proposer,
    plans,
    triggers,
    budget,
    budgetReads,
    policy,
    proposed,
    launched,
    recheck,
    autoGate,
    owners,
    noPlans,
    nodes,
    churn,
    churned,
    advance: (ms: number) => (now += ms),
    clock: () => now,
    setBytesPerKey: (value: number | null) => (bytesPerKey = value),
    setSettings: (settings: Partial<PlacementSettings>) =>
      (policy.settings = { ...policy.settings, ...settings }),
    setMode: (mode: PlacementMode) => (policy.mode = mode),
    open: async () =>
      (await store.listOpenPlacementActions()).filter((action) => action.state === 'proposed'),
  };
}

describe('PlacementProposer', () => {
  it('proposes the plan of a shard that stayed over the trigger', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    const [action] = await t.open();
    expect(action).toMatchObject({
      id: 'p1',
      connectionId: 'seed',
      kind: 'spread',
      state: 'proposed',
      modeAtCreation: 'approve',
      policyVersion: 3,
      approvedBy: null,
      approvedAt: null,
      sourceShardId: 'src',
      clusterNodes: ['src', 't1', 't2'],
      createdAt: START,
      loadProjected: { projectedRatio: 1.2 },
    });
    const read = await t.store.getPlacementAction('p1');
    expect(
      read?.steps.map((step) => [step.targetShardId, step.state, step.bytesEstimated]),
    ).toEqual([
      ['t1', 'planned', 5000],
      ['t2', 'planned', 5000],
    ]);
    expect(t.proposed.map(({ action }) => action.id)).toEqual(['p1']);
  });

  it('does not propose the same plan twice', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    t.advance(MINUTE);
    await t.proposer.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    expect(t.proposed).toHaveLength(1);
  });

  it('expires the open proposal and proposes again when the plan changes', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    t.plans.set('seed', [plan('src', ['t3'])]);
    t.advance(MINUTE);
    await t.proposer.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['p2']);
    const old = await t.store.getPlacementAction('p1');
    expect(old?.action).toMatchObject({
      state: 'expired',
      message: 'The plan changed before it was approved.',
    });
    expect(old?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
    expect(t.proposed.map(({ action }) => action.id)).toEqual(['p1', 'p2']);
  });

  it('plans one target when one migration is left this hour', async () => {
    const t = setup();
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour - 1;
    await t.proposer.proposeFor('seed');
    const [action] = await t.open();
    expect((action.plan as RebalancePlan).moves.map((each) => each.targetShardId)).toEqual(['t1']);
  });

  const spread = (cpu: number): RebalancePlan => {
    const targets = ['t1', 't2', 't3', 't4'];
    const wide = plan('src', targets);
    const row = (
      shardId: string,
      role: 'source' | 'target' | 'other',
      before: number,
      after: number,
    ) => ({
      shardId,
      nodeAddr: `${shardId}:6379`,
      role,
      before: { cpuUsecPerSecond: before, share: 0, ratio: 0 },
      after: { cpuUsecPerSecond: after, share: 0, ratio: 0 },
    });
    return {
      ...wide,
      effect: 'headroom',
      moves: wide.moves.map((each) => ({
        ...each,
        cpuUsecPerSecond: cpu,
        shareOfShard: cpu / 500_000,
      })),
      projection: [
        row('src', 'source', 500_000, 500_000 - 4 * cpu),
        ...targets.map((target) => row(target, 'target', 100_000, 100_000 + cpu)),
        row('quiet', 'other', 200_000, 200_000),
      ],
    };
  };

  it.each([
    ['frees less than the headroom share of the source', 30_000, []],
    ['frees at least the headroom share of the source', 130_000, ['t1']],
  ])('trims a headroom plan to one move only when that move %s', async (_frees, cpu, targets) => {
    const t = setup();
    t.plans.set('seed', [spread(cpu)]);
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour - 1;

    await t.proposer.proposeFor('seed');

    const open = await t.open();
    expect(
      open.flatMap((action) =>
        (action.plan as RebalancePlan).moves.map((each) => each.targetShardId),
      ),
    ).toEqual(targets);
  });

  it('proposes nothing when no migration is left this hour', async () => {
    const t = setup();
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour;
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
  });

  it('drops the last target while the bytes left are below the estimate', async () => {
    const t = setup();
    t.setSettings({ maxBytesPerHour: 9000 });
    await t.proposer.proposeFor('seed');
    const [action] = await t.open();
    const proposedPlan = action.plan as RebalancePlan;
    expect(proposedPlan.moves.map((each) => each.targetShardId)).toEqual(['t1']);
    expect(action.clusterNodes).toEqual(['src', 't1']);
    expect(proposedPlan.warnings.map((each) => [each.code, each.shardId])).toEqual([
      ['source_fork', 'src'],
      ['fewer_replicas', 't1'],
    ]);
  });

  it('proposes nothing when not even one target fits the bytes left', async () => {
    const t = setup();
    t.setSettings({ maxBytesPerHour: 9000 });
    t.budget.bytesUsed = 5000;
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
  });

  it('proposes nothing for an excluded source', async () => {
    const t = setup();
    t.setSettings({ excludedShardIds: ['src'] });
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
  });

  it('maps an excluded node to the shard it now leads, as the planner does', async () => {
    const t = setup();
    t.setSettings({ excludedShardIds: ['old-src'] });
    t.nodes.list = [
      { id: 'src', master: '-' },
      { id: 'old-src', master: 'src' },
    ];

    await t.proposer.proposeFor('seed');

    expect(await t.open()).toEqual([]);
  });

  it('expires its proposal once a replica excluded after the save leads the source', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    t.setSettings({ excludedShardIds: ['old-src'] });
    t.nodes.list = [
      { id: 'src', master: '-' },
      { id: 'old-src', master: 'src' },
    ];
    t.plans.set('seed', []);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.store.getPlacementAction('p1'))?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
  });

  it.each([
    ['a target', { excludedShardIds: ['t2'] }],
    ['a slot', { excludedSlots: [12] }],
  ])('proposes nothing toward %s that a policy save excludes', async (_what, excluded) => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    t.setSettings(excluded);
    t.policy.version = 4;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await t.open()).toEqual([]);
    expect(t.proposed.map(({ action }) => action.id)).toEqual(['p1']);
    expect((await t.store.getPlacementAction('p1'))?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
  });

  it('proposes nothing for a shard that is not over the trigger', async () => {
    const t = setup();
    t.triggers.set('src', over('short_history'));
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
  });

  it.each([
    ['moved in the cooldown', { cooldown: 3, noReturn: 0 }],
    ['would go back to a shard they left', { cooldown: 0, noReturn: 2 }],
  ])('proposes nothing for a plan with slots that %s', async (_why, churn) => {
    const t = setup();
    Object.assign(t.churn, churn);

    await t.proposer.proposeFor('seed');

    expect(await t.open()).toEqual([]);
    expect(t.proposed).toEqual([]);
  });

  it('checks the churn of the moves it would propose after the trim', async () => {
    const t = setup();
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour - 1;

    await t.proposer.proposeFor('seed');

    expect(t.churned.map((moves) => moves.map((each) => each.targetShardId))).toEqual([['t1']]);
  });

  describe('in Auto', () => {
    const auto = () => {
      const t = setup();
      t.setMode('auto');
      return t;
    };
    const stored = async (t: ReturnType<typeof setup>) =>
      (await t.store.listOpenPlacementActions()).map((action) => [
        action.id,
        action.state,
        (action.plan as RebalancePlan).moves.length,
      ]);

    it('stores an approved action by the system in Auto, with its load baseline, and launches it', async () => {
      const t = auto();
      const inserted: Array<PlacementAction['loadBefore']> = [];
      const create = t.store.createPlacementActionIfNoneOpen.bind(t.store);
      jest.spyOn(t.store, 'createPlacementActionIfNoneOpen').mockImplementation(async (...args) => {
        inserted.push(args[0].loadBefore);
        return create(...args);
      });
      await t.proposer.proposeFor('seed');
      const read = await t.store.getPlacementAction('p1');
      expect(read?.action).toMatchObject({
        state: 'approved',
        modeAtCreation: 'auto',
        approvedBy: { source: 'system', userId: 'system:placement' },
        approvedAt: START,
        proposedBy: 'monitor-1',
        policyVersion: 3,
        sourceShardId: 'src',
      });
      expect(inserted).toEqual([
        {
          pings: [{ nodeId: 'src', shardId: 'src', p50Ms: 1 }],
          monitorId: 'monitor-1',
          nodeCpu: { src: 100_000 },
        },
      ]);
      expect(t.launched.map(({ action, steps }) => [action.id, steps.length])).toEqual([['p1', 2]]);
      expect(t.autoGate.plans.map((gated) => gated.sourceShardId)).toEqual(['src']);
      expect(t.proposed).toEqual([]);
      expect(await t.open()).toEqual([]);
    });

    it('proposes nothing in Auto while paused', async () => {
      const t = auto();
      t.policy.paused = true;
      await t.proposer.proposeFor('seed');
      expect(await stored(t)).toEqual([]);
      expect(t.launched).toEqual([]);
    });

    it.each(['src', 't1'])(
      'proposes nothing in Auto while warming up on %s',
      async (shardId) => {
        const t = auto();
        const read = t.triggers.get(shardId);
        if (!read) throw new Error(`no trigger read for ${shardId}`);
        t.triggers.set(shardId, { ...read, autoWarmUntil: START + 5 * MINUTE });
        await t.proposer.proposeFor('seed');
        expect(await stored(t)).toEqual([]);
        expect(t.launched).toEqual([]);
      },
    );

    it('proposes nothing in Auto while a target has no trigger read', async () => {
      const t = auto();
      t.triggers.delete('t2');
      await t.proposer.proposeFor('seed');
      expect(await stored(t)).toEqual([]);
    });

    it.each(['coverage', 'outside_window', 'quarantined', 'stale_clients'] as const)(
      'proposes nothing in Auto when the gate with purpose auto blocks: %s',
      async (kind) => {
        const t = auto();
        t.autoGate.blockers = [{ kind, scope: 'cluster', detail: kind }];
        await t.proposer.proposeFor('seed');
        expect(await stored(t)).toEqual([]);
        expect(t.launched).toEqual([]);
      },
    );

    it.each([
      ['migrations', { maxMigrationsPerHour: 3 }],
      ['bytes', { maxBytesPerHour: 15_000 }],
    ] as const)("sizes the plan to Auto's halved budget of %s", async (_what, settings) => {
      const t = auto();
      t.setSettings(settings);
      await t.proposer.proposeFor('seed');
      expect(await stored(t)).toEqual([['p1', 'approved', 1]]);
    });

    it.each([
      ['migrations', { maxMigrationsPerHour: 0 }],
      ['bytes', { maxBytesPerHour: 0 }],
    ] as const)('starts nothing in Auto when the policy allows 0 %s an hour', async (_what, settings) => {
      const t = auto();
      t.setSettings(settings);

      await t.proposer.proposeFor('seed');

      expect(await stored(t)).toEqual([]);
      expect(t.proposer.autoHoldOf('seed', 'src')?.reason).toBe('no_room');
    });

    it('starts one Auto action at a time', async () => {
      const t = auto();
      t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
      t.triggers.set('src2', over());
      t.triggers.set('t3', over('under'));
      t.triggers.set('t4', over('under'));
      await t.proposer.proposeFor('seed');
      t.advance(30_000);
      await t.proposer.proposeFor('seed');
      expect(await stored(t)).toEqual([['p1', 'approved', 2]]);
      expect(t.launched.map(({ action }) => action.id)).toEqual(['p1']);
    });

    it('starts one Auto action when two monitors on one storage act on the same pass, on nodes their plans do not share', async () => {
      const t = auto();
      t.triggers.set('src2', over());
      t.triggers.set('t3', over('under'));
      t.triggers.set('t4', over('under'));
      const otherLaunched: string[] = [];
      const other = new PlacementProposer({
        monitorId: 'monitor-2',
        store: t.store,
        plansOf: () => [plan('src2', ['t3', 't4'])],
        triggerOf: (_seedId, shardId) => t.triggers.get(shardId) ?? null,
        policyOf: async () => t.policy,
        budgetOf: async () => t.budget,
        bytesPerKeyOf: async () => 50,
        knows: () => true,
        expire: (actionId, message) => t.runner.expireProposal(actionId, message),
        launch: async (action) => {
          otherLaunched.push(action.id);
        },
        autoGateOf: async () => ({
          gate: { allowed: true, blockers: [], warnings: [] },
          pingBaseline: [],
        }),
        loadBeforeOf: () => ({ pings: [], monitorId: 'monitor-2' }),
        recheckOf: async () => null,
        now: t.clock,
        newId: () => 'q1',
      });

      await Promise.all([t.proposer.proposeFor('seed'), other.proposeFor('seed')]);

      expect([...t.launched.map(({ action }) => action.id), ...otherLaunched]).toHaveLength(1);
      expect(await stored(t)).toHaveLength(1);
    });

    it.each([
      ['left Auto', [{ connectionId: 'seed', mode: 'recommend' }]],
      ['was removed', []],
    ] as const)('forgets the Auto holds of a cluster that %s', async (_what, listed) => {
      const t = auto();
      t.autoGate.blockers = [{ kind: 'coverage', scope: 'cluster', detail: 'coverage' }];
      await t.proposer.tick([{ connectionId: 'seed', mode: 'auto' } as PlacementPolicy]);
      expect(t.proposer.autoHoldOf('seed', 'src')).not.toBeNull();

      await t.proposer.tick(listed as unknown as PlacementPolicy[]);

      expect(t.proposer.autoHoldOf('seed', 'src')).toBeNull();
    });

    it('starts nothing when the fresh topology no longer matches the sized plan', async () => {
      const t = auto();
      t.setSettings({ maxMigrationsPerHour: 3 });
      t.recheck.failure = 'slots_moved';

      await t.proposer.proposeFor('seed');

      expect(t.recheck.plans.map((checked) => checked.moves.length)).toEqual([1]);
      expect(await stored(t)).toEqual([]);
      expect(t.launched).toEqual([]);
      expect(t.proposer.autoHoldOf('seed', 'src')).toMatchObject({
        reason: 'unavailable',
        detail: 'This plan cannot run from the monitor (slots_moved).',
      });
    });

    it.each(['aborted', 'failed', 'expired'] as const)(
      'holds the shard for 30 minutes after its Auto action ended %s',
      async (state) => {
        const t = auto();
        await t.proposer.proposeFor('seed');
        const endedAt = START + MINUTE;
        t.advance(MINUTE);
        await t.store.transitionPlacementAction('p1', ['approved'], { state, endedAt });

        t.advance(30_000);
        await t.proposer.proposeFor('seed');

        expect(t.launched.map(({ action }) => action.id)).toEqual(['p1']);
        expect(t.proposer.autoHoldOf('seed', 'src')).toMatchObject({
          reason: 'stopped',
          detail: `Auto holds src for 30 minutes after its last Auto move ended ${state}.`,
          until: endedAt + 30 * MINUTE,
        });

        t.advance(30 * MINUTE);
        await t.proposer.proposeFor('seed');
        expect(t.launched.map(({ action }) => action.id)).toEqual(['p1', 'p2']);
      },
    );

    it('holds the shard after its Auto action failed behind more than a page of newer expired proposals', async () => {
      const t = auto();
      await t.proposer.proposeFor('seed');
      const endedAt = START + MINUTE;
      t.advance(MINUTE);
      await t.store.transitionPlacementAction('p1', ['approved'], { state: 'failed', endedAt });
      const failed = (await t.store.getPlacementAction('p1'))!.action;
      for (let index = 0; index < 150; index += 1) {
        await t.store.createPlacementAction(
          {
            ...failed,
            id: `expired-${index}`,
            sourceShardId: `other-${index}`,
            modeAtCreation: 'approve',
            state: 'expired',
            createdAt: endedAt + index + 1,
            endedAt: endedAt + index + 1,
          },
          [],
        );
      }

      t.advance(30_000);
      await t.proposer.proposeFor('seed');

      expect(t.launched.map(({ action }) => action.id)).toEqual(['p1']);
      expect(t.proposer.autoHoldOf('seed', 'src')).toMatchObject({
        reason: 'stopped',
        until: endedAt + 30 * MINUTE,
      });
    });

    it('says Auto holds a plan while a shard of it warms up, and until when', async () => {
      const t = auto();
      const read = t.triggers.get('t1');
      if (!read) throw new Error('no trigger read for t1');
      t.triggers.set('t1', { ...read, autoWarmUntil: START + 5 * MINUTE });

      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src')).toEqual({
        reason: 'warming',
        detail: 'Auto waits until t1 has been measured for a whole sustainMinutes.',
        until: START + 5 * MINUTE,
        at: START,
      });
    });

    it('says Auto holds a plan while a shard of it has no trigger read', async () => {
      const t = auto();
      t.triggers.delete('t2');

      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src')).toMatchObject({
        reason: 'warming',
        detail: 'Auto waits until t2 has been measured for a whole sustainMinutes.',
        until: null,
      });
    });

    it('checks the warm-up of the targets left once the plan is sized to the budget', async () => {
      const t = auto();
      t.setSettings({ maxMigrationsPerHour: 3 });
      const read = t.triggers.get('t2');
      if (!read) throw new Error('no trigger read for t2');
      t.triggers.set('t2', { ...read, autoWarmUntil: START + 5 * MINUTE });

      await t.proposer.proposeFor('seed');

      expect(await stored(t)).toEqual([['p1', 'approved', 1]]);
    });

    it('says Auto holds a plan the gate blocks, with the blockers', async () => {
      const t = auto();
      t.autoGate.blockers = [
        { kind: 'coverage', scope: 'target', nodeId: 't1', detail: 'Node t1 is not collected.' },
      ];

      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src')).toEqual({
        reason: 'gate',
        detail: 'Node t1 is not collected.',
        until: null,
        at: START,
      });
    });

    it('stops at a cluster-wide blocker and holds every plan of the pass with it', async () => {
      const t = auto();
      t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
      t.triggers.set('src2', over());
      t.triggers.set('t3', over('under'));
      t.triggers.set('t4', over('under'));
      t.autoGate.blockers = [
        { kind: 'outside_window', scope: 'cluster', detail: 'Outside every maintenance window.' },
      ];

      await t.proposer.proposeFor('seed');

      expect(t.autoGate.plans.map((gated) => gated.sourceShardId)).toEqual(['src']);
      expect(t.proposer.autoHoldOf('seed', 'src2')).toMatchObject({
        reason: 'gate',
        detail: 'Outside every maintenance window.',
      });
    });

    it('reads the hourly budget once per Auto pass', async () => {
      const t = auto();
      t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
      t.triggers.set('src2', over());
      t.triggers.set('t3', over('under'));
      t.triggers.set('t4', over('under'));
      t.autoGate.blockers = [
        { kind: 'coverage', scope: 'target', nodeId: 't1', detail: 'Node t1 is not collected.' },
      ];

      await t.proposer.proposeFor('seed');

      expect(t.budgetReads.count).toBe(1);
    });

    it('says Auto holds a plan while another action of the cluster is open', async () => {
      const t = auto();
      await t.proposer.proposeFor('seed');
      t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
      t.triggers.set('src2', over());
      t.triggers.set('t3', over('under'));
      t.triggers.set('t4', over('under'));

      t.advance(30_000);
      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src2')).toMatchObject({
        reason: 'busy',
        detail: 'Auto starts nothing while another action of the cluster is open.',
      });
    });

    it('says Auto holds the other plans of a pass in which it started one', async () => {
      const t = auto();
      t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
      t.triggers.set('src2', over());
      t.triggers.set('t3', over('under'));
      t.triggers.set('t4', over('under'));

      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src')).toBeNull();
      expect(t.proposer.autoHoldOf('seed', 'src2')).toMatchObject({ reason: 'busy' });
    });

    it.each([
      ['no budget is left', 'no_room'],
      ['the shards moved slots lately', 'churn'],
    ] as const)('says Auto holds a plan when %s', async (_when, reason) => {
      const t = auto();
      if (reason === 'no_room') t.budget.jobsUsed = 4;
      else t.churn.cooldown = 1;

      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src')).toMatchObject({ reason });
    });

    it('forgets the Auto holds of a cluster that left Auto', async () => {
      const t = auto();
      t.autoGate.blockers = [{ kind: 'coverage', scope: 'cluster', detail: 'Not collected.' }];
      await t.proposer.proposeFor('seed');
      t.setMode('approve');

      t.advance(30_000);
      await t.proposer.proposeFor('seed');

      expect(t.proposer.autoHoldOf('seed', 'src')).toBeNull();
    });

    it('runs from tick for a cluster stored in Auto and expires its Approve proposals', async () => {
      const t = setup();
      await t.store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: START });
      await t.proposer.tick();
      expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
      t.setMode('auto');
      await t.store.savePlacementMode({ connectionId: 'seed', mode: 'auto', updatedAt: START });
      t.advance(30_000);
      await t.proposer.tick();
      expect((await t.store.getPlacementAction('p1'))?.action.state).toBe('expired');
      expect(await stored(t)).toEqual([['p2', 'approved', 2]]);
      expect(t.launched.map(({ action }) => action.id)).toEqual(['p2']);
    });
  });

  it('proposes nothing while slot moves are paused', async () => {
    const t = setup();
    t.policy.paused = true;
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
  });

  it.each([
    ['slot moves are paused', (t: ReturnType<typeof setup>) => (t.policy.paused = true)],
    ['Approve is briefly unavailable', (t: ReturnType<typeof setup>) => t.setMode('recommend')],
    [
      'the policy is invalid',
      (t: ReturnType<typeof setup>) =>
        (t.policy.invalid = { problems: ['unreadable'], exclusionsReadable: false }),
    ],
  ])('expires its proposal whose hot shard cooled while %s', async (_while, hold) => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    hold(t);

    t.advance(30_000);
    await t.proposer.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);

    t.triggers.set('src', over('under'));
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.store.getPlacementAction('p1'))?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
    expect(t.proposed).toHaveLength(1);
  });

  it('proposes nothing when the key sizes of the source cannot be read', async () => {
    const t = setup();
    t.setBytesPerKey(null);
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
  });

  it('expires a proposal 30 minutes after it was made', async () => {
    const t = setup();
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: START });
    await t.proposer.proposeFor('seed');
    t.advance(PLACEMENT_PROPOSAL_TTL_MS - 1);
    await t.proposer.tick();
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    t.advance(1);
    await t.proposer.tick();
    expect((await t.open()).map((action) => action.id)).toEqual(['p2']);
    expect((await t.store.getPlacementAction('p1'))?.action).toMatchObject({
      state: 'expired',
      message: 'Not approved within 30 minutes.',
    });
  });

  it('proposes from the policy list it is given without listing the policies again', async () => {
    const t = setup();
    const { policy } = (await t.store.savePlacementMode({
      connectionId: 'seed',
      mode: 'approve',
      updatedAt: START,
    }))!;
    const list = jest.spyOn(t.store, 'listPlacementPolicies');

    await t.proposer.tick([policy]);

    expect(list).not.toHaveBeenCalled();
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
  });

  it('expires the open proposals of a cluster that left Approve mode', async () => {
    const t = setup();
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: START });
    await t.proposer.tick();
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    t.setMode('recommend');
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: START });
    await t.proposer.tick();
    expect(await t.open()).toEqual([]);
    expect((await t.store.getPlacementAction('p1'))?.action.message).toBe(
      'The cluster left Approve mode.',
    );
  });

  describe('while Auto is set but the cluster runs as Approve', () => {
    const storeAuto = (t: ReturnType<typeof setup>) =>
      t.store.savePlacementMode({ connectionId: 'seed', mode: 'auto', updatedAt: START });

    it('proposes as in Approve, for a person to approve', async () => {
      const t = setup();
      await storeAuto(t);
      t.setMode('approve');

      await t.proposer.tick();

      expect((await t.store.getPlacementAction('p1'))?.action).toMatchObject({
        state: 'proposed',
        modeAtCreation: 'approve',
        approvedBy: null,
      });
    });

    it('keeps its proposals across passes, and while it falls back below Approve', async () => {
      const t = setup();
      await storeAuto(t);
      t.setMode('approve');
      await t.proposer.tick();

      t.advance(30_000);
      await t.proposer.tick();
      t.setMode('recommend');
      t.advance(30_000);
      await t.proposer.tick();

      expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    });

    it('lets Auto take over once Auto runs again', async () => {
      const t = setup();
      await storeAuto(t);
      t.setMode('approve');
      await t.proposer.tick();

      t.setMode('auto');
      t.advance(30_000);
      await t.proposer.tick();

      expect((await t.store.getPlacementAction('p1'))?.action.state).toBe('expired');
      expect(t.launched.map(({ action }) => [action.id, action.modeAtCreation])).toEqual([
        ['p2', 'auto'],
      ]);
    });

    it('launches no Auto move for a hot shard whose fallback proposal is still open', async () => {
      const t = setup();
      await storeAuto(t);
      t.setMode('approve');
      await t.proposer.tick();
      jest.spyOn(t.runner, 'expireProposal').mockResolvedValue(null);

      t.setMode('auto');
      t.advance(30_000);
      await t.proposer.tick();

      expect((await t.store.getPlacementAction('p1'))?.action.state).toBe('proposed');
      expect(t.launched).toEqual([]);
      expect(t.proposer.autoHoldOf('seed', 'src')?.reason).toBe('busy');
    });

    it('expires its proposals as having left Approve once Auto runs again', async () => {
      const t = setup();
      await storeAuto(t);
      t.setMode('approve');
      await t.proposer.tick();

      t.setMode('auto');
      t.advance(30_000);
      await t.proposer.tick();

      expect(await t.open()).toEqual([]);
      expect((await t.store.getPlacementAction('p1'))?.action.message).toBe(
        'The cluster left Approve mode.',
      );
    });
  });

  it('keeps open proposals while the stored mode is Approve but Approve is briefly unavailable', async () => {
    const t = setup();
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: START });
    await t.proposer.tick();
    t.setMode('recommend');

    t.advance(30_000);
    await t.proposer.tick();
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);

    t.setMode('approve');
    t.advance(30_000);
    await t.proposer.tick();
    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    expect(t.proposed).toHaveLength(1);
  });

  it('reads the open actions once per pass for every cluster', async () => {
    const t = setup();
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: START });
    await t.store.savePlacementMode({ connectionId: 'seed-2', mode: 'approve', updatedAt: START });
    t.plans.set('seed-2', [plan()]);
    const listed = jest.spyOn(t.store, 'listOpenPlacementActions');

    await t.proposer.tick();

    expect(listed).toHaveBeenCalledTimes(1);
    expect((await t.open()).map((action) => action.connectionId).sort()).toEqual([
      'seed',
      'seed-2',
    ]);
  });

  it('keeps proposing for other clusters when one proposal cannot be expired', async () => {
    const t = setup();
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: START });
    await t.proposer.tick();
    await t.store.savePlacementMode({ connectionId: 'seed', mode: 'recommend', updatedAt: START });
    await t.store.savePlacementMode({ connectionId: 'seed-2', mode: 'approve', updatedAt: START });
    t.plans.set('seed-2', [plan()]);
    jest
      .spyOn(t.store, 'transitionPlacementAction')
      .mockRejectedValueOnce(new Error('storage down'));

    await expect(t.proposer.tick()).resolves.toBeUndefined();

    expect((await t.open()).map((action) => [action.id, action.connectionId])).toEqual([
      ['p1', 'seed'],
      ['p2', 'seed-2'],
    ]);
  });

  it('shares the migrations left this hour between the proposals of one pass', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over());
    t.setSettings({ maxMigrationsPerHour: 3 });

    await t.proposer.proposeFor('seed');

    expect(
      (await t.open()).map((action) => [
        action.sourceShardId,
        (action.plan as RebalancePlan).moves.length,
      ]),
    ).toEqual([
      ['src', 2],
      ['src2', 1],
    ]);
  });

  it('shares the bytes left this hour between the proposals of one pass', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over());
    t.setSettings({ maxBytesPerHour: 15_000 });

    await t.proposer.proposeFor('seed');

    expect(
      (await t.open()).map((action) => [
        action.sourceShardId,
        (action.plan as RebalancePlan).moves.length,
      ]),
    ).toEqual([
      ['src', 2],
      ['src2', 1],
    ]);
  });

  const shape = async (t: ReturnType<typeof setup>) =>
    (await t.open()).map((action) => [
      action.id,
      action.sourceShardId,
      (action.plan as RebalancePlan).moves.length,
    ]);

  it('keeps the proposals of one pass when later passes find the same plans', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over());
    t.setSettings({ maxMigrationsPerHour: 3 });

    for (let pass = 0; pass < 3; pass += 1) {
      await t.proposer.proposeFor('seed');
      t.advance(30_000);
    }

    expect(await shape(t)).toEqual([
      ['p1', 'src', 2],
      ['p2', 'src2', 1],
    ]);
    expect(t.proposed).toHaveLength(2);
  });

  it('proposes nothing for another shard while open proposals use the whole hour', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over('under'));
    t.setSettings({ maxMigrationsPerHour: 2 });
    await t.proposer.proposeFor('seed');

    t.triggers.set('src2', over());
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p1', 'src', 2]]);
    expect(t.proposed).toHaveLength(1);
  });

  it('sizes a later proposal to the migrations open proposals leave this hour', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over('under'));
    t.setSettings({ maxMigrationsPerHour: 3 });
    await t.proposer.proposeFor('seed');

    t.triggers.set('src2', over());
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([
      ['p1', 'src', 2],
      ['p2', 'src2', 1],
    ]);
  });

  it('sizes a later proposal to the bytes open proposals leave this hour', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over('under'));
    t.setSettings({ maxBytesPerHour: 15_000 });
    await t.proposer.proposeFor('seed');

    t.triggers.set('src2', over());
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([
      ['p1', 'src', 2],
      ['p2', 'src2', 1],
    ]);
  });

  it('sizes the replacement of its own proposal without counting the one it replaces', async () => {
    const t = setup();
    t.setSettings({ maxMigrationsPerHour: 2 });
    await t.proposer.proposeFor('seed');

    t.plans.set('seed', [plan('src', ['t3', 't4'])]);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p2', 'src', 2]]);
  });

  it('keeps its proposal when the hour frees more migrations', async () => {
    const t = setup();
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour - 1;
    await t.proposer.proposeFor('seed');

    t.budget.jobsUsed = 0;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p1', 'src', 1]]);
    expect(t.proposed).toHaveLength(1);
  });

  it('keeps its proposal when the hour has fewer migrations left', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour - 1;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p1', 'src', 2]]);
    expect(t.proposed).toHaveLength(1);
  });

  it('keeps its proposal when the key sizes of the source change', async () => {
    const t = setup();
    t.setSettings({ maxBytesPerHour: 9000 });
    await t.proposer.proposeFor('seed');

    t.setBytesPerKey(30);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p1', 'src', 1]]);
    expect(t.proposed).toHaveLength(1);
  });

  it('replaces its trimmed proposal when the moves of the plan change', async () => {
    const t = setup();
    t.setSettings({ maxMigrationsPerHour: 1 });
    await t.proposer.proposeFor('seed');

    t.plans.set('seed', [plan('src', ['t3', 't4'])]);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    const [action] = await t.open();
    expect(action.id).toBe('p2');
    expect((action.plan as RebalancePlan).moves.map((each) => each.targetShardId)).toEqual(['t3']);
  });

  it('replaces its proposal with a smaller one once the policy lowers the migrations per hour', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    t.setSettings({ maxMigrationsPerHour: 1 });
    t.policy.version = 4;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    const [action] = await t.open();
    expect(action).toMatchObject({ id: 'p2', policyVersion: 4 });
    expect((action.plan as RebalancePlan).moves.map((each) => each.targetShardId)).toEqual(['t1']);
    expect((await t.store.getPlacementAction('p1'))?.action).toMatchObject({
      state: 'expired',
      message: 'The policy changed before it was approved.',
    });
  });

  it('keeps its proposal after a policy change while no new one fits the hour', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    t.policy.version = 4;
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.open()).map((action) => [action.id, action.policyVersion])).toEqual([
      ['p1', 3],
    ]);
  });

  it.each([
    ['cooled down', (t: ReturnType<typeof setup>) => t.triggers.set('src', over('under'))],
    ['was excluded', (t: ReturnType<typeof setup>) => t.setSettings({ excludedShardIds: ['src'] })],
    [
      'failed over to a new primary',
      (t: ReturnType<typeof setup>) => {
        t.plans.set('seed', [plan('src-new')]);
        t.owners.ids = ['src-new', 't1', 't2', 'quiet'];
      },
    ],
  ])('expires its proposal once the source %s', async (_change, change) => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    change(t);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await t.open()).toEqual([]);
    const old = await t.store.getPlacementAction('p1');
    expect(old?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
    expect(old?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
  });

  it.each([
    [
      'has too short a history',
      (t: ReturnType<typeof setup>) => t.triggers.set('src', over('short_history')),
    ],
    ['has no trigger read', (t: ReturnType<typeof setup>) => t.triggers.delete('src')],
  ])('keeps its proposal while the trigger of the source %s', async (_change, change) => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    change(t);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');
    t.triggers.set('src', over());
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    expect(t.proposed).toHaveLength(1);
  });

  it.each([
    ['the slot owners are unknown', null],
    ['the source still owns slots', ['src', 't1', 't2', 'quiet']],
  ])('keeps its proposal while it holds no plan for the source and %s', async (_when, ids) => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    t.plans.set('seed', [plan('src2', ['t3'])]);
    t.owners.ids = ids;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    expect(await t.store.getPlacementAction('p1')).toMatchObject({
      action: { state: 'proposed' },
      steps: [{ state: 'planned' }, { state: 'planned' }],
    });
  });

  it.each([
    'cluster_hot',
    'key_level',
    'no_target',
    'slots_scattered',
    'too_many_targets',
  ] as const)('expires its proposal once the source holds a %s no-plan verdict', async (reason) => {
    const t = setup();
    await t.proposer.proposeFor('seed');

    t.plans.set('seed', []);
    t.noPlans.set('src', reason);
    t.owners.ids = ['src', 't1', 't2', 'quiet'];
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await t.store.getPlacementAction('p1')).toMatchObject({
      action: { state: 'expired', message: PLACEMENT_PROPOSAL_ENDED.no_plan },
      steps: [{ state: 'cancelled' }, { state: 'cancelled' }],
    });
  });

  it.each(['settling', 'migration_running', 'unhealthy_node', 'policy_unreadable'] as const)(
    'keeps its proposal while the source holds a %s no-plan verdict',
    async (reason) => {
      const t = setup();
      await t.proposer.proposeFor('seed');

      t.plans.set('seed', []);
      t.noPlans.set('src', reason);
      t.advance(30_000);
      await t.proposer.proposeFor('seed');

      expect((await t.open()).map((action) => action.id)).toEqual(['p1']);
    },
  );

  it('keeps a proposal while approving another one clears the plans, until they return', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over());
    await t.proposer.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['p1', 'p2']);

    await t.store.transitionPlacementAction('p1', ['proposed'], {
      state: 'approved',
      approvedAt: t.clock(),
    });
    t.plans.set('seed', []);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['p2']);

    t.plans.set('seed', [plan('src2', ['t3', 't4'])]);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.open()).map((action) => action.id)).toEqual(['p2']);
    expect(t.proposed.map(({ action }) => action.id)).toEqual(['p1', 'p2']);
  });

  it('keeps its proposals after a restart until the plans return', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over());
    await t.proposer.proposeFor('seed');

    const restarted = new PlacementProposer({
      monitorId: 'monitor-1',
      store: t.store,
      plansOf: (seedId) => t.plans.get(seedId) ?? [],
      triggerOf: () => over('short_history'),
      policyOf: async () => t.policy,
      budgetOf: async () => t.budget,
      bytesPerKeyOf: async () => 50,
      knows: () => true,
      expire: (actionId, message) => t.runner.expireProposal(actionId, message),
      proposed: (action, steps) => t.proposed.push({ action, steps }),
      now: t.clock,
      newId: () => 'after-restart',
    });
    t.plans.set('seed', []);
    for (let pass = 0; pass < 4; pass += 1) {
      t.advance(30_000);
      await restarted.proposeFor('seed');
    }
    expect((await t.open()).map((action) => action.id)).toEqual(['p1', 'p2']);

    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.advance(30_000);
    await restarted.proposeFor('seed');

    expect((await t.open()).map((action) => action.id)).toEqual(['p1', 'p2']);
    expect(t.proposed).toHaveLength(2);
  });

  it('frees the hour for another shard once its proposal matches no plan', async () => {
    const t = setup();
    t.plans.set('seed', [plan('src'), plan('src2', ['t3', 't4'])]);
    t.triggers.set('src2', over('under'));
    t.setSettings({ maxMigrationsPerHour: 2 });
    await t.proposer.proposeFor('seed');

    t.triggers.set('src', over('under'));
    t.triggers.set('src2', over());
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p2', 'src2', 2]]);
  });

  const reversed = (source = plan()): RebalancePlan => ({
    ...source,
    moves: [...source.moves].reverse(),
  });

  const reject = (t: ReturnType<typeof setup>, id: string) =>
    t.store.transitionPlacementAction(id, ['proposed'], { state: 'rejected', endedAt: t.clock() });

  it('does not propose the moves a person rejected again for 30 minutes', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    await reject(t, 'p1');

    t.advance(30_000);
    await t.proposer.proposeFor('seed');
    t.plans.set('seed', [reversed()]);
    t.advance(PLACEMENT_PROPOSAL_TTL_MS - 30_001);
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toEqual([]);
    expect(t.proposed).toHaveLength(1);

    t.advance(1);
    await t.proposer.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['p2']);
  });

  it('holds a plan the trim cut down to some of the rejected moves', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    await reject(t, 'p1');
    t.budget.jobsUsed = t.policy.settings.maxMigrationsPerHour - 1;

    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await t.open()).toEqual([]);
    expect(t.proposed).toHaveLength(1);
  });

  it('holds a plan that moves some rejected slots to the same target', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    await reject(t, 'p1');
    t.plans.set('seed', [{ ...plan('src', ['t1']), moves: [move('t1', [[5, 14]])] }]);

    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await t.open()).toEqual([]);
  });

  it('proposes a changed plan right after a reject', async () => {
    const t = setup();
    await t.proposer.proposeFor('seed');
    await reject(t, 'p1');
    t.plans.set('seed', [plan('src', ['t3'])]);

    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.open()).map((action) => action.id)).toEqual(['p2']);
  });

  const proposeAfterReject = async (t: ReturnType<typeof setup>, next: RebalancePlan) => {
    t.setSettings({ maxMigrationsPerHour: 1 });
    await t.proposer.proposeFor('seed');
    await reject(t, 'p1');
    t.plans.set('seed', [next]);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');
    expect(await shape(t)).toEqual([['p2', 'src', 1]]);
  };

  it('keeps its proposal when a policy change sizes it into rejected moves', async () => {
    const t = setup();
    await proposeAfterReject(t, reversed());

    t.setSettings({ maxMigrationsPerHour: 2 });
    t.policy.version = 4;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect((await t.open()).map((action) => [action.id, action.policyVersion])).toEqual([
      ['p2', 3],
    ]);
    expect(t.proposed).toHaveLength(2);
  });

  it('keeps its proposal when the plan changes into rejected moves', async () => {
    const t = setup();
    await proposeAfterReject(t, reversed());

    t.plans.set('seed', [{ ...plan('src', ['t1', 't3']), moves: [move('t1', [[0, 9]])] }]);
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p2', 'src', 1]]);
    expect(t.proposed).toHaveLength(2);
  });

  it('replaces its proposal after a policy change whose plan shares no rejected move', async () => {
    const t = setup();
    await proposeAfterReject(t, {
      ...plan('src', ['t2', 't3']),
      moves: [move('t2', [[10, 19]]), move('t3', [[20, 29]])],
    });

    t.setSettings({ maxMigrationsPerHour: 2 });
    t.policy.version = 4;
    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(await shape(t)).toEqual([['p3', 'src', 2]]);
    expect((await t.store.getPlacementAction('p2'))?.action).toMatchObject({
      state: 'expired',
      message: 'The policy changed before it was approved.',
    });
  });

  it.each(['approved', 'running', 'verifying', 'aborted_pending'] as const)(
    'proposes nothing for a source whose action is %s, and proposes again once it ends',
    async (state) => {
      const t = setup();
      await t.proposer.proposeFor('seed');
      const path = {
        approved: ['approved'],
        running: ['approved', 'running'],
        verifying: ['approved', 'running', 'verifying'],
        aborted_pending: ['approved', 'running', 'aborted_pending'],
      }[state];
      let from = 'proposed';
      for (const next of path) {
        await t.store.transitionPlacementAction('p1', [from as never], { state: next as never });
        from = next;
      }
      t.plans.set('seed', [plan('src', ['t3'])]);

      t.advance(30_000);
      await t.proposer.proposeFor('seed');
      expect(t.proposed).toHaveLength(1);

      await t.store.transitionPlacementAction('p1', [state], { state: 'aborted' });
      t.advance(30_000);
      await t.proposer.proposeFor('seed');
      expect((await t.open()).map((action) => action.id)).toEqual(['p2']);
    },
  );

  it('proposes nothing while a slot migration runs on the cluster', async () => {
    const t = setup();
    t.plans.set('seed', [
      { ...plan(), execution: { available: false, blockedBy: 'migration_running' } },
    ]);

    await t.proposer.proposeFor('seed');

    expect(t.proposed).toEqual([]);
  });

  it('proposes nothing for a plan the server refused', async () => {
    const t = setup();
    t.plans.set('seed', [
      { ...plan(), execution: { available: false, blockedBy: 'server_refused' } },
    ]);

    await t.proposer.proposeFor('seed');

    expect(t.proposed).toEqual([]);
  });

  it('proposes nothing for a plan the server cannot run', async () => {
    const t = setup();
    t.plans.set('seed', [
      { ...plan(), execution: { available: false, blockedBy: 'unsupported_server' } },
    ]);

    await t.proposer.proposeFor('seed');

    expect(t.proposed).toEqual([]);
  });

  it('reads neither the budget, the key sizes nor the open steps in a pass where nothing changed', async () => {
    const t = setup();
    const budgetOf = jest.fn(async () => ({ jobsUsed: 0, bytesUsed: 0 }));
    const bytesPerKeyOf = jest.fn(async () => 50);
    const proposer = new PlacementProposer({
      store: t.store,
      plansOf: () => [plan()],
      triggerOf: () => over(),
      policyOf: async () => t.policy,
      budgetOf,
      bytesPerKeyOf,
      knows: () => true,
      expire: (actionId, message) => t.runner.expireProposal(actionId, message),
      now: t.clock,
    });
    await proposer.proposeFor('seed');
    budgetOf.mockClear();
    bytesPerKeyOf.mockClear();
    const steps = jest.spyOn(t.store, 'getPlacementAction');

    t.advance(30_000);
    await proposer.proposeFor('seed');

    expect(await t.open()).toHaveLength(1);
    expect(budgetOf).not.toHaveBeenCalled();
    expect(bytesPerKeyOf).not.toHaveBeenCalled();
    expect(steps).not.toHaveBeenCalled();
  });

  it('reads the steps of the open proposals at once', async () => {
    const t = setup();
    t.plans.set('seed', [plan('s1'), plan('s2'), plan('s3')]);
    t.triggers.set('s1', over());
    t.triggers.set('s2', over());
    t.triggers.set('s3', over('under'));
    await t.proposer.proposeFor('seed');
    expect(await t.open()).toHaveLength(2);
    t.triggers.set('s3', over());
    const read = t.store.getPlacementAction.bind(t.store);
    let reading = 0;
    let most = 0;
    jest.spyOn(t.store, 'getPlacementAction').mockImplementation(async (id) => {
      reading += 1;
      most = Math.max(most, reading);
      await new Promise((resolve) => setImmediate(resolve));
      reading -= 1;
      return read(id);
    });

    t.advance(30_000);
    await t.proposer.proposeFor('seed');

    expect(most).toBe(2);
  });

  const monitor = (
    t: ReturnType<typeof setup>,
    plans: () => RebalancePlan[],
    prefix: string,
    bytesPerKeyOf = async () => 50,
    monitorId?: string,
  ) => {
    let ids = 0;
    return new PlacementProposer({
      monitorId,
      store: t.store,
      plansOf: plans,
      triggerOf: () => over(),
      slotOwnersOf: () => t.owners.ids,
      policyOf: async () => t.policy,
      budgetOf: async () => ({ jobsUsed: 0, bytesUsed: 0 }),
      bytesPerKeyOf,
      knows: () => true,
      expire: (actionId, message) => t.runner.expireProposal(actionId, message),
      proposed: (action, steps) => t.proposed.push({ action, steps }),
      now: t.clock,
      newId: () => `${prefix}${++ids}`,
    });
  };

  it('proposes once when two monitors propose together', async () => {
    const t = setup();
    const a = monitor(t, () => [plan()], 'a');
    const b = monitor(t, () => [plan()], 'b');

    await Promise.all([a.proposeFor('seed'), b.proposeFor('seed')]);

    expect(await t.open()).toHaveLength(1);
    expect(t.proposed).toHaveLength(1);
  });

  it('keeps a proposal whose moves differ from the plan only in target order', async () => {
    const t = setup();
    const a = monitor(t, () => [plan()], 'a');
    const b = monitor(t, () => [reversed()], 'b');

    for (let round = 0; round < 4; round += 1) {
      await a.proposeFor('seed');
      await b.proposeFor('seed');
      t.advance(30_000);
    }

    expect((await t.open()).map((action) => action.id)).toEqual(['a1']);
    expect(t.proposed).toHaveLength(1);
  });

  it('reads no key sizes for a hot shard whose open proposal another monitor made', async () => {
    const t = setup();
    await monitor(t, () => [plan()], 'a').proposeFor('seed');
    const keySizes = jest.fn(async () => 50);

    await monitor(t, () => [plan('src', ['t3'])], 'b', keySizes).proposeFor('seed');

    expect(keySizes).not.toHaveBeenCalled();
  });

  it('leaves the proposal of another monitor that no plan of its own matches', async () => {
    const t = setup();
    await monitor(t, () => [plan()], 'a').proposeFor('seed');

    await monitor(t, () => [], 'b').proposeFor('seed');

    expect((await t.open()).map((action) => action.id)).toEqual(['a1']);
  });

  it('leaves the proposal of another monitor whose plan differs, and replaces its own', async () => {
    const t = setup();
    let ownPlan = plan();
    const a = monitor(t, () => [ownPlan], 'a');
    const b = monitor(t, () => [plan('src', ['t3'])], 'b');

    for (let round = 0; round < 4; round += 1) {
      await a.proposeFor('seed');
      await b.proposeFor('seed');
      t.advance(30_000);
    }
    expect((await t.open()).map((action) => action.id)).toEqual(['a1']);
    expect(t.proposed).toHaveLength(1);

    ownPlan = plan('src', ['t2']);
    await a.proposeFor('seed');
    expect((await t.open()).map((action) => action.id)).toEqual(['a2']);
  });

  it('stores the monitor that proposed in its own field and reads ownership from it', async () => {
    const t = setup();
    await monitor(t, () => [plan()], 'a', undefined, 'monitor-1').proposeFor('seed');
    const stored = (await t.store.getPlacementAction('a1'))!.action;
    expect(stored).toMatchObject({ proposedBy: 'monitor-1', loadBefore: null });

    const other = monitor(t, () => [plan()], 'b', undefined, 'monitor-2');
    await t.store.createPlacementAction(
      {
        ...stored,
        id: 'foreign',
        sourceShardId: 'src2',
        proposedBy: 'monitor-9',
        loadBefore: { monitorId: 'monitor-2' },
      },
      [],
    );
    t.owners.ids = ['src', 't1', 't2', 'quiet'];
    t.advance(30_000);
    await other.proposeFor('seed');

    expect((await t.open()).map((action) => action.id).sort()).toEqual(['a1', 'foreign']);
  });

  it('expires its own proposal after a restart once the source failed over', async () => {
    const t = setup();
    t.setSettings({ maxMigrationsPerHour: 2 });
    await monitor(t, () => [plan()], 'a', undefined, 'monitor-1').proposeFor('seed');

    const restarted = monitor(t, () => [plan('src-new')], 'b', undefined, 'monitor-1');
    t.owners.ids = ['src-new', 't1', 't2', 'quiet'];
    t.advance(30_000);
    await restarted.proposeFor('seed');

    expect((await t.store.getPlacementAction('a1'))?.action).toMatchObject({
      state: 'expired',
      message: 'No current plan includes these moves.',
    });
    expect((await t.open()).map((action) => [action.id, action.sourceShardId])).toEqual([
      ['b1', 'src-new'],
    ]);
  });
});

describe('trimPlan', () => {
  it('keeps the first moves and moves the load of the dropped ones back', () => {
    const trimmed = trimPlan(plan(), 1, 1.25);
    expect(trimmed.moves.map((each) => each.targetShardId)).toEqual(['t1']);
    expect(
      trimmed.projection.map((row) => [row.shardId, row.role, row.after.cpuUsecPerSecond]),
    ).toEqual([
      ['src', 'source', 4000],
      ['t1', 'target', 2000],
      ['t2', 'other', 1000],
      ['quiet', 'other', 2000],
    ]);
    expect(trimmed.medianAfter).toBe(2000);
    expect(trimmed.projection[0].after.ratio).toBe(hotShardRatio(4000, 2000));
    expect(trimmed.projection[2].after.share).toBe(1000 / 9000);
    expect(trimmed.effect).toBe(hotShardRatio(4000, 2000) <= 1.25 ? 'resolves' : 'headroom');
  });

  it('takes the median over the slot owners and the targets of the kept moves', () => {
    const load = (cpu: number) => ({ cpuUsecPerSecond: cpu, share: 0, ratio: 0 });
    const source = plan();
    const trimmed = trimPlan(
      {
        ...source,
        projection: [
          { ...source.projection[0], hadSlots: true },
          { ...source.projection[1], hadSlots: true },
          { ...source.projection[2], hadSlots: false },
          { ...source.projection[3], before: load(3000), after: load(3000), hadSlots: true },
          {
            shardId: 'empty',
            nodeAddr: 'empty:6379',
            role: 'other',
            before: load(500),
            after: load(500),
            hadSlots: false,
          },
        ],
      },
      1,
      1.25,
    );

    expect(trimmed.medianAfter).toBe(3000);
    expect(trimmed.projection[0].after.ratio).toBe(hotShardRatio(4000, 3000));
  });

  it('drops the warnings of the targets it trims', () => {
    const source = plan();
    const trimmed = trimPlan(
      {
        ...source,
        warnings: [
          ...source.warnings,
          { code: 'target_memory', shardId: 't1', memoryShare: 0.9 },
          { code: 'target_memory', shardId: 't2', memoryShare: 0.9 },
          { code: 'memory_unknown', shardId: 't2' },
          { code: 'memory_unlimited', shardId: 't2' },
        ],
      },
      1,
      1.25,
    );

    expect(trimmed.warnings).toEqual([
      { code: 'source_fork', shardId: 'src' },
      { code: 'fewer_replicas', shardId: 't1' },
      { code: 'target_memory', shardId: 't1', memoryShare: 0.9 },
    ]);
  });

  it('returns the plan as it is when every move is kept', () => {
    const whole = plan();
    expect(trimPlan(whole, 2, 1.25)).toBe(whole);
  });
});
