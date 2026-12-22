import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementGateResult,
  type PlacementMode,
  type PlacementSettings,
  type PlacementStep,
} from '@betterdb/shared';
import type { ActivityInput } from '@app/activity/activity.service';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import { REBALANCE_FOLLOW_MS, type RunReport } from '../../anomaly-detection/slot-rebalance-run';
import {
  PlacementRunner,
  type SlotMoveCall,
  type SlotMoveNode,
  type SlotMovePort,
} from '../placement-runner';
import {
  stepsOf,
  PLACEMENT_APPROVED_START_MS,
  PLACEMENT_STEP_BLOCKED_MS,
  PLACEMENT_STEP_PAUSE_MS,
} from '../placement-steps';
import { SYSTEM_APPROVER, SYSTEM_PLACEMENT_ACTOR } from '../placement-actor';
import { PLACEMENT_ROLLBACK_BLOCKED_MS } from '../placement-rollback';
import { PLACEMENT_BUDGET_USED } from '../placement-gate';
import { autoDropReason } from '../placement-auto';
import { PLACEMENT_HTTP_STATUS, placementRefusal } from '../placement-http';

const START = Date.UTC(2026, 10, 29, 12, 0);
const MINUTE = 60_000;
const ACTOR = { userId: 'u1', email: 'ops@example.com', via: 'session' as const, tokenId: null };
const POLICY = { mode: 'approve' as const, settings: defaultPlacementSettings(), version: 1 };

const move = (targetShardId: string, ranges: Array<[number, number]>) => ({
  targetShardId,
  targetAddr: `${targetShardId}:6379`,
  ranges,
  slotCount: ranges.reduce((total, [start, end]) => total + end - start + 1, 0),
  keyCount: 100,
  cpuUsecPerSecond: 1000,
  shareOfShard: 0.1,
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
  ],
  medianBefore: 2000,
  medianAfter: 2400,
  warnings: [],
  plannedAfter: [],
  support: 'valkey_atomic',
});

const node = (id: string, slots: number[][]): SlotMoveNode => ({
  id,
  address: `${id}:6379`,
  role: 'master',
  state: 'healthy',
  slots,
});

const empty = (): RunReport => ({ jobViews: [], finishedJobs: [], failed: [] });

const storedPolicy = (settings: Partial<PlacementSettings> = {}) => ({
  settings: { ...defaultPlacementSettings(), ...settings },
  version: 1,
  invalid: null,
  mode: 'approve' as const,
});

const autoActionOf = (id: string, autoPlan: RebalancePlan, at: number): PlacementAction => ({
  id,
  connectionId: 'seed',
  clusterNodes: [autoPlan.sourceShardId, ...autoPlan.moves.map((each) => each.targetShardId)],
  kind: 'spread',
  state: 'approved',
  modeAtCreation: 'auto',
  plan: autoPlan,
  settingsSnapshot: defaultPlacementSettings(),
  policyVersion: 1,
  gateDecisions: [],
  approvedBy: SYSTEM_APPROVER,
  proposedBy: 'monitor-1',
  loadBefore: null,
  loadProjected: { projectedRatio: 1.2 },
  loadMeasured: null,
  verdict: null,
  sourceShardId: autoPlan.sourceShardId,
  rollbackOf: null,
  rolledBackBy: null,
  createdAt: at,
  approvedAt: at,
  startedAt: null,
  endedAt: null,
  verifiedAt: null,
  anomalyEventIds: [],
  message: null,
});

class FakePort implements SlotMovePort {
  plans = new Map<string, RebalancePlan>();
  nodes: SlotMoveNode[] = [
    node('src', [[0, 100]]),
    node('t1', [[200, 300]]),
    node('t2', [[400, 500]]),
    node('t3', [[600, 700]]),
  ];
  report: RunReport = empty();
  sends: Array<{ source: string; targetNodeId: string; ranges: Array<[number, number]> }> = [];
  cancels: string[] = [];
  reply: () => Promise<SlotMoveCall> = async () => ({ status: 'sent' });
  started: string[] = [];
  ended: string[] = [];
  raised: Array<{ connectionId: string; actionId: string; step: number }> = [];
  resolved: string[][] = [];
  endedActions: string[] = [];
  outcomes: Array<{ id: string; state: string; rollback?: string }> = [];
  movedBack: PlacementAction[] = [];
  announced: PlacementAction[] = [];
  pings = new Map<string, number | null | 'unlisted' | 'no_slot' | 'not_kept' | 'in_flight'>();
  pinged: string[] = [];
  kept: Array<Array<{ connectionId: string; nodeId: string }>> = [];
  pingKept: Set<string> | null = null;
  tripped: Array<{ connectionId: string; actionId: string; message: string }> = [];
  slotCpu = new Map<string, number>();
  readExportState?: SlotMovePort['readExportState'];
  readExportLimit?: SlotMovePort['readExportLimit'];

  seedOf(connectionId: string) {
    return connectionId.startsWith('seed') ? 'seed' : connectionId;
  }
  knows() {
    return true;
  }
  async prepareSlotMove(connectionId: string, shardId: string) {
    const ready = this.plans.get(shardId) ?? plan(shardId);
    return {
      status: 'ready' as const,
      plan: ready,
      nodes: this.nodes,
      jobsBefore: [],
      bytesPerKey: 50 as number | null,
    };
  }
  async readSlotMoves(_connectionId?: string) {
    return { report: this.report, nodes: this.nodes };
  }
  async sendMigrateSlots(
    _connectionId: string,
    source: SlotMoveNode,
    sent: { targetNodeId: string; ranges: Array<[number, number]> },
  ) {
    this.sends.push({ source: source.id, ...sent });
    return this.reply();
  }
  async cancelSlotMigrations(_connectionId: string, source: SlotMoveNode): Promise<SlotMoveCall> {
    this.cancels.push(source.id);
    return { status: 'sent' };
  }
  refusePlan() {}
  cancelBlocker() {
    return null;
  }
  slotMoveStarted(connectionId: string) {
    this.started.push(connectionId);
  }
  slotMoveEnded(connectionId: string) {
    this.ended.push(connectionId);
  }
  sampleOf() {
    return null;
  }
  slotCpuOf(_connectionId: string, nodeId: string) {
    return this.slotCpu.get(nodeId) ?? null;
  }
  async placementActionStarted(connectionId: string, action: PlacementAction, step: PlacementStep) {
    this.raised.push({ connectionId, actionId: action.id, step: step.index });
    return `event-${this.raised.length}`;
  }
  async placementStartSaved(action: PlacementAction) {
    return this.raised.some((each) => each.actionId === action.id);
  }
  async placementActionEnded(action: PlacementAction) {
    this.endedActions.push(action.id);
    if (action.anomalyEventIds.length > 0) this.resolved.push(action.anomalyEventIds);
  }
  async placementActionOutcome(action: PlacementAction, rollback?: PlacementAction) {
    const movedBack = rollback ?? (action.kind === 'rollback' ? action : null);
    if (movedBack) this.movedBack.push(movedBack);
    this.announced.push(action);
    this.outcomes.push({
      id: action.id,
      state: action.state,
      ...(rollback ? { rollback: rollback.id } : {}),
    });
  }
  async pingNode(connectionId: string, nodeId: string) {
    if (this.pingKept && !this.pingKept.has(`${this.seedOf(connectionId)} ${nodeId}`)) {
      return 'not_kept' as const;
    }
    this.pinged.push(nodeId);
    const rtt = this.pings.get(nodeId);
    return rtt === undefined ? 1 : rtt;
  }
  async placementGuardTripped(connectionId: string, action: PlacementAction, message: string) {
    this.tripped.push({ connectionId, actionId: action.id, message });
  }
  keepPingClients(nodes: ReadonlyArray<{ connectionId: string; nodeId: string }>) {
    this.kept.push(nodes.map((node) => ({ ...node })));
    this.pingKept = new Set(
      nodes.map(({ connectionId, nodeId }) => `${this.seedOf(connectionId)} ${nodeId}`),
    );
  }
}

describe('PlacementRunner', () => {
  let store: MemoryAdapter;
  let port: FakePort;
  let now: number;
  let wallShift: number;
  let ids: number;
  let audits: ActivityInput[];
  let warnings: string[];
  let lagged: Set<number>;
  let delays: number[];
  let guarded: boolean[];
  let onGuarded: ((guarded: boolean) => void) | null;
  let loopDelay: ((reader: string | undefined) => number | undefined) | null;
  let verifying: boolean[];
  let debugs: string[];

  const runner = (on = port, monitorId?: string) => {
    const made = new PlacementRunner({
      store,
      port: on,
      monitorId,
      now: () => now + wallShift,
      clock: () => now,
      newId: () => `action-${++ids}`,
      audit: (input) => audits.push(input),
      warn: (message) => warnings.push(message),
      debug: (message) => debugs.push(message),
      loopDelayMs: (reader) =>
        loopDelay?.(reader) ?? delays.shift() ?? (lagged.has(now) ? 150 : 0),
      onGuarded: (each) => {
        guarded.push(each);
        onGuarded?.(each);
      },
      onVerifying: (each) => verifying.push(each),
    });
    made.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
    return made;
  };

  const confirmed = (source = 'src') =>
    (port.plans.get(source) ?? plan(source)).moves.map(({ targetShardId, ranges }) => ({
      targetShardId,
      ranges,
    }));

  beforeEach(async () => {
    store = new MemoryAdapter();
    await store.initialize();
    port = new FakePort();
    now = START;
    wallShift = 0;
    ids = 0;
    audits = [];
    warnings = [];
    lagged = new Set();
    delays = [];
    guarded = [];
    onGuarded = null;
    loopDelay = null;
    verifying = [];
    debugs = [];
  });

  it('raises a placement_action event for the first step and records its start for the person', async () => {
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(port.raised).toEqual([{ connectionId: 'seed-a', actionId: 'action-1', step: 0 }]);
    expect((await store.getPlacementAction('action-1'))?.action.anomalyEventIds).toEqual([
      'event-1',
    ]);
    expect(audits).toEqual([
      {
        actor: ACTOR,
        action: 'placement.action.start',
        statusCode: 200,
        ip: '',
        connectionId: 'seed-a',
        targetType: 'placement_action',
        targetId: 'action-1',
        details: {
          step: 0,
          sourceShardId: 'src',
          targetShardId: 't1',
          slots: 10,
          outcome: 'sent',
          loadProjected: { projectedRatio: 1.2 },
          loadMeasured: null,
        },
      },
    ]);
  });

  it('keeps the event of an action that moved to verifying while the event was raised', async () => {
    port.plans.set('src', plan('src', ['t1']));
    const held: { release?: () => void } = {};
    const raise = port.placementActionStarted.bind(port);
    port.placementActionStarted = async (...args) => {
      await new Promise<void>((resolve) => {
        held.release = resolve;
      });
      return raise(...args);
    };
    const running = runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    for (let i = 0; i < 20 && !held.release; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const other = new FakePort();
    other.nodes = port.nodes.map((each) =>
      each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
    );
    now += 10_000;
    const follower = runner(other);
    await follower.followRuns('seed-a');
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('verifying');

    held.release?.();
    await running;

    expect((await store.getPlacementAction('action-1'))?.action.anomalyEventIds).toEqual([
      'event-1',
    ]);
    now += 11 * MINUTE;
    await follower.tick();
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('inconclusive');
    expect(other.resolved).toEqual([['event-1']]);
  });

  it('records a refused start with the reply and raises no event', async () => {
    port.reply = async () => ({ status: 'reply_error', message: 'ERR busy' });

    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(port.raised).toEqual([]);
    expect(port.resolved).toEqual([]);
    expect(audits).toEqual([
      expect.objectContaining({
        action: 'placement.action.start',
        statusCode: 502,
        details: expect.objectContaining({ outcome: 'reply_error', message: 'ERR busy' }),
      }),
    ]);
  });

  it('stores an approved action, locks its nodes and sends only the first step', async () => {
    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result.status).toBe('started');
    expect(port.sends).toEqual([{ source: 'src', targetNodeId: 't1', ranges: [[0, 9]] }]);
    const stored = await store.getPlacementAction('action-1');
    expect(stored?.action).toMatchObject({
      connectionId: 'seed',
      state: 'running',
      clusterNodes: ['src', 't1', 't2'],
      approvedBy: { source: 'ui', userId: 'u1', via: 'session' },
      modeAtCreation: 'approve',
      policyVersion: 1,
      loadProjected: { projectedRatio: 1.2 },
    });
    expect(stored?.steps.map((step) => step.state)).toEqual(['running', 'planned']);
    expect(stored?.steps[0]).toMatchObject({ bytesEstimated: 5000, keysMoved: 100 });
  });

  it('blocks a run whose key sizes cannot be read and stores nothing', async () => {
    const prepare = port.prepareSlotMove.bind(port);
    port.prepareSlotMove = async (...args) => ({ ...(await prepare(...args)), bytesPerKey: null });

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result).toEqual({
      status: 'blocked',
      blockedBy: 'gate',
      blockers: [expect.objectContaining({ kind: 'unknown', scope: 'cluster' })],
    });
    expect(port.sends).toEqual([]);
    expect(await store.listOpenPlacementActions()).toEqual([]);
  });

  it('answers started when another monitor starts the action first', async () => {
    const transition = store.transitionPlacementAction.bind(store);
    jest.spyOn(store, 'transitionPlacementAction').mockImplementationOnce(async (...args) => {
      await transition(...args);
      return null;
    });

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result).toEqual({ status: 'started', run: expect.any(Object) });
    expect(port.sends).toEqual([]);
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('running');
  });

  it('answers refused with the reason when another monitor ended the action before it started', async () => {
    const transition = store.transitionPlacementAction.bind(store);
    jest.spyOn(store, 'transitionPlacementAction').mockImplementationOnce(async (...args) => {
      await transition(args[0], ['approved'], {
        state: 'expired',
        message: 'The run did not start within a minute of its approval.',
      });
      return null;
    });

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result).toEqual({
      status: 'refused',
      message: 'The run did not start within a minute of its approval.',
    });
    expect(port.sends).toEqual([]);
  });

  it('leaves a step another runner claimed again alone when its own give-back comes late', async () => {
    port.plans.set('src', plan('src', ['t1']));
    const since = store.placementStepsSince.bind(store);
    let stolen = false;
    jest.spyOn(store, 'placementStepsSince').mockImplementation(async (...args) => {
      const read = await store.getPlacementAction('action-1');
      if (stolen || read?.steps[0].state !== 'sending') return since(...args);
      stolen = true;
      await store.updatePlacementStep('action-1', 0, ['sending'], {
        state: 'planned',
        sendingAt: null,
        jobsBefore: null,
      });
      await store.claimPlacementStep('action-1', 0, { jobsBefore: [], sendingAt: now + 5 });
      throw new Error('storage down');
    });

    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(port.sends).toEqual([]);
    const stored = await store.getPlacementAction('action-1');
    expect(stored?.steps[0]).toMatchObject({ state: 'sending', sendingAt: now + 5 });
  });

  describe('with an action left approved by a monitor that stopped before starting it', () => {
    beforeEach(() => {
      jest
        .spyOn(store, 'transitionPlacementAction')
        .mockImplementationOnce(() => new Promise(() => undefined));
      void runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    });

    const settled = async () => {
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    it('never sends a person-approved action from a tick and expires it once it is late', async () => {
      await settled();
      const other = new FakePort();
      const follower = runner(other);

      await follower.tick();
      now += PLACEMENT_APPROVED_START_MS - 1;
      await follower.tick();
      expect(other.sends).toEqual([]);
      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('approved');

      now += 1;
      await follower.tick();

      expect(other.sends).toEqual([]);
      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action).toMatchObject({ state: 'expired' });
      expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
    });

    it('leaves every step of an action another monitor started while it was being expired', async () => {
      await settled();
      jest.restoreAllMocks();
      const transition = store.transitionPlacementAction.bind(store);
      const update = store.updatePlacementStep.bind(store);
      const claim = store.claimPlacementStep.bind(store);
      let startedElsewhere = false;
      const startElsewhere = async () => {
        if (startedElsewhere) return;
        startedElsewhere = true;
        await transition('action-1', ['approved'], { state: 'running', startedAt: now });
        await claim('action-1', 0, { jobsBefore: [], sendingAt: now });
      };
      jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
        if (args[2].state === 'expired') await startElsewhere();
        return transition(...args);
      });
      jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (...args) => {
        if (args[3].state === 'cancelled') await startElsewhere();
        return update(...args);
      });
      const other = new FakePort();
      now += PLACEMENT_APPROVED_START_MS;

      await runner(other).tick();

      expect(startedElsewhere).toBe(true);
      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('running');
      expect(stored?.steps.map((step) => step.state)).toEqual(['sending', 'planned']);
      expect(other.sends).toEqual([]);
    });

    it('still starts an action the autopilot approved', async () => {
      await settled();
      jest.restoreAllMocks();
      const held = (store as unknown as { placementActions: Map<string, PlacementAction> })
        .placementActions;
      const stored = held.get('action-1') as PlacementAction;
      held.set('action-1', {
        ...stored,
        approvedBy: {
          source: 'system',
          userId: 'system:placement',
          email: 'placement-autopilot',
          via: 'system',
          tokenId: null,
        },
      });
      const other = new FakePort();

      await runner(other).tick();

      expect(other.sends).toEqual([{ source: 'src', targetNodeId: 't1', ranges: [[0, 9]] }]);
    });
  });

  it('counts a step sent from one connection in the budget of every connection on its seed', async () => {
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(await one.budgetOf(port.seedOf('seed-b'))).toEqual({ jobsUsed: 1, bytesUsed: 5000 });
    expect(one.stepRunning('seed-b')).toBe(true);
    expect(one.actionOpen('seed-b')).toBe(true);
  });

  it('sends once when two runners on one store start the same move together', async () => {
    const other = new FakePort();
    const results = await Promise.all([
      runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY),
      runner(other).run('seed-a', 'src', confirmed(), ACTOR, POLICY),
    ]);

    expect(results.map((each) => each.status).sort()).toEqual(['open_action', 'started']);
    expect(port.sends.length + other.sends.length).toBe(1);
    const open = (await store.listOpenPlacementActions()).map((each) => each.id);
    expect(open).toHaveLength(1);
    expect(results.find((each) => each.status === 'open_action')).toEqual({
      status: 'open_action',
      actionId: open[0],
      state: expect.stringMatching(/^(approved|running)$/),
    });
  });

  it('runs a plan by hand in Auto beside an Auto action on other nodes, as in Approve', async () => {
    const otherPlan = plan('src2', ['t3']);
    await store.createPlacementAction(
      autoActionOf('auto-1', otherPlan, now),
      stepsOf('auto-1', otherPlan, (each) => each.keyCount * 10),
    );

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, {
      ...POLICY,
      mode: 'auto',
    });

    expect(result.status).toBe('started');
  });

  describe('with one migration left in the hour', () => {
    const tight = {
      ...POLICY,
      settings: { ...defaultPlacementSettings(), maxMigrationsPerHour: 1 },
    };

    beforeEach(() => {
      port.plans.set('src', plan('src', ['t1']));
      port.plans.set('t2', plan('t2', ['t3']));
    });

    it('gives back the claim of a step sent after the budget ran out and expires its action', async () => {
      const other = new FakePort();
      other.plans = port.plans;
      const create = store.createPlacementAction.bind(store);
      jest.spyOn(store, 'createPlacementAction').mockImplementationOnce(async (action, steps) => {
        const first = await runner(other).run('seed-a', 'src', confirmed(), ACTOR, tight);
        expect(first.status).toBe('started');
        return create(action, steps);
      });

      const second = await runner().run('seed-a', 't2', confirmed('t2'), ACTOR, tight);

      expect(second).toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          { kind: 'budget', scope: 'cluster', detail: 'The hourly migration budget is used up.' },
        ],
      });
      expect(port.sends).toHaveLength(0);
      expect(other.sends).toHaveLength(1);
      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action).toMatchObject({
        state: 'expired',
        message: 'The hourly migration budget is used up.',
      });
      expect(stored?.steps[0]).toMatchObject({ state: 'cancelled', sendingAt: null });
      expect(await runner().budgetOf('seed')).toEqual({ jobsUsed: 1, bytesUsed: 5000 });
    });

    it('keeps listing a run that started and then expired because the budget ran out', async () => {
      const other = new FakePort();
      other.plans = port.plans;
      const create = store.createPlacementAction.bind(store);
      jest.spyOn(store, 'createPlacementAction').mockImplementationOnce(async (action, steps) => {
        await runner(other).run('seed-a', 'src', confirmed(), ACTOR, tight);
        return create(action, steps);
      });
      await runner().run('seed-a', 't2', confirmed('t2'), ACTOR, tight);
      expect((await store.getPlacementAction('action-1'))?.action).toMatchObject({
        state: 'expired',
        startedAt: expect.any(Number),
      });

      const runs = await runner().followRuns('seed-a');

      expect(runs.map((run) => run.sourceShardId).sort()).toEqual(['src', 't2']);
    });

    it('blocks a first step before storing it when its bytes take the hour over the byte cap', async () => {
      const atCap = {
        ...POLICY,
        settings: { ...defaultPlacementSettings(), maxBytesPerHour: 5_000 },
      };
      expect((await runner().run('seed-a', 'src', confirmed(), ACTOR, atCap)).status).toBe(
        'started',
      );
      expect(await runner().budgetOf('seed')).toEqual({ jobsUsed: 1, bytesUsed: 5000 });

      const second = await runner().run('seed-a', 't2', confirmed('t2'), ACTOR, atCap);

      expect(second).toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          { kind: 'budget', scope: 'cluster', detail: 'The hourly migration budget is used up.' },
        ],
      });
      expect(port.sends).toHaveLength(1);
      expect(await store.getPlacementAction('action-2')).toBeNull();
    });

    it('sends the claim the store ordered first when two runners claim at the same moment', async () => {
      const other = new FakePort();
      other.plans = port.plans;
      const claim = store.claimPlacementStep.bind(store);
      const waiting: Array<() => void> = [];
      jest.spyOn(store, 'claimPlacementStep').mockImplementation(async (...args) => {
        if (waiting.length < 2) {
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === 2) waiting.forEach((each) => each());
          });
        }
        return claim(...args);
      });

      const results = await Promise.all([
        runner().run('seed-a', 'src', confirmed(), ACTOR, tight),
        runner(other).run('seed-a', 't2', confirmed('t2'), ACTOR, tight),
      ]);

      expect(waiting).toHaveLength(2);
      expect(port.sends.length + other.sends.length).toBe(1);
      expect(results.map((each) => each.status).sort()).toEqual(['blocked', 'started']);
    });

    it('never sends two steps when two runners spend the last migration together', async () => {
      const other = new FakePort();
      other.plans = port.plans;
      await Promise.all([
        runner().run('seed-a', 'src', confirmed(), ACTOR, tight),
        runner(other).run('seed-a', 't2', confirmed('t2'), ACTOR, tight),
      ]);

      expect(port.sends.length + other.sends.length).toBeLessThanOrEqual(1);
      expect((await runner().budgetOf('seed')).jobsUsed).toBe(
        port.sends.length + other.sends.length,
      );
    });

    it('counts a step another runner claimed later in the same millisecond', async () => {
      const other = new FakePort();
      other.plans = port.plans;
      const held: { release?: () => void } = {};
      const claim = store.claimPlacementStep.bind(store);
      const spy = jest
        .spyOn(store, 'claimPlacementStep')
        .mockImplementationOnce(async (...args) => {
          await new Promise<void>((resolve) => {
            held.release = resolve;
          });
          return claim(...args);
        });
      const first = runner().run('seed-a', 'src', confirmed(), ACTOR, tight);
      for (let i = 0; i < 20 && !held.release; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      spy.mockRestore();

      expect((await runner(other).run('seed-a', 't2', confirmed('t2'), ACTOR, tight)).status).toBe(
        'started',
      );
      held.release?.();

      expect((await first).status).toBe('blocked');
      expect(port.sends.length + other.sends.length).toBe(1);
    });

    it('sends a later step under the budget the policy has now, not the one the action started with', async () => {
      port.plans.set('src', plan('src', ['t1', 't2']));
      const one = runner();
      one.setGate(
        async () => ({ allowed: true, blockers: [], warnings: [] }),
        async () => storedPolicy(),
      );
      await one.run('seed-a', 'src', confirmed(), ACTOR, tight);
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed-a');
      port.report = empty();
      port.nodes = port.nodes.map((each) =>
        each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
      );
      now += 10_000;
      await one.followRuns('seed-a');

      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();

      expect(port.sends).toHaveLength(2);
    });
  });

  describe('when another runner sends after the first step was stored', () => {
    const capped = (maxBytesPerHour: number) => ({
      ...POLICY,
      settings: { ...defaultPlacementSettings(), maxBytesPerHour },
    });
    let other: FakePort;

    beforeEach(() => {
      port.plans.set('src', plan('src', ['t1']));
      port.plans.set('t2', plan('t2', ['t3']));
      other = new FakePort();
      other.plans = port.plans;
      const create = store.createPlacementAction.bind(store);
      jest.spyOn(store, 'createPlacementAction').mockImplementationOnce(async (action, steps) => {
        const first = await runner(other).run(
          'seed-a',
          'src',
          confirmed(),
          ACTOR,
          capped(action.settingsSnapshot.maxBytesPerHour),
        );
        expect(first.status).toBe('started');
        return create(action, steps);
      });
    });

    it('claims a step whose bytes take the hour over the byte cap and gives it back unsent', async () => {
      const claims = jest.spyOn(store, 'claimPlacementStep');

      const second = await runner().run('seed-a', 't2', confirmed('t2'), ACTOR, capped(9_999));

      expect(second.status).toBe('blocked');
      expect(claims.mock.calls.map(([id]) => id)).toEqual(['action-2', 'action-1']);
      expect(port.sends).toHaveLength(0);
      expect(other.sends).toHaveLength(1);
      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('expired');
    });

    it('sends a step whose bytes fill the byte cap exactly', async () => {
      const second = await runner().run('seed-a', 't2', confirmed('t2'), ACTOR, capped(10_000));

      expect(second.status).toBe('started');
      expect(port.sends).toHaveLength(1);
      expect(other.sends).toHaveLength(1);
    });
  });

  it('answers started when the reply to MIGRATESLOTS is lost and storing what follows throws', async () => {
    port.reply = async () => ({
      status: 'maybe_sent',
      message: 'The connection closed; the migration may still have started',
    });
    port.slotMoveStarted = () => {
      throw new Error('boom');
    };

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result.status).toBe('started');
    expect(port.sends).toHaveLength(1);
  });

  it('checks a later step again when another runner dropped the step this runner checked', async () => {
    port.plans.set('src', plan('src', ['t1', 't2', 't3']));
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    port.report = empty();
    port.nodes = port.nodes.map((each) =>
      each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
    );
    now += 10_000;
    await one.followRuns('seed-a');
    now += PLACEMENT_STEP_PAUSE_MS;
    const checked: number[] = [];
    const allowed = { allowed: true, blockers: [], warnings: [] };
    one.setGate(async (action, step) => {
      checked.push(step.index);
      if (step.index === 1) {
        await store.updatePlacementStep(action.id, 1, ['planned'], {
          state: 'cancelled',
          job: { state: 'cancelled', message: 'Dropped by another runner.' },
          endedAt: now,
        });
        const decisions = (await store.getPlacementAction(action.id))!.action.gateDecisions;
        await store.transitionPlacementAction(
          action.id,
          ['running'],
          {
            state: 'running',
            gateDecisions: [...decisions, { at: now, stepIndex: 1, result: allowed }],
          },
          { gateDecisions: decisions.length },
        );
      }
      return allowed;
    });

    await one.tick();
    expect(port.sends.map((sent) => sent.targetNodeId)).toEqual(['t1']);

    now += MINUTE;
    await one.tick();
    expect(checked).toEqual([1, 2]);
    expect(port.sends.map((sent) => sent.targetNodeId)).toEqual(['t1', 't3']);
  });

  it('keeps the poll going when following a live step cannot read storage', async () => {
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    jest.spyOn(store, 'listOpenPlacementActions').mockRejectedValueOnce(new Error('storage down'));

    await expect(one.followOnPoll('seed-a', {})).resolves.toBeUndefined();
    expect(warnings.join('\n')).toContain('storage down');
  });

  it('sends nothing for a move whose connection was removed while it was stored', async () => {
    const one = runner();
    const create = store.createPlacementAction.bind(store);
    store.createPlacementAction = async (action, steps) => {
      const created = await create(action, steps);
      port.knows = () => false;
      await one.connectionRemoved('seed');
      return created;
    };

    await expect(one.run('seed-a', 'src', confirmed(), ACTOR, POLICY)).resolves.toMatchObject({
      status: 'refused',
    });

    expect(port.sends).toEqual([]);
    expect((await store.getPlacementAction('action-1'))?.action).toMatchObject({
      state: 'expired',
      message: 'The connection was removed while this action was open.',
    });
  });

  it('ends the open actions of a removed connection on a later tick when storage failed at removal', async () => {
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    jest.spyOn(store, 'listOpenPlacementActions').mockRejectedValueOnce(new Error('storage down'));

    await one.connectionRemoved('seed');
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('running');

    port.knows = () => false;
    await one.tick();

    expect((await store.getPlacementAction('action-1'))?.action).toMatchObject({
      state: 'failed',
      message: 'The connection was removed while this action was open.',
    });
    expect(port.sends).toHaveLength(1);
  });

  it('closes the event of an action whose stored link was lost in a restart', async () => {
    const transition = store.transitionPlacementAction.bind(store);
    const spy = jest
      .spyOn(store, 'transitionPlacementAction')
      .mockImplementation(async (id, from, patch, expect) => {
        if (patch.anomalyEventIds) throw new Error('disk full');
        return transition(id, from, patch, expect);
      });
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    spy.mockRestore();
    const restarted = new FakePort();

    await runner(restarted).connectionRemoved('seed');

    expect(restarted.endedActions).toEqual(['action-1']);
  });

  it('closes the saved event when the link write throws after another runner ended the action', async () => {
    const transition = store.transitionPlacementAction.bind(store);
    jest
      .spyOn(store, 'transitionPlacementAction')
      .mockImplementation(async (id, from, patch, expect) => {
        if (patch.anomalyEventIds) {
          await transition(id, ['running'], { state: 'failed', message: 'Ended elsewhere.' });
          throw new Error('disk full');
        }
        return transition(id, from, patch, expect);
      });

    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(port.resolved).toEqual([['event-1']]);
  });

  it('asks again on a later tick to close the events of an action when closing them failed', async () => {
    port.plans.set('src', plan('src', ['t1']));
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    const close = port.placementActionEnded.bind(port);
    port.placementActionEnded = jest
      .fn()
      .mockRejectedValueOnce(new Error('storage down'))
      .mockImplementation(close);
    await one.connectionRemoved('seed');
    expect(port.resolved).toEqual([]);

    await one.tick();

    expect(port.resolved).toEqual([['event-1']]);
    expect(warnings.join('\n')).toContain('storage down');
  });

  it('blocks a run with an unknown blocker when the budget cannot be read before storing it', async () => {
    jest
      .spyOn(store, 'placementStepsSince')
      .mockRejectedValueOnce(new Error('budget read timed out'));

    await expect(runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY)).resolves.toEqual({
      status: 'blocked',
      blockedBy: 'gate',
      blockers: [
        { kind: 'unknown', scope: 'cluster', detail: 'Could not read the hourly budget.' },
      ],
    });
    expect(await store.getPlacementAction('action-1')).toBeNull();
    expect(port.sends).toHaveLength(0);
    expect(warnings.join('\n')).toContain('budget read timed out');
  });

  it('refuses up front a move whose bytes alone are more than an hour allows', async () => {
    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, {
      ...POLICY,
      settings: { ...defaultPlacementSettings(), maxBytesPerHour: 4_999 },
    });

    expect(result).toEqual({
      status: 'blocked',
      blockedBy: 'gate',
      blockers: [
        {
          kind: 'budget',
          scope: 'cluster',
          detail:
            'This move would copy about 5000 bytes, more than the 4999 bytes maxBytesPerHour allows in an hour.',
        },
      ],
    });
    expect(port.sends).toEqual([]);
    expect(await store.listOpenPlacementActions()).toEqual([]);
  });

  it('answers that the move may have started when the reply to MIGRATESLOTS is lost', async () => {
    const lost = 'The connection closed; the migration may still have started';
    port.reply = async () => ({ status: 'maybe_sent', message: lost });

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result.status).toBe('started');
    const stored = await store.getPlacementAction('action-1');
    expect(stored?.action.state).toBe('running');
    expect(stored?.steps[0].job?.message).toBe(lost);
    expect(result.status === 'started' && result.run.jobs[0].message).toBe(lost);
  });

  it('cancels the node when a cancel lands during MIGRATESLOTS and storing the send throws', async () => {
    const other = new FakePort();
    port.reply = async () => {
      await runner(other).cancelSource('seed-a', 'src', ACTOR);
      return { status: 'sent' };
    };
    const update = store.updatePlacementStep.bind(store);
    jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (id, index, from, patch) => {
      if (patch.state === 'running') throw new Error('disk full');
      return update(id, index, from, patch);
    });

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result.status).toBe('started');
    expect(other.cancels).toEqual(['src']);
    expect(port.cancels).toEqual(['src']);
    const stored = await store.getPlacementAction('action-1');
    expect(stored?.steps[0].cancelAcceptedAt).not.toBeNull();
    expect(stored?.steps[1].state).toBe('cancelled');
  });

  it('blocks a second click on the same seed while the first run is starting', async () => {
    const one = runner();
    const results = await Promise.all([
      one.run('seed-a', 'src', confirmed(), ACTOR, POLICY),
      one.run('seed-b', 'src', confirmed(), ACTOR, POLICY),
    ]);

    expect(results[1]).toEqual({ status: 'blocked', blockedBy: 'migration_running' });
    expect(await store.getPlacementAction('action-2')).toBeNull();
  });

  it('refuses a plan that shares a node with a running action and stores it expired', async () => {
    port.plans.set('src2', plan('src2', ['t1']));
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    const result = await runner().run('seed-a', 'src2', confirmed('src2'), ACTOR, POLICY);

    expect(result).toEqual({ status: 'blocked', blockedBy: 'migration_running' });
    expect(port.sends).toHaveLength(1);
    const stored = await store.getPlacementAction('action-2');
    expect(stored?.action.state).toBe('expired');
    expect(stored?.steps.map((step) => step.job)).toEqual([
      { state: 'cancelled', message: 'Not sent: the action expired.' },
    ]);
  });

  it('frees the nodes of an action that ended, so the next run can lock them', async () => {
    port.reply = async () => ({ status: 'not_sent', message: 'Could not reach the hot shard' });
    const first = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    port.reply = async () => ({ status: 'sent' });

    const second = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(first).toEqual({ status: 'refused', message: 'Could not reach the hot shard' });
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(second.status).toBe('started');
    expect(await runner().budgetOf('seed')).toEqual({ jobsUsed: 1, bytesUsed: 5000 });
  });

  it('holds a step whose cancel is unanswered, so a refused cancel leaves the action running', async () => {
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    const held: { reply?: (call: SlotMoveCall) => void } = {};
    port.cancelSlotMigrations = async (_connectionId, source) => {
      port.cancels.push(source.id);
      return new Promise<SlotMoveCall>((resolve) => {
        held.reply = resolve;
      });
    };
    const cancelling = one.cancelSource('seed-a', 'src', ACTOR);
    for (let i = 0; i < 20 && !held.reply; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const other = new FakePort();
    other.nodes = port.nodes.map((each) =>
      each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
    );
    now += 5_000;
    await runner(other).followRuns('seed-a');
    expect((await store.getPlacementAction('action-1'))?.steps[0].state).toBe('running');

    held.reply?.({ status: 'reply_error', message: 'ERR refused' });
    await expect(cancelling).resolves.toMatchObject({ status: 'refused' });

    const stored = await store.getPlacementAction('action-1');
    expect(stored?.action.state).toBe('running');
    expect(stored?.steps.map((step) => step.state)).toEqual(['running', 'planned']);
    expect(stored?.steps[0].cancelRequestedAt).toBeNull();

    now += 5_000;
    await runner(other).followRuns('seed-a');
    expect((await store.getPlacementAction('action-1'))?.steps[0].state).toBe('done');
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('running');
  });

  it('cancels the node when a cancel lands while MIGRATESLOTS is on its way', async () => {
    const other = new FakePort();
    const answers: string[] = [];
    port.reply = async () => {
      answers.push((await runner(other).cancelSource('seed-a', 'src', ACTOR)).status);
      return { status: 'sent' };
    };

    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(answers).toEqual(['cancelling']);
    expect(other.cancels).toEqual(['src']);
    expect(port.cancels).toEqual(['src']);
    const stored = await store.getPlacementAction('action-1');
    expect(stored?.steps[0]).toMatchObject({ state: 'running' });
    expect(stored?.steps[0].cancelAcceptedAt).not.toBeNull();
    expect(stored?.steps[1].state).toBe('cancelled');
  });

  it('records a reply error as a failed action with the server reply', async () => {
    port.reply = async () => ({ status: 'reply_error', message: 'ERR slots busy' });

    const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    expect(result).toEqual({ status: 'refused', message: 'ERR slots busy', serverReply: true });
    const stored = await store.getPlacementAction('action-1');
    expect(stored?.action).toMatchObject({ state: 'failed', message: 'ERR slots busy' });
    expect(stored?.steps.map((step) => step.state)).toEqual(['failed', 'cancelled']);
    expect(stored?.steps[1].job).toEqual({
      state: 'cancelled',
      message: 'Not sent: the action failed.',
    });
  });

  it('adopts the job of a step killed between sending and the reply, and still counts it', async () => {
    port.reply = () => new Promise(() => {});
    void runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await store.getPlacementAction('action-1'))?.steps[0].state).toBe('sending');

    now += 2 * MINUTE;
    const restarted = new FakePort();
    restarted.report = {
      jobViews: [{ jobName: 'job-9', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
      finishedJobs: [],
      failed: [],
    };
    const after = runner(restarted);
    await after.recover();

    const stored = await store.getPlacementAction('action-1');
    expect(stored?.steps[0]).toMatchObject({
      state: 'running',
      job: { jobName: 'job-9', state: 'running' },
    });
    expect(stored?.action.state).toBe('running');
    expect(await after.budgetOf('seed')).toEqual({ jobsUsed: 1, bytesUsed: 5000 });
    expect(restarted.sends).toHaveLength(0);
    expect(restarted.raised).toEqual([{ connectionId: 'seed', actionId: 'action-1', step: 0 }]);
    expect(stored?.action.anomalyEventIds).toEqual(['event-1']);
  });

  it('leaves a sending step alone while it is inside the listing grace', async () => {
    port.reply = () => new Promise(() => {});
    void runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await new Promise((resolve) => setImmediate(resolve));

    now += 10_000;
    await runner(new FakePort()).recover();

    expect((await store.getPlacementAction('action-1'))?.steps[0].state).toBe('sending');
  });

  it('fails a sending step once its source stays unread past the listing grace', async () => {
    port.reply = () => new Promise(() => {});
    void runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await new Promise((resolve) => setImmediate(resolve));

    const failedOver = new FakePort();
    failedOver.report = { ...empty(), complete: false, jobsReadNodeIds: ['t1', 't2'] };
    const after = runner(failedOver);
    now += 2 * MINUTE;
    await after.recover();
    expect((await store.getPlacementAction('action-1'))?.steps[0].state).toBe('sending');

    now += MINUTE;
    await after.tick();

    const stored = await store.getPlacementAction('action-1');
    expect(stored?.steps[0]).toMatchObject({ state: 'failed', job: { state: 'unknown' } });
    expect(stored?.action.state).toBe('failed');
    expect(failedOver.sends).toHaveLength(0);
    expect(failedOver.raised).toEqual([]);
  });

  it('leaves a step another runner claimed again while recovery read the cluster', async () => {
    port.reply = () => new Promise(() => {});
    void runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await new Promise((resolve) => setImmediate(resolve));
    now += 2 * MINUTE;
    const restarted = new FakePort();
    restarted.readSlotMoves = async () => {
      await store.updatePlacementStep('action-1', 0, ['sending'], {
        state: 'planned',
        sendingAt: null,
        jobsBefore: null,
        claimOrder: null,
      });
      await store.claimPlacementStep('action-1', 0, { jobsBefore: [], sendingAt: now });
      return { report: empty(), nodes: restarted.nodes };
    };

    await runner(restarted).recover();

    expect((await store.getPlacementAction('action-1'))?.steps[0]).toMatchObject({
      state: 'sending',
      sendingAt: now,
      claimOrder: 2,
    });
  });

  it('expires a running action whose gate stays closed 30 minutes before any step moved', async () => {
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await store.updatePlacementStep('action-1', 0, null, {
      state: 'planned',
      sendingAt: null,
      startedAt: null,
      jobsBefore: null,
      job: null,
    });
    const later = runner();
    later.setGate(async () => ({
      allowed: false,
      blockers: [{ kind: 'budget', scope: 'cluster', detail: 'Budget used.' }],
      warnings: [],
    }));

    await later.tick();
    now += PLACEMENT_STEP_BLOCKED_MS;
    await later.tick();

    const stored = await store.getPlacementAction('action-1');
    expect(stored?.action).toMatchObject({
      state: 'expired',
      message: 'The gate stayed closed for 30 minutes before any step moved slots.',
    });
    expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
    expect(port.sends).toHaveLength(1);
  });

  it('keeps listing a run that expired after its gate stayed closed for 30 minutes', async () => {
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await store.updatePlacementStep('action-1', 0, null, {
      state: 'planned',
      sendingAt: null,
      startedAt: null,
      jobsBefore: null,
      job: null,
    });
    const later = runner();
    later.setGate(async () => ({
      allowed: false,
      blockers: [{ kind: 'budget', scope: 'cluster', detail: 'Budget used.' }],
      warnings: [],
    }));
    await later.tick();
    now += PLACEMENT_STEP_BLOCKED_MS;
    await later.tick();
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('expired');

    const runs = await later.followRuns('seed-a');

    expect(runs.map((run) => run.sourceShardId)).toEqual(['src']);
  });

  it('expires a running action when the cluster stays unreadable 30 minutes before any step moved', async () => {
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await store.updatePlacementStep('action-1', 0, null, {
      state: 'planned',
      sendingAt: null,
      startedAt: null,
      jobsBefore: null,
      job: null,
    });
    const unread = new FakePort();
    unread.readSlotMoves = async () => {
      throw new Error('ECONNREFUSED');
    };
    const later = runner(unread);

    await later.tick();
    expect((await store.getPlacementAction('action-1'))?.action.gateDecisions.at(-1)).toMatchObject(
      {
        stepIndex: 0,
        result: {
          allowed: false,
          blockers: [{ kind: 'unknown', detail: 'Could not read the cluster.' }],
        },
      },
    );
    now += PLACEMENT_STEP_BLOCKED_MS;
    await later.tick();

    const stored = await store.getPlacementAction('action-1');
    expect(stored?.action).toMatchObject({
      state: 'expired',
      message: 'The gate stayed closed for 30 minutes before any step moved slots.',
    });
    expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
    expect(await store.listOpenPlacementActions()).toEqual([]);
    expect(unread.sends).toEqual([]);
  });

  describe('when a start does not reach the send', () => {
    it('ends the stored action when moving it to running throws', async () => {
      jest
        .spyOn(store, 'transitionPlacementAction')
        .mockImplementationOnce(async () => Promise.reject(new Error('disk full')));

      await expect(runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY)).rejects.toThrow(
        'disk full',
      );

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action).toMatchObject({
        state: 'failed',
        message: 'Could not start: disk full',
      });
      expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
      await runner().tick();
      expect(port.sends).toHaveLength(0);
    });

    it('gives back the claim and expires the action when the budget recount cannot be read', async () => {
      const read = store.placementStepsSince.bind(store);
      jest
        .spyOn(store, 'placementStepsSince')
        .mockImplementationOnce(read)
        .mockImplementationOnce(async () => Promise.reject(new Error('timed out')));

      await expect(runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          { kind: 'unknown', scope: 'cluster', detail: 'Could not read the hourly budget.' },
        ],
      });

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action).toMatchObject({
        state: 'expired',
        message: 'Could not read the hourly budget.',
      });
      expect(warnings.join('\n')).toContain('timed out');
      expect(stored?.steps.map((step) => [step.state, step.sendingAt])).toEqual([
        ['cancelled', null],
        ['cancelled', null],
      ]);
      expect(port.sends).toHaveLength(0);
    });

    it('ends the action when the source is no longer listed', async () => {
      port.nodes = port.nodes.filter((each) => each.id !== 'src');

      const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

      expect(result).toEqual({ status: 'changed', reason: 'source_unhealthy' });
      expect((await store.getPlacementAction('action-1'))?.action).toMatchObject({
        state: 'failed',
        message: 'The source node is no longer listed.',
      });
      expect(port.sends).toHaveLength(0);
    });
  });

  describe('when storage fails after MIGRATESLOTS', () => {
    it('answers started and raises the event while the step update fails', async () => {
      const update = store.updatePlacementStep.bind(store);
      jest
        .spyOn(store, 'updatePlacementStep')
        .mockImplementation(async (id, index, from, patch) => {
          if (patch.state === 'running') throw new Error('disk full');
          return update(id, index, from, patch);
        });

      const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

      expect(result.status).toBe('started');
      expect(port.sends).toHaveLength(1);
      expect(port.raised).toHaveLength(1);
      expect((await store.getPlacementAction('action-1'))?.steps[0].state).toBe('sending');
      expect(warnings.join('\n')).toContain('Could not store the send of step 0');
    });

    it('keeps the event id it could not store and closes it when the action ends', async () => {
      const transition = store.transitionPlacementAction.bind(store);
      const spy = jest
        .spyOn(store, 'transitionPlacementAction')
        .mockImplementation(async (id, from, patch, expect) => {
          if (patch.anomalyEventIds) throw new Error('disk full');
          return transition(id, from, patch, expect);
        });
      const one = runner();

      expect((await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY)).status).toBe('started');
      spy.mockRestore();
      expect((await store.getPlacementAction('action-1'))?.action.anomalyEventIds).toEqual([]);

      port.report = {
        jobViews: [],
        finishedJobs: [],
        failed: [
          {
            jobName: 'job-1',
            message: 'target refused',
            sourceNodeId: 'src',
            targetNodeId: 't1',
            slotRange: '0-9',
          },
        ],
      };
      now += 2 * MINUTE;
      await one.followRuns('seed-a');

      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
      expect(port.raised).toHaveLength(1);
      expect(port.resolved).toEqual([['event-1']]);
    });
  });

  it('keeps ticking the other seeds when one seed fails', async () => {
    port.plans.set('t3', plan('t3', ['t4']));
    await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
    await runner().run('other', 't3', confirmed('t3'), ACTOR, POLICY);
    const read = store.getPlacementAction.bind(store);
    jest.spyOn(store, 'getPlacementAction').mockImplementation(async (id) => {
      if (id === 'action-1') throw new Error('row is unreadable');
      return read(id);
    });
    const reads = jest.spyOn(port, 'readSlotMoves');

    await runner().tick();

    expect(reads.mock.calls.map(([via]) => via)).toContain('other');
    expect(warnings.join('\n')).toContain('The placement runner tick failed on seed');
  });

  it('ends the open actions of a removed connection', async () => {
    const one = runner();
    await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);

    await one.connectionRemoved('seed');

    expect((await store.getPlacementAction('action-1'))?.action).toMatchObject({
      state: 'failed',
      message: 'The connection was removed while this action was open.',
    });
    expect(one.actionOpen('seed-a')).toBe(false);
    expect(port.resolved).toEqual([['event-1']]);
  });

  describe('with a PING baseline', () => {
    const BASELINE = [
      { nodeId: 'src', shardId: 'src', p50Ms: 1 },
      { nodeId: 't1', shardId: 't1', p50Ms: 30 },
      { nodeId: 't1-replica', shardId: 't1', p50Ms: 2 },
      { nodeId: 't2', shardId: 't2', p50Ms: 2 },
    ];
    let one: PlacementRunner;

    const guardFor = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        await one.guard();
        now += 1_000;
      }
    };

    beforeEach(async () => {
      one = runner(port, 'instance-1:host-a');
      await one.run('seed-a', 'src', confirmed(), ACTOR, { ...POLICY, pingBaseline: BASELINE });
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed-a');
    });

    it('stores the baseline as the load before the move, with the monitor that measured it', async () => {
      expect((await store.getPlacementAction('action-1'))?.action.loadBefore).toEqual({
        pings: BASELINE,
        monitorId: 'instance-1:host-a',
      });
    });

    it('keeps the monitor and its PINGs out of the activity log', async () => {
      port.pings.set('t1', 200);

      await guardFor(6);

      expect(audits.map((each) => each.action)).toEqual([
        'placement.action.start',
        'placement.action.abort',
      ]);
      for (const row of audits) {
        expect(row.details).not.toHaveProperty('loadBefore');
        expect(JSON.stringify(row)).not.toContain('host-a');
      }
    });

    it('reuses its stored baseline after a restart of the monitor that started the action', async () => {
      await one.stop();
      one = runner(port, 'instance-1:host-a');
      await one.followRuns('seed-a');
      port.pings.set('t1', 100);

      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 took over 90 ms for 5 seconds.',
      ]);
    });

    it('measures a baseline of its own on another host with the same instance id', async () => {
      await one.stop();
      one = runner(port, 'instance-1:host-b');
      await one.followRuns('seed-a');
      port.pings.set('t1', 100);

      await guardFor(8);

      expect(port.cancels).toEqual([]);
      expect(port.tripped).toEqual([]);
    });

    it('guards the replicas of the target and uses three times the baseline', async () => {
      port.pings.set('t1', 80);

      await guardFor(8);

      expect(new Set(port.pinged)).toEqual(new Set(['src', 't1', 't1-replica']));
      expect(port.cancels).toEqual([]);

      port.pings.set('t1', 100);
      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 took over 90 ms for 5 seconds.',
      ]);
    });

    describe('on a monitor that did not start the action', () => {
      let remote: FakePort;
      let two: PlacementRunner;

      const remoteGuardFor = async (seconds: number) => {
        for (let second = 0; second < seconds; second += 1) {
          await two.guard();
          now += 1_000;
        }
      };

      beforeEach(async () => {
        remote = new FakePort();
        remote.nodes = port.nodes;
        remote.report = port.report;
        two = runner(remote, 'monitor-2');
        await two.followRuns('seed-a');
        remote.pings.set('src', 60);
        remote.pings.set('t1', 120);
        remote.pings.set('t1-replica', 60);
      });

      it('compares a healthy move against its own higher PING baseline and does not trip', async () => {
        await remoteGuardFor(12);

        expect(remote.cancels).toEqual([]);
        expect(remote.tripped).toEqual([]);
      });

      it('trips on a real slowdown against the baseline it measured in its first 3 rounds', async () => {
        await remoteGuardFor(3);
        remote.pings.set('t1', 400);

        await remoteGuardFor(6);

        expect(remote.cancels).toEqual(['src']);
        expect(remote.tripped.map((each) => each.message)).toEqual([
          'PING to node t1 took over 360 ms for 5 seconds.',
        ]);
      });

      it('trips on a node that stops answering while it is still measuring its baseline', async () => {
        remote.pings.set('t1', null);

        await remoteGuardFor(6);

        expect(remote.cancels).toEqual(['src']);
      });
    });

    it('trips on a real slowdown from the first round on the monitor that started the action', async () => {
      port.pings.set('t1', 100);

      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 took over 90 ms for 5 seconds.',
      ]);
    });

    it('counts a round whose last PING is still out as too slow', async () => {
      port.pings.set('t1', 'in_flight');

      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
    });

    it('stops guarding a replica that is no longer listed', async () => {
      port.pings.set('t1-replica', 'unlisted');

      await guardFor(8);

      expect(port.cancels).toEqual([]);
      expect(port.tripped).toEqual([]);
    });

    it('keeps tripping on a primary that is no longer listed, and says so', async () => {
      port.pings.set('t1', 'unlisted');

      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 failed for 5 seconds: the node is no longer listed in the cluster.',
      ]);
    });

    it('does not trip while a full pool leaves it no PING client, and logs once a minute that it cannot see', async () => {
      for (const node of ['src', 't1', 't1-replica']) port.pings.set(node, 'no_slot');

      await guardFor(62);

      expect(port.cancels).toEqual([]);
      expect(port.tripped).toEqual([]);
      expect(warnings.filter((each) => each.includes('connection pool is full'))).toEqual([
        'The placement guard could not PING 3 nodes: the node connection pool is full, so it cannot see them.',
        'The placement guard could not PING 3 nodes: the node connection pool is full, so it cannot see them.',
      ]);
    });

    it('does not trip or warn on nodes whose PING clients were released', async () => {
      for (const node of ['src', 't1', 't1-replica']) port.pings.set(node, 'not_kept');

      await guardFor(62);

      expect(port.cancels).toEqual([]);
      expect(port.tripped).toEqual([]);
      expect(warnings).toEqual([]);
    });

    it('trips as usual once the pool has room again and a node is slow', async () => {
      port.pings.set('t1', 'no_slot');
      await guardFor(4);

      port.pings.set('t1', 100);
      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 took over 90 ms for 5 seconds.',
      ]);
    });

    it('counts the 5 seconds of a slow node from when a long full pool had room again', async () => {
      port.pings.set('t1', 'no_slot');
      await guardFor(6);

      port.pings.set('t1', 100);
      await guardFor(5);
      expect(port.cancels).toEqual([]);

      await guardFor(1);
      expect(port.cancels).toEqual(['src']);
    });

    it('releases its PING clients when the last step ends while a round waits on its PINGs', async () => {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const ping = port.pingNode.bind(port);
      port.pingNode = async (connectionId: string, nodeId: string) => {
        await held;
        return ping(connectionId, nodeId);
      };
      const round = one.guard();
      await new Promise((resolve) => setImmediate(resolve));

      expect(await one.cancelSource('seed-a', 'src', ACTOR)).toMatchObject({
        status: 'cancelling',
      });
      release();
      await round;

      expect(port.kept.at(-1)).toEqual([]);
    });

    it('trips on a replica of the target that stops answering', async () => {
      port.pings.set('t1-replica', null);

      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.gateDecisions.at(-1)?.result.blockers[0]).toMatchObject({
        kind: 'latency',
        scope: 'target',
        nodeId: 't1-replica',
      });
    });
  });

  describe('without a PING baseline', () => {
    let one: PlacementRunner;

    const guardFor = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        await one.guard();
        now += 1_000;
      }
    };

    beforeEach(async () => {
      one = runner(port, 'instance-1:host-a');
      await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed-a');
    });

    it('stores the monitor that started the action with no PINGs', async () => {
      expect((await store.getPlacementAction('action-1'))?.action.loadBefore).toEqual({
        pings: [],
        monitorId: 'instance-1:host-a',
      });
    });

    it('trips from the first round after a restart of the monitor that started the action', async () => {
      await one.stop();
      one = runner(port, 'instance-1:host-a');
      await one.followRuns('seed-a');
      port.pings.set('t1', 100);

      await guardFor(6);

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 took over 50 ms for 5 seconds.',
      ]);
    });

    it('measures a baseline of its own on another monitor', async () => {
      const two = runner(port, 'monitor-2');
      await two.followRuns('seed-a');
      port.pings.set('t1', 100);

      for (let second = 0; second < 8; second += 1) {
        await two.guard();
        now += 1_000;
      }

      expect(port.cancels).toEqual([]);
      expect(port.tripped).toEqual([]);
    });
  });

  describe('runsSnapshot', () => {
    const storeWrites = () =>
      (
        [
          'createPlacementAction',
          'transitionPlacementAction',
          'updatePlacementStep',
          'claimPlacementStep',
          'freeOrphanedPlacementLocks',
        ] as const
      ).map((method) => jest.spyOn(store, method));

    it('lists what the last follow left without reading the cluster or writing anything', async () => {
      const one = runner();
      await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      const followed = await one.followRuns('seed-a');
      expect(followed).toHaveLength(1);

      const reads = jest.spyOn(port, 'readSlotMoves');
      const writes = storeWrites();
      const sends = port.sends.length;
      const cancels = port.cancels.length;
      now += 10 * REBALANCE_FOLLOW_MS; // a follow would be due now

      expect(await one.runsSnapshot('seed-a')).toEqual(followed);
      expect(reads).not.toHaveBeenCalled();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(port.sends).toHaveLength(sends);
      expect(port.cancels).toHaveLength(cancels);
    });

    it('lists stored runs on a runner that has not loaded them, as after a restart', async () => {
      await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      const restarted = runner();
      const reads = jest.spyOn(port, 'readSlotMoves');

      const views = await restarted.runsSnapshot('seed-a');
      expect(views.map((view) => view.sourceShardId)).toEqual(['src']);
      expect(views[0].actionId).toBe('action-1');
      expect(reads).not.toHaveBeenCalled();
    });

    it('is empty for a cluster with no run', async () => {
      expect(await runner().runsSnapshot('seed-b')).toEqual([]);
    });

    it('takes the action and its steps from one stored entry, not the cached steps', async () => {
      const one = runner();
      await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      const [followed] = await one.followRuns('seed-a');
      expect(followed.jobs.some((job) => job.state !== 'cancelled')).toBe(true);
      // Another monitor cancels the run and ends its steps; this runner's cache has them open.
      const { action, steps } = (await store.getPlacementAction('action-1'))!;
      await store.transitionPlacementAction('action-1', [action.state], { state: 'aborted' });
      for (const step of steps) {
        await store.updatePlacementStep('action-1', step.index, null, { state: 'cancelled' });
      }

      const [snapshot] = await one.runsSnapshot('seed-a');
      expect(snapshot.state).toBe('cancelled');
      expect(snapshot.jobs.map((job) => job.state)).toEqual(steps.map(() => 'cancelled'));
    });
  });

  describe('after the first step', () => {
    let one: PlacementRunner;
    let targets: string[] | null = null;

    const finishStep = (target: string, ranges: number[][]) => {
      port.report = empty();
      port.nodes = port.nodes.map((each) =>
        each.id === target ? { ...each, slots: [...each.slots, ...ranges] } : each,
      );
    };

    beforeEach(async () => {
      if (targets) port.plans.set('src', plan('src', targets));
      one = runner();
      await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed-a');
    });

    const passPause = async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
    };

    it('records an unreadable gate as a blocker, logs it, and verifies after 30 minutes', async () => {
      one.setGate(async () => Promise.reject(new Error('policy read timed out')));
      await passPause();

      await one.tick();
      let stored = await store.getPlacementAction('action-1');
      expect(stored?.action.gateDecisions.at(-1)).toMatchObject({
        stepIndex: 1,
        result: {
          allowed: false,
          blockers: [
            { kind: 'unknown', scope: 'cluster', detail: 'Could not run the safety checks.' },
          ],
        },
      });
      expect(warnings.join('\n')).toContain('policy read timed out');

      now += PLACEMENT_STEP_BLOCKED_MS;
      await one.tick();
      stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('verifying');
      expect(port.sends).toHaveLength(1);
    });

    it('records an unreadable budget limit the same way and sends nothing', async () => {
      one.setGate(
        async () => ({ allowed: true, blockers: [], warnings: [] }),
        async () => Promise.reject(new Error('settings read failed')),
      );
      await passPause();

      await one.tick();

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.gateDecisions.at(-1)?.result.blockers).toEqual([
        { kind: 'unknown', scope: 'cluster', detail: 'Could not run the safety checks.' },
      ]);
      expect(port.sends).toHaveLength(1);
    });

    it('sends no later step while it has no safety checks', async () => {
      one.setGate(null);
      await passPause();

      await one.tick();

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.gateDecisions.at(-1)?.result.blockers).toEqual([
        { kind: 'unknown', scope: 'cluster', detail: 'The safety checks are not ready yet.' },
      ]);
      expect(port.sends).toHaveLength(1);
    });

    it('puts a later step that did not reach the server back to planned, for 30 minutes', async () => {
      await passPause();
      port.reply = async () => ({ status: 'not_sent', message: 'connection refused' });
      const first = now;

      await one.tick();
      let stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('running');
      expect(stored?.steps[1]).toMatchObject({
        state: 'planned',
        sendingAt: null,
        job: { state: 'planned', message: 'connection refused', unreadSince: first },
      });

      now += MINUTE;
      await one.tick();
      expect(port.sends).toHaveLength(3);
      expect((await store.getPlacementAction('action-1'))?.steps[1].job?.unreadSince).toBe(first);

      now = first + PLACEMENT_STEP_BLOCKED_MS;
      await one.tick();
      stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('verifying');
      expect(stored?.steps[1].job).toEqual({
        state: 'cancelled',
        message: 'Not sent: the source could not be reached for 30 minutes.',
      });
      expect(port.sends).toHaveLength(3);
    });

    it('keeps the gate decision another runner recorded meanwhile', async () => {
      const other = new FakePort();
      other.nodes = port.nodes;
      other.report = port.report;
      const two = runner(other);
      await two.followRuns('seed-a');
      const closed = (kind: 'budget' | 'latency'): PlacementGateResult => ({
        allowed: false,
        blockers: [{ kind, scope: 'cluster', detail: kind }],
        warnings: [],
      });
      two.setGate(async () => closed('latency'));
      one.setGate(async () => {
        await two.tick();
        return closed('budget');
      });
      await passPause();
      other.report = port.report;

      await one.tick();

      const stored = await store.getPlacementAction('action-1');
      // The first decision is the first step's, allowed when the run started.
      expect(stored?.action.gateDecisions[0]).toMatchObject({ stepIndex: 0, result: { allowed: true } });
      expect(
        stored?.action.gateDecisions.slice(1).map((each) => each.result.blockers[0].kind),
      ).toEqual(['latency', 'budget']);
    });

    it('sends no cancel when the step ended before the cancel was marked', async () => {
      const update = store.updatePlacementStep.bind(store);
      let raced = false;
      jest
        .spyOn(store, 'updatePlacementStep')
        .mockImplementation(async (id, index, from, patch) => {
          if (patch.cancelRequestedAt !== undefined && !raced) {
            raced = true;
            await update(id, index, ['running'], {
              state: 'done',
              job: { jobName: 'job-1', state: 'succeeded' },
              endedAt: now,
            });
            return null;
          }
          return update(id, index, from, patch);
        });

      const result = await one.cancelSource('seed-a', 'src', ACTOR);

      expect(result.status).toBe('cancelling');
      expect(port.cancels).toHaveLength(0);
      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('aborted');
    });

    it('announces no outcome from an end that lost its write to another runner', async () => {
      const update = store.updatePlacementStep.bind(store);
      jest
        .spyOn(store, 'updatePlacementStep')
        .mockImplementation(async (id, index, from, patch) => {
          if (patch.cancelRequestedAt !== undefined) {
            await update(id, index, ['running'], {
              state: 'done',
              job: { jobName: 'job-1', state: 'succeeded' },
              endedAt: now,
            });
            return null;
          }
          return update(id, index, from, patch);
        });
      const transition = store.transitionPlacementAction.bind(store);
      store.transitionPlacementAction = async (id, from, patch, guard) => {
        if (patch.state === 'aborted') {
          await transition(id, from, { ...patch, state: 'failed' }, guard);
        }
        return transition(id, from, patch, guard);
      };

      await one.cancelSource('seed-a', 'src', ACTOR);

      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
      expect(port.outcomes).toEqual([]);
    });

    it('lets a tick that is running finish but sends nothing once stopped', async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      one.setGate(async () => {
        await held;
        return { allowed: true, blockers: [], warnings: [] };
      });
      await passPause();

      const ticking = one.tick();
      await new Promise((resolve) => setImmediate(resolve));
      const stopping = one.stop();
      release();
      await Promise.all([ticking, stopping]);
      await one.tick();

      expect(port.sends).toHaveLength(1);
      expect((await store.getPlacementAction('action-1'))?.steps[1].state).toBe('planned');
    });

    it('refuses a start by hand while the tick is in on the same cluster, and the tick still sends', async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gates = 0;
      let runningAtGate = true;
      one.setGate(async () => {
        gates += 1;
        runningAtGate = one.stepRunning('seed-a');
        await held;
        return { allowed: true, blockers: [], warnings: [] };
      });
      await passPause();
      const proposal = 'proposal-src';
      const proposed = plan();
      await store.createPlacementAction(
        {
          id: proposal,
          connectionId: 'seed',
          clusterNodes: ['src', 't1', 't2'],
          kind: 'spread',
          state: 'proposed',
          modeAtCreation: 'approve',
          plan: proposed,
          settingsSnapshot: defaultPlacementSettings(),
          policyVersion: 0,
          gateDecisions: [],
          approvedBy: null,
          proposedBy: null,
          loadBefore: null,
          loadProjected: { projectedRatio: 1.2 },
          loadMeasured: null,
          verdict: null,
          sourceShardId: 'src',
          rollbackOf: null,
          rolledBackBy: null,
          createdAt: START,
          approvedAt: null,
          startedAt: null,
          endedAt: null,
          verifiedAt: null,
          anomalyEventIds: [],
          message: null,
        },
        stepsOf(proposal, proposed, (each) => each.keyCount * 10),
      );
      const ticking = one.tick();
      for (let i = 0; i < 20 && gates === 0; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(runningAtGate).toBe(false);

      await expect(one.run('seed-a', 'src', confirmed(), ACTOR, POLICY)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'migration_running',
      });
      await expect(one.approve(proposal, confirmed(), ACTOR, 'ui', POLICY)).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'migration_running',
      });
      await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
        status: 'blocked',
        blockedBy: 'migration_running',
      });

      expect(gates).toBe(1);
      expect((await store.getPlacementAction(proposal))?.action.state).toBe('proposed');
      release();
      await ticking;
      expect(port.sends).toEqual([
        { source: 'src', targetNodeId: 't1', ranges: [[0, 9]] },
        { source: 'src', targetNodeId: 't2', ranges: [[10, 19]] },
      ]);
    });

    it('sends nothing from the tick while a start by hand holds the cluster', async () => {
      await passPause();
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      const prepare = port.prepareSlotMove.bind(port);
      port.prepareSlotMove = async (connectionId, shardId) => {
        entered = true;
        await held;
        return prepare(connectionId, shardId);
      };
      const starting = one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      for (let i = 0; i < 20 && !entered; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(entered).toBe(true);

      await one.tick();

      expect(port.sends).toEqual([{ source: 'src', targetNodeId: 't1', ranges: [[0, 9]] }]);
      release();
      await starting;
      await one.tick();
      expect(port.sends).toEqual([
        { source: 'src', targetNodeId: 't1', ranges: [[0, 9]] },
        { source: 'src', targetNodeId: 't2', ranges: [[10, 19]] },
      ]);
    });

    it('names the source and each sent target of a running action from its own send', async () => {
      expect(one.movesOf('seed', 'action-1')).toEqual([
        { nodeId: 'src', sentAt: START },
        { nodeId: 't1', sentAt: START },
      ]);
      expect(one.movesOf('seed', 'action-2')).toEqual([]);

      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      const second = now;
      await one.tick();

      expect(one.movesOf('seed', 'action-1')).toEqual([
        { nodeId: 'src', sentAt: START },
        { nodeId: 't1', sentAt: START },
        { nodeId: 't2', sentAt: second },
      ]);

      await one.cancelSource('seed-a', 'src', ACTOR);
      finishStep('t2', []);
      now += 10_000;
      await one.followRuns('seed-a');

      expect((await store.getPlacementAction('action-1'))?.action.state).not.toBe('running');
      expect(one.movesOf('seed', 'action-1')).toEqual([]);
    });

    it('drops the cached action another runner ended on its next tick', async () => {
      const other = new FakePort();
      other.nodes = port.nodes;
      other.report = port.report;
      const two = runner(other);
      await two.followRuns('seed-a');
      expect(two.actionOpen('seed-a')).toBe(true);
      expect(two.stepRunning('seed-a')).toBe(true);

      await one.cancelSource('seed-a', 'src', ACTOR);
      finishStep('t1', []);
      now += 10_000;
      await one.followRuns('seed-a');
      expect((await store.getPlacementAction('action-1'))?.action.endedAt).not.toBeNull();

      await two.tick();

      expect(two.movesOf('seed', 'action-1')).toEqual([]);
      expect(two.actionOpen('seed-a')).toBe(false);
      expect(two.stepRunning('seed-a')).toBe(false);
    });

    it('marks the step done once the target owns its slots, then waits out the pause', async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');

      let stored = await store.getPlacementAction('action-1');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'planned']);
      expect(one.stepRunning('seed-a')).toBe(false);
      expect(one.actionOpen('seed-a')).toBe(true);

      now += PLACEMENT_STEP_PAUSE_MS - 1;
      await one.tick();
      expect(port.sends).toHaveLength(1);

      now += 1;
      await one.tick();
      expect(port.sends).toHaveLength(2);
      expect(port.sends[1]).toEqual({ source: 'src', targetNodeId: 't2', ranges: [[10, 19]] });
      expect(port.raised).toHaveLength(1);
      expect(audits[1]).toMatchObject({
        actor: SYSTEM_PLACEMENT_ACTOR,
        action: 'placement.action.start',
        connectionId: 'seed',
        details: { step: 1, targetShardId: 't2', outcome: 'sent' },
      });
      stored = await store.getPlacementAction('action-1');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'running']);
      expect(await one.budgetOf('seed')).toEqual({ jobsUsed: 2, bytesUsed: 10_000 });
    });

    it('sends a later step once when two runners advance the same action', async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      const other = new FakePort();
      other.nodes = port.nodes;
      const two = runner(other);
      now += PLACEMENT_STEP_PAUSE_MS;

      await Promise.all([one.tick(), two.tick()]);

      expect(port.sends.length + other.sends.length).toBe(2);
    });

    it('gates each later step and records a blocked gate once while it stays blocked', async () => {
      const blocked: PlacementGateResult = {
        allowed: false,
        blockers: [{ kind: 'budget', scope: 'cluster', message: 'Budget used.' } as never],
        warnings: [],
      };
      const gate = jest.fn(async () => blocked);
      one.setGate(gate);
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');

      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      now += MINUTE;
      await one.tick();

      expect(port.sends).toHaveLength(1);
      expect(gate).toHaveBeenCalledTimes(2);
      const stored = await store.getPlacementAction('action-1');
      // The first step's allowed decision from the start, then one for step 1 while it stays blocked.
      expect(stored?.action.gateDecisions).toHaveLength(2);
      expect(stored?.action.gateDecisions[0]).toMatchObject({ stepIndex: 0, result: { allowed: true } });
      expect(stored?.action.gateDecisions[1]).toMatchObject({ stepIndex: 1, result: blocked });
    });

    it('records a budget block when a claim is given back, so the step times out', async () => {
      const closed: PlacementGateResult = {
        allowed: false,
        blockers: [
          { kind: 'budget', scope: 'cluster', detail: 'The hourly migration budget is used up.' },
        ],
        warnings: [],
      };
      let calls = 0;
      one.setGate(
        async () => (calls++ === 0 ? { allowed: true, blockers: [], warnings: [] } : closed),
        async () => storedPolicy({ maxMigrationsPerHour: 1 }),
      );
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');

      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      let stored = await store.getPlacementAction('action-1');
      expect(port.sends).toHaveLength(1);
      expect(stored?.steps[1]).toMatchObject({ state: 'planned', sendingAt: null });
      expect(stored?.action.gateDecisions.at(-1)).toMatchObject({ stepIndex: 1, result: closed });

      now += MINUTE;
      await one.tick();
      now += PLACEMENT_STEP_BLOCKED_MS - MINUTE;
      await one.tick();

      stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('verifying');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'cancelled']);
      expect(port.sends).toHaveLength(1);
    });

    it('times out a later step whose claim is given back on every tick while the gate allows it', async () => {
      one.setGate(
        async () => ({ allowed: true, blockers: [], warnings: [] }),
        async () => storedPolicy({ maxBytesPerHour: 9_999 }),
      );
      await passPause();

      await one.tick();
      let stored = await store.getPlacementAction('action-1');
      expect(port.sends).toHaveLength(1);
      expect(stored?.steps[1]).toMatchObject({ state: 'planned', sendingAt: null });
      const recorded = stored?.action.gateDecisions.length;
      for (let i = 0; i < 10; i += 1) {
        now += 5_000;
        await one.tick();
      }
      stored = await store.getPlacementAction('action-1');
      expect(stored?.action.gateDecisions).toHaveLength(recorded ?? -1);

      now += PLACEMENT_STEP_BLOCKED_MS;
      await one.tick();

      stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('verifying');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'cancelled']);
      expect(port.sends).toHaveLength(1);
    });

    it('records an unreadable budget recount as a blocker, so the step times out', async () => {
      await passPause();
      jest
        .spyOn(store, 'placementStepsSince')
        .mockRejectedValue(new Error('budget read timed out'));

      await one.tick();

      let stored = await store.getPlacementAction('action-1');
      expect(port.sends).toHaveLength(1);
      expect(stored?.steps[1]).toMatchObject({ state: 'planned', sendingAt: null });
      expect(stored?.action.gateDecisions.at(-1)).toMatchObject({
        stepIndex: 1,
        givenBack: true,
        result: {
          allowed: false,
          blockers: [
            { kind: 'unknown', scope: 'cluster', detail: 'Could not read the hourly budget.' },
          ],
        },
      });
      expect(warnings.join('\n')).toContain('budget read timed out');

      now += PLACEMENT_STEP_BLOCKED_MS;
      await one.tick();

      stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('verifying');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'cancelled']);
    });

    it('keeps the claim order of a step it gives back, so the next claim gets a new one', async () => {
      await passPause();
      jest
        .spyOn(store, 'placementStepsSince')
        .mockRejectedValueOnce(new Error('budget read timed out'));

      await one.tick();
      const given = (await store.getPlacementAction('action-1'))?.steps[1];
      expect(given).toMatchObject({ state: 'planned', sendingAt: null });
      expect(given?.claimOrder).toEqual(expect.any(Number));

      now += MINUTE;
      await one.tick();

      const claimed = (await store.getPlacementAction('action-1'))?.steps[1];
      expect(claimed?.state).toBe('running');
      expect(claimed?.claimOrder).toBeGreaterThan(given?.claimOrder ?? Infinity);
    });

    it('runs the gate and the budget recount on one read of the policy', async () => {
      const policies = [
        storedPolicy({ maxBytesPerHour: 10_000 }),
        storedPolicy({ maxBytesPerHour: 5_000 }),
      ];
      const gate = jest.fn(async () => ({ allowed: true, blockers: [], warnings: [] }));
      one.setGate(gate, async () => policies.shift() ?? storedPolicy());
      await passPause();

      await one.tick();

      expect(gate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'action-1' }),
        expect.objectContaining({ index: 1 }),
        expect.objectContaining({ settings: expect.objectContaining({ maxBytesPerHour: 10_000 }) }),
      );
      expect(port.sends).toHaveLength(2);
    });

    it('cancels the steps left when the gate stays closed for 30 minutes', async () => {
      one.setGate(async () => ({
        allowed: false,
        blockers: [{ kind: 'budget', scope: 'cluster', message: 'Budget used.' } as never],
        warnings: [],
      }));
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');

      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      now += PLACEMENT_STEP_BLOCKED_MS;
      await one.tick();

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('verifying');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'cancelled']);
      expect(stored?.steps[1].job).toEqual({
        state: 'cancelled',
        message: 'Not sent: the gate stayed closed for 30 minutes.',
      });
      expect(port.sends).toHaveLength(1);
    });

    it('announces only the moves of the steps that moved once it verifies', async () => {
      one.setGate(async () => ({
        allowed: false,
        blockers: [{ kind: 'budget', scope: 'cluster', message: 'Budget used.' } as never],
        warnings: [],
      }));
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      now += PLACEMENT_STEP_BLOCKED_MS;
      await one.tick();

      now += 60 * MINUTE;
      await one.tick();

      expect(port.announced.map((action) => action.id)).toEqual(['action-1']);
      expect(
        (port.announced[0].plan as RebalancePlan).moves.map((move) => move.targetShardId),
      ).toEqual(['t1']);
    });

    it('moves the action to verifying after the last step and frees its nodes', async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      finishStep('t2', [[10, 19]]);
      now += 10_000;
      await one.followRuns('seed-a');

      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('verifying');
      expect(one.actionOpen('seed-a')).toBe(true);
      expect(port.resolved).toEqual([]);
      port.plans.set('t3', plan('t3', ['t1']));
      expect(await one.run('seed-a', 't3', confirmed('t3'), ACTOR, POLICY)).toEqual({
        status: 'blocked',
        blockedBy: 'migration_running',
      });

      now += 11 * MINUTE;
      await one.tick();

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action).toMatchObject({
        state: 'inconclusive',
        verdict: { verdict: 'inconclusive', reason: 'no_samples' },
      });
      expect(port.resolved).toEqual([['event-1']]);
      const next = await one.run('seed-a', 't3', confirmed('t3'), ACTOR, POLICY);
      expect(next.status).toBe('started');
    });

    it('fails the action when its step fails and does not send the rest', async () => {
      port.report = {
        jobViews: [],
        finishedJobs: [],
        failed: [
          {
            jobName: 'job-1',
            message: 'target refused',
            sourceNodeId: 'src',
            targetNodeId: 't1',
            slotRange: '0-9',
          },
        ],
      };
      now += 10_000;
      const runs = await one.followRuns('seed-a');

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action).toMatchObject({ state: 'failed', message: 'target refused' });
      expect(runs[0].state).toBe('failed');
      expect(port.resolved).toEqual([['event-1']]);
      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      expect(port.sends).toHaveLength(1);
    });

    it('cancels the running step and drops the steps not yet sent', async () => {
      const result = await one.cancelSource('seed-a', 'src', ACTOR);

      expect(result.status).toBe('cancelling');
      expect(port.cancels).toEqual(['src']);
      expect(audits.at(-1)).toEqual({
        actor: ACTOR,
        action: 'placement.action.abort',
        statusCode: 200,
        ip: '',
        connectionId: 'seed-a',
        targetType: 'placement_action',
        targetId: 'action-1',
        details: expect.objectContaining({ step: 0, sourceShardId: 'src', outcome: 'cancelling' }),
      });
      const stored = await store.getPlacementAction('action-1');
      expect(stored?.steps[0].cancelAcceptedAt).not.toBeNull();
      expect(stored?.steps[1].state).toBe('cancelled');
    });

    it('answers foreign_job and sends no cancel when another job touches the source', async () => {
      port.report = {
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          { jobName: 'theirs', sourceNodeId: 't3', targetNodeId: 'src', slotRange: '650-660' },
        ],
        finishedJobs: [],
        failed: [],
      };

      const result = await one.cancelSource('seed-a', 'src', ACTOR);

      expect(result).toEqual({ status: 'foreign_job', jobName: 'theirs' });
      expect(port.cancels).toEqual([]);
      expect(audits.at(-1)).toMatchObject({
        action: 'placement.action.abort',
        statusCode: 409,
        details: { outcome: 'foreign_job', jobName: 'theirs' },
      });
    });

    it('tells when a step starts to need the guard and when none does any more', async () => {
      expect(guarded).toEqual([true]);

      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');

      expect(guarded).toEqual([true, false]);
    });

    describe('with the guard', () => {
      const SLOW_T1 = 'PING to node t1 took over 50 ms for 5 seconds.';
      const THEIRS: RunReport = {
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          { jobName: 'theirs', sourceNodeId: 't3', targetNodeId: 'src', slotRange: '650-660' },
        ],
        finishedJobs: [],
        failed: [],
      };

      const guardFor = async (seconds: number) => {
        for (let second = 0; second < seconds; second += 1) {
          await one.guard();
          now += 1_000;
        }
      };

      it('cancels the step within 6 seconds of its target going slow and ends aborted', async () => {
        port.pings.set('t1', 200);

        await guardFor(5);
        expect(port.cancels).toEqual([]);
        await guardFor(1);

        expect(port.cancels).toEqual(['src']);
        let stored = await store.getPlacementAction('action-1');
        expect(stored?.action.gateDecisions.at(-1)).toMatchObject({
          stepIndex: 0,
          tripped: true,
          result: {
            allowed: false,
            blockers: [{ kind: 'latency', scope: 'target', nodeId: 't1', detail: SLOW_T1 }],
          },
        });
        expect(port.tripped).toEqual([
          { connectionId: 'seed', actionId: 'action-1', message: SLOW_T1 },
        ]);
        expect(audits.at(-1)).toMatchObject({
          actor: SYSTEM_PLACEMENT_ACTOR,
          action: 'placement.action.abort',
          statusCode: 200,
          details: { step: 0, outcome: 'cancelling' },
        });

        port.report = empty();
        now += 1_000;
        await one.followRuns('seed-a');

        stored = await store.getPlacementAction('action-1');
        expect(stored?.action).toMatchObject({ state: 'aborted', message: SLOW_T1 });
        expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
        expect(port.sends).toHaveLength(1);
      });

      it('trips on time when the wall clock steps back during the slow replies', async () => {
        port.pings.set('t1', 200);

        await guardFor(3);
        wallShift = -60 * 60_000;
        await guardFor(3);

        expect(port.cancels).toEqual(['src']);
      });

      it('tries a refused cancel again on time when the wall clock steps back', async () => {
        let calls = 0;
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          calls += 1;
          return calls === 1
            ? { status: 'not_sent', message: 'The connection was lost.' }
            : { status: 'sent' };
        };
        port.pings.set('t1', 200);

        await guardFor(6);
        expect(port.cancels).toEqual(['src']);
        wallShift = -60 * 60_000;
        await guardFor(5);

        expect(port.cancels).toEqual(['src', 'src']);
      });

      it('PINGs in a round whose timer fired late', async () => {
        await guardFor(1);
        const before = port.pinged.length;
        lagged.add(now);

        await guardFor(1);

        expect(port.pinged.length).toBeGreaterThan(before);
      });

      it('counts a slow reply in a round whose timer fired late', async () => {
        port.pings.set('t1', 200);
        for (let second = 0; second < 8; second += 1) delays.push(150, 0);

        await guardFor(6);

        expect(port.cancels).toEqual(['src']);
      });

      it('does not count a reply as slow when the event-loop lag could explain it', async () => {
        port.pings.set('t1', 200);
        for (let second = 0; second < 8; second += 1) delays.push(0, 150);

        await guardFor(8);

        expect(port.cancels).toEqual([]);
        expect(port.tripped).toEqual([]);
      });

      it('trips on a node that stays over its threshold after the lag on a busy monitor', async () => {
        port.pings.set('t1', 200);
        for (let second = 0; second < 8; second += 1) delays.push(30, 30);

        await guardFor(6);

        expect(port.cancels).toEqual(['src']);
        expect(warnings.join('\n')).not.toContain('skipped');
      });

      it('trips on a node that times out however much the event loop lagged', async () => {
        port.pings.set('t1', null);
        for (let second = 0; second < 8; second += 1) delays.push(150, 150);

        await guardFor(6);

        expect(port.cancels).toEqual(['src']);
      });

      it('counts a round whose lag is small', async () => {
        port.pings.set('t1', 200);
        for (let second = 0; second < 8; second += 1) delays.push(20, 20);

        await guardFor(6);

        expect(port.cancels).toEqual(['src']);
      });

      it('never counts a reply as in time by taking the lag off it', async () => {
        port.pings.set('t1', 70);
        for (let second = 0; second < 12; second += 1) delays.push(0, second % 2 === 0 ? 0 : 24);

        await guardFor(12);

        expect(port.cancels).toEqual(['src']);
      });

      it('counts a fast reply as in time even when the event loop lagged', async () => {
        port.pings.set('t1', 200);
        await guardFor(3);
        port.pings.set('t1', 1);
        lagged.add(now);
        await guardFor(1);
        port.pings.set('t1', 200);

        await guardFor(3);
        expect(port.cancels).toEqual([]);
        await guardFor(3);

        expect(port.cancels).toEqual(['src']);
      });

      it('does not take a stall after the PING replies off their times', async () => {
        let stalled = false;
        one.setGate(
          async () => ({ allowed: true, blockers: [], warnings: [] }),
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            stalled = true;
            return storedPolicy({});
          },
        );
        loopDelay = (reader) => {
          if (reader !== 'guard') return undefined;
          const lag = stalled ? 20 : 0;
          stalled = false;
          return lag;
        };
        port.pings.set('t1', 60);

        await guardFor(8);

        expect(port.cancels).toEqual(['src']);
      });


      it('does not take a stall that begins after the PING replies off their times', async () => {
        let replied = 0;
        loopDelay = (reader) => {
          if (reader !== 'guard' || port.pinged.length === replied) return undefined;
          replied = port.pinged.length;
          now += 20;
          return 20;
        };
        port.pings.set('t1', 60);

        await guardFor(8);

        expect(port.cancels).toEqual(['src']);
      });


      it('takes off a reply only the lag that came before it', async () => {
        const ping = port.pingNode.bind(port);
        port.pingNode = async (connectionId: string, nodeId: string) => {
          if (nodeId === 'src') {
            await new Promise((resolve) => setImmediate(resolve));
            now += 20;
          }
          return ping(connectionId, nodeId);
        };
        let replied = 0;
        loopDelay = (reader) => {
          if (reader !== 'guard' || port.pinged.length === replied) return undefined;
          replied = port.pinged.length;
          return 20;
        };
        port.pings.set('t1', 60);

        await guardFor(8);

        expect(port.cancels).toEqual(['src']);
      });


      it('decides a lagged reply on the threshold the policy has now', async () => {
        one.setGate(
          async () => ({ allowed: true, blockers: [], warnings: [] }),
          async () => storedPolicy({ abortLatencyMs: 150 }),
        );
        port.pings.set('t1', 400);
        for (let second = 0; second < 8; second += 1) delays.push(60, 60);

        await guardFor(7);

        expect(port.cancels).toEqual(['src']);
      });

      it('sends no cancel in a round whose trip could not be stored, and trips again the next round', async () => {
        port.pings.set('t1', 200);
        const transition = store.transitionPlacementAction.bind(store);
        let conflicting = true;
        jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
          if (conflicting && args[2].gateDecisions?.at(-1)?.tripped) return null;
          return transition(...args);
        });

        await guardFor(6);
        expect(port.cancels).toEqual([]);
        expect(port.tripped).toEqual([]);

        conflicting = false;
        await guardFor(1);

        expect(port.cancels).toEqual(['src']);
        expect(port.tripped).toHaveLength(1);
      });

      it('trips again the next round and records the first try after a trip that throws', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'not_sent', message: 'The connection was lost.' };
        };
        port.pings.set('t1', 200);
        const transition = store.transitionPlacementAction.bind(store);
        let failing = true;
        jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
          if (failing && args[2].gateDecisions?.at(-1)?.tripped) throw new Error('storage is down');
          return transition(...args);
        });

        await guardFor(6);
        expect(port.cancels).toEqual([]);

        failing = false;
        await guardFor(1);

        expect(port.cancels).toEqual(['src']);
        expect(
          audits
            .filter((each) => each.action === 'placement.action.abort')
            .map((each) => each.details?.outcome),
        ).toEqual(['refused']);
      });

      it('logs a guard round that fails instead of rejecting', async () => {
        port.keepPingClients = () => {
          throw new Error('clients unreadable');
        };

        await expect(one.guard()).resolves.toBeUndefined();

        expect(warnings.join('\n')).toContain('clients unreadable');
      });

      it('keeps guarding a step whose own cancel may have been sent, and records each try that may have been sent', async () => {
        let calls = 0;
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          calls += 1;
          if (calls === 1) return { status: 'not_sent', message: 'The connection was lost.' };
          if (calls === 2) return { status: 'maybe_sent', message: 'No reply within 2 seconds.' };
          return { status: 'sent' };
        };
        port.pings.set('t1', 200);

        await guardFor(11);
        expect(port.cancels).toEqual(['src', 'src']);
        expect((await store.getPlacementAction('action-1'))?.steps[0].cancelAcceptedAt).toBeNull();

        await guardFor(11);

        expect(port.cancels).toEqual(['src', 'src', 'src']);
        expect(
          (await store.getPlacementAction('action-1'))?.steps[0].cancelAcceptedAt,
        ).not.toBeNull();
        expect(
          audits
            .filter((each) => each.action === 'placement.action.abort')
            .map((each) => [each.details?.outcome, each.details?.message]),
        ).toEqual([
          ['refused', 'The connection was lost.'],
          ['refused', 'No reply within 2 seconds.'],
          ['cancelling', undefined],
        ]);
      });

      it('records every guard cancel try that may have been sent', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'maybe_sent', message: 'No reply within 2 seconds.' };
        };
        port.pings.set('t1', 200);

        await guardFor(21);

        expect(port.cancels).toEqual(['src', 'src', 'src']);
        expect(
          audits
            .filter((each) => each.action === 'placement.action.abort')
            .map((each) => [each.statusCode, each.details?.outcome]),
        ).toEqual([
          [502, 'refused'],
          [502, 'refused'],
          [502, 'refused'],
        ]);
      });

      it('ends the step cancelled when a guard cancel that got no answer did land', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'maybe_sent', message: 'No reply within 2 seconds.' };
        };
        port.pings.set('t1', 200);

        await guardFor(6);
        expect(port.cancels).toEqual(['src']);
        let stored = await store.getPlacementAction('action-1');
        expect(stored?.steps[0].cancelAcceptedAt).toBeNull();
        expect(stored?.steps[0].cancelMaybeSentAt).toEqual(expect.any(Number));

        port.report = {
          jobViews: [],
          finishedJobs: [],
          failed: [{ jobName: 'job-1', message: 'Import cancelled by the source.' }],
        };
        now += 1_000;
        await one.followRuns('seed-a');

        stored = await store.getPlacementAction('action-1');
        expect(stored?.steps[0]).toMatchObject({ state: 'cancelled' });
        expect(stored?.action).toMatchObject({ state: 'aborted', message: SLOW_T1 });
      });

      it('stops following from its own read once a guard cancel got no answer', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'maybe_sent', message: 'No reply within 2 seconds.' };
        };
        port.pings.set('t1', 200);
        expect(one.followsWithOwnRead('seed-a')).toBe(true);

        await guardFor(6);

        expect(port.cancels).toEqual(['src']);
        expect(one.followsWithOwnRead('seed-a')).toBe(false);
      });

      it('reads the nodes afresh on a poll after a guard cancel that got no answer', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'maybe_sent', message: 'No reply within 2 seconds.' };
        };
        port.pings.set('t1', 200);
        await guardFor(6);
        const stale = port.nodes.map((each) => ({ ...each, slots: [...each.slots] }));
        finishStep('t1', [[0, 9]]);

        now += 1_000;
        await one.followOnPoll('seed-a', { report: empty(), nodes: stale });

        const stored = await store.getPlacementAction('action-1');
        expect(stored?.steps[0]).toMatchObject({ state: 'done' });
      });

      it('keeps backing off a refused cancel through a round the full pool left blind', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'not_sent', message: 'The connection was lost.' };
        };
        port.pings.set('t1', 200);
        await guardFor(11);
        expect(port.cancels).toEqual(['src', 'src']);

        port.pings.set('t1', 'no_slot');
        await guardFor(1);
        port.pings.set('t1', 200);
        await guardFor(7);
        expect(port.cancels).toEqual(['src', 'src']);

        await guardFor(2);
        expect(port.cancels).toEqual(['src', 'src', 'src']);
      });

      it('pings the source and the target of the running step only', async () => {
        port.pings.set('t2', 200);

        await guardFor(8);

        expect(new Set(port.pinged)).toEqual(new Set(['src', 't1']));
        expect(port.cancels).toEqual([]);
        expect(port.tripped).toEqual([]);
      });

      it('verifies a move whose last step ends while its cancel is refused, and ends it with its verdict', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          return { status: 'not_sent', message: 'The connection was lost.' };
        };
        finishStep('t1', [[0, 9]]);
        now += 10_000;
        await one.followRuns('seed-a');
        now += PLACEMENT_STEP_PAUSE_MS;
        await one.tick();
        expect(port.sends).toHaveLength(2);
        port.report = {
          jobViews: [
            { jobName: 'job-2', sourceNodeId: 'src', targetNodeId: 't2', slotRange: '10-19' },
          ],
          finishedJobs: [],
          failed: [],
        };
        now += 1_000;
        await one.followRuns('seed-a');
        port.pings.set('t2', 200);

        await guardFor(6);
        expect(port.tripped).toHaveLength(1);
        expect(port.cancels).toEqual(['src']);

        finishStep('t2', [[10, 19]]);
        now += 10_000;
        await one.followRuns('seed-a');
        expect((await store.getPlacementAction('action-1'))?.action.state).toBe('verifying');
        expect(await one.cancelSource('seed-a', 'src', ACTOR)).toEqual({ status: 'not_running' });

        now += 11 * MINUTE;
        await one.tick();

        const stored = await store.getPlacementAction('action-1');
        expect(stored?.action.state).toBe('inconclusive');
        expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'done']);
        expect(port.endedActions).toEqual(['action-1']);
      });

      it('keeps PING clients for the nodes it watches only, and closes them all on stop', async () => {
        await guardFor(1);

        const kept = port.kept.at(-1) ?? [];
        expect(new Set(kept.map((node) => node.nodeId))).toEqual(new Set(['src', 't1']));
        expect(kept.every((node) => node.connectionId === 'seed')).toBe(true);

        await one.stop();

        expect(port.kept.at(-1)).toEqual([]);
      });

      it('trips once and raises one warning', async () => {
        port.pings.set('src', null);

        await guardFor(15);

        expect(port.cancels).toEqual(['src']);
        expect(port.tripped).toHaveLength(1);
        const stored = await store.getPlacementAction('action-1');
        expect(stored?.action.gateDecisions.filter((decision) => decision.tripped)).toHaveLength(1);
        expect(stored?.action.gateDecisions.at(-1)?.result.blockers[0]).toMatchObject({
          scope: 'source',
          nodeId: 'src',
        });
      });

      it('tries the cancel again while the node stays slow after a refused cancel', async () => {
        let calls = 0;
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          calls += 1;
          return calls === 1
            ? { status: 'not_sent', message: 'The connection was lost.' }
            : { status: 'sent' };
        };
        port.pings.set('t1', 200);

        await guardFor(6);
        expect(port.cancels).toEqual(['src']);
        await guardFor(4);
        expect(port.cancels).toEqual(['src']);
        await guardFor(1);

        expect(port.cancels).toEqual(['src', 'src']);
        expect(port.tripped).toHaveLength(1);
      });

      it('backs off a refused cancel to 10, 20 and 40 seconds, then tries it every minute', async () => {
        const started = now;
        const tries: number[] = [];
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          tries.push((now - started) / 1_000);
          return { status: 'not_sent', message: 'The connection was lost.' };
        };
        port.pings.set('t1', 200);

        await guardFor(206);

        expect(tries).toEqual([5, 10, 20, 40, 80, 140, 200]);
        expect(port.tripped).toHaveLength(1);
      });

      it('starts the back-off over and records the first try again when the node slows down anew', async () => {
        const started = now;
        const tries: number[] = [];
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          tries.push((now - started) / 1_000);
          return { status: 'not_sent', message: 'The connection was lost.' };
        };
        port.pings.set('t1', 200);
        await guardFor(26);
        port.pings.set('t1', 1);
        await guardFor(2);
        port.pings.set('t1', 200);
        await guardFor(6);

        expect(tries).toEqual([5, 10, 20, 33]);
        expect(
          audits
            .filter((each) => each.action === 'placement.action.abort')
            .map((each) => each.details?.outcome),
        ).toEqual(['refused', 'refused']);
      });

      it('keeps backing off when a slow trip breaks the streak of samples', async () => {
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          now += 3_000;
          return { status: 'not_sent', message: 'The connection was lost.' };
        };
        port.pings.set('t1', 200);

        await guardFor(90);

        expect(
          audits
            .filter((each) => each.action === 'placement.action.abort')
            .map((each) => each.details?.outcome),
        ).toEqual(['refused']);
        expect(port.cancels.length).toBeLessThanOrEqual(5);
      });

      it('records the first try of a trip and the try that is accepted, not the refused ones between', async () => {
        let calls = 0;
        port.cancelSlotMigrations = async (_connectionId, source) => {
          port.cancels.push(source.id);
          calls += 1;
          return calls < 4
            ? { status: 'not_sent', message: 'The connection was lost.' }
            : { status: 'sent' };
        };
        port.pings.set('t1', 200);

        await guardFor(50);

        expect(port.cancels).toHaveLength(4);
        expect(
          audits
            .filter((each) => each.action === 'placement.action.abort')
            .map((each) => [each.actor, each.statusCode, each.details?.outcome]),
        ).toEqual([
          [SYSTEM_PLACEMENT_ACTOR, 502, 'refused'],
          [SYSTEM_PLACEMENT_ACTOR, 200, 'cancelling'],
        ]);
      });

      it('writes nothing and sends no cancel when a cancel by a person was accepted before the trip', async () => {
        port.pings.set('t1', 200);
        await guardFor(5);
        const read = store.getPlacementAction.bind(store);
        jest.spyOn(store, 'getPlacementAction').mockImplementationOnce(async (id) => {
          await store.updatePlacementStep('action-1', 0, ['running'], {
            cancelRequestedAt: now,
            cancelAcceptedAt: now,
          });
          return read(id);
        });

        await guardFor(1);

        expect(port.cancels).toEqual([]);
        expect(port.tripped).toEqual([]);
        const stored = await read('action-1');
        expect(stored?.action.gateDecisions.some((each) => each.tripped)).toBe(false);
        expect(audits.filter((each) => each.action === 'placement.action.abort')).toEqual([]);
      });

      it('trips on the abortLatencyMs the policy has now, not the one the action started with', async () => {
        let policy = storedPolicy({ abortLatencyMs: 300 });
        one.setGate(
          async () => ({ allowed: true, blockers: [], warnings: [] }),
          async () => policy,
        );
        port.pings.set('t1', 200);

        await guardFor(8);
        expect(port.cancels).toEqual([]);

        policy = storedPolicy({ abortLatencyMs: 100 });
        await guardFor(6);

        expect(port.cancels).toEqual(['src']);
        expect(port.tripped).toEqual([
          {
            connectionId: 'seed',
            actionId: 'action-1',
            message: 'PING to node t1 took over 100 ms for 5 seconds.',
          },
        ]);
      });

      it('reads the policy of each round through the guard reader the gate was given', async () => {
        const read: string[] = [];
        one.setGate(
          async () => ({ allowed: true, blockers: [], warnings: [] }),
          async () => {
            read.push('gate');
            return storedPolicy({ abortLatencyMs: 300 });
          },
          async () => {
            read.push('guard');
            return storedPolicy({ abortLatencyMs: 100 });
          },
        );
        port.pings.set('t1', 200);

        await guardFor(6);

        expect(read).toEqual(['guard', 'guard', 'guard', 'guard', 'guard', 'guard']);
        expect(port.cancels).toEqual(['src']);
      });

      it('writes no abort row for a trip whose cancel is blocked, as Cancel does', async () => {
        port.cancelBlocker = () => 'no_sign_in' as never;
        port.pings.set('t1', 200);

        await guardFor(6);

        expect(port.cancels).toEqual([]);
        expect(port.tripped).toHaveLength(1);
        expect(audits.filter((each) => each.action === 'placement.action.abort')).toEqual([]);
      });

      it('writes no abort row for a trip whose step is no longer running, as Cancel does', async () => {
        jest
          .spyOn(one as unknown as { cancelRunning: () => Promise<unknown> }, 'cancelRunning')
          .mockResolvedValue({ status: 'not_running' });
        port.pings.set('t1', 200);

        await guardFor(6);

        expect(port.tripped).toHaveLength(1);
        expect(audits.filter((each) => each.action === 'placement.action.abort')).toEqual([]);
      });

      it('sends no cancel when a job it did not start touches the source and leaves the action aborted_pending', async () => {
        port.report = THEIRS;
        port.pings.set('t1', 200);

        await guardFor(6);

        expect(port.cancels).toEqual([]);
        const stored = await store.getPlacementAction('action-1');
        expect(stored?.action).toMatchObject({
          state: 'aborted_pending',
          message: `${SLOW_T1} Slot migration theirs was not started by this action, so no cancel was sent.`,
        });
        expect(stored?.steps.map((step) => step.state)).toEqual(['running', 'cancelled']);
        expect(port.tripped).toEqual([
          { connectionId: 'seed', actionId: 'action-1', message: SLOW_T1 },
        ]);
        expect(audits.at(-1)).toMatchObject({
          actor: SYSTEM_PLACEMENT_ACTOR,
          statusCode: 409,
          details: { outcome: 'foreign_job', jobName: 'theirs' },
        });
        expect(one.actionOpen('seed-a', false)).toBe(true);
      });

      it('leaves the action running when its step ends just after a foreign job holds back the cancel', async () => {
        port.report = THEIRS;
        port.pings.set('t1', 200);
        const read = store.getPlacementAction.bind(store);
        jest.spyOn(store, 'getPlacementAction').mockImplementation(async (id) => {
          if (audits.some((each) => each.details?.outcome === 'foreign_job')) {
            await store.updatePlacementStep('action-1', 0, ['running'], {
              state: 'done',
              endedAt: now,
            });
          }
          return read(id);
        });

        await guardFor(6);

        expect(port.cancels).toEqual([]);
        expect((await read('action-1'))?.action.state).toBe('running');
      });

      it('answers a manual cancel of an aborted_pending action with the foreign job and ends it aborted once the step ends', async () => {
        port.report = THEIRS;
        port.pings.set('t1', 200);
        await guardFor(6);

        await guardFor(10);
        expect(port.tripped).toHaveLength(1);
        expect(await one.cancelSource('seed-a', 'src', ACTOR)).toEqual({
          status: 'foreign_job',
          jobName: 'theirs',
        });
        expect(port.cancels).toEqual([]);
        await one.tick();
        expect(port.sends).toHaveLength(1);

        finishStep('t1', [[0, 9]]);
        now += 5_000;
        await one.followRuns('seed-a');

        const stored = await store.getPlacementAction('action-1');
        expect(stored?.action).toMatchObject({
          state: 'aborted',
          message: `${SLOW_T1} Slot migration theirs was not started by this action, so no cancel was sent.`,
        });
        expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'cancelled']);
        expect(port.endedActions).toEqual(['action-1']);
        expect(port.sends).toHaveLength(1);
      });

      describe('with one step', () => {
        beforeAll(() => {
          targets = ['t1'];
        });
        afterAll(() => {
          targets = null;
        });

        const stateOf = async () => (await store.getPlacementAction('action-1'))?.action;

        it('verifies an action whose last step finishes under a foreign job and ends it with its verdict', async () => {
          port.report = THEIRS;
          port.pings.set('t1', 200);
          await guardFor(6);
          expect((await stateOf())?.state).toBe('aborted_pending');

          finishStep('t1', [[0, 9]]);
          now += 10_000;
          await one.followRuns('seed-a');
          expect(await stateOf()).toMatchObject({ state: 'verifying', message: null });

          now += 11 * MINUTE;
          await one.tick();

          const stored = await store.getPlacementAction('action-1');
          expect(stored?.action.state).toBe('inconclusive');
          expect(stored?.steps.map((step) => step.state)).toEqual(['done']);
          expect(port.cancels).toEqual([]);
        });

        it('verifies an action whose last step finishes just before a foreign job holds back the cancel', async () => {
          port.report = THEIRS;
          port.pings.set('t1', 200);
          const transition = store.transitionPlacementAction.bind(store);
          jest
            .spyOn(store, 'transitionPlacementAction')
            .mockImplementation(async (id, from, patch) => {
              if (patch.state === 'aborted_pending') {
                await store.updatePlacementStep('action-1', 0, ['running'], {
                  state: 'done',
                  endedAt: now,
                });
              }
              return transition(id, from, patch);
            });

          await guardFor(6);

          expect(port.cancels).toEqual([]);
          expect(await stateOf()).toMatchObject({ state: 'verifying', message: null });
        });
      });

      it('lets a person cancel an aborted_pending action once the other job is gone', async () => {
        port.report = THEIRS;
        port.pings.set('t1', 200);
        await guardFor(6);
        port.report = {
          jobViews: [THEIRS.jobViews[0]],
          finishedJobs: [],
          failed: [],
        };

        const result = await one.cancelSource('seed-a', 'src', ACTOR);

        expect(result.status).toBe('cancelling');
        expect(port.cancels).toEqual(['src']);
        port.report = empty();
        now += 1_000;
        await one.followRuns('seed-a');
        expect((await store.getPlacementAction('action-1'))?.action).toMatchObject({
          state: 'aborted',
          message: SLOW_T1,
        });
      });

      const flush = () => new Promise((resolve) => setImmediate(resolve));

      const replyInTurn = async (
        base: number,
        rounds: Array<[number, number, number] | [number, number, number, number]>,
      ) => {
        const replies = new Map<string, (rtt: number) => void>();
        port.pingNode = (_connectionId, nodeId) => {
          port.pinged.push(nodeId);
          return new Promise((resolve) => replies.set(nodeId, resolve));
        };
        for (const [offset, t1Rtt, srcLag, t1Delay = 0] of rounds) {
          now = base + offset;
          const round = one.guard();
          for (let i = 0; i < 50 && replies.size < 2; i += 1) await flush();
          now += t1Delay;
          replies.get('t1')?.(t1Rtt);
          await flush();
          now += srcLag;
          replies.get('src')?.(1);
          replies.clear();
          await round;
        }
      };

      it('reads the gap between PING replies, not between guard rounds', async () => {
        await replyInTurn(now, [
          [0, 800, 0],
          [1_000, 800, 0],
          [2_000, 800, 300],
          [4_600, 800, 0],
          [5_100, 800, 0],
        ]);

        expect(port.cancels).toEqual([]);
        expect(port.tripped).toEqual([]);
      });

      it('breaks the streak on a gap over 2.5 s between replies when the rounds start closer', async () => {
        await replyInTurn(now, [
          [0, 800, 0, 800],
          [1_000, 800, 0, 2_400],
          [3_400, 800, 0, 800],
          [5_000, 800, 0, 800],
        ]);

        expect(port.cancels).toEqual([]);
        expect(port.tripped).toEqual([]);
      });

      it('does not count the PINGs of an ended action towards a trip of the next one', async () => {
        port.pings.set('t1', 200);
        await guardFor(4);
        expect(port.tripped).toEqual([]);
        await one.cancelSource('seed-a', 'src', ACTOR);
        port.report = empty();
        await one.followRuns('seed-a');
        expect((await store.getPlacementAction('action-1'))?.action.state).toBe('aborted');
        await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
        port.report = {
          jobViews: [
            { jobName: 'job-2', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          ],
          finishedJobs: [],
          failed: [],
        };
        await one.followRuns('seed-a');
        expect((await store.getPlacementAction('action-2'))?.steps[0]?.state).toBe('running');
        now += 1_000;

        await one.guard();

        expect(port.tripped).toEqual([]);
        expect(port.cancels).toEqual(['src']);
        expect((await store.getPlacementAction('action-2'))?.action.state).toBe('running');
      });

      it('sends the cancel without waiting for the guard event to be stored', async () => {
        let release: () => void = () => undefined;
        let held = 0;
        const raise = port.placementGuardTripped.bind(port);
        port.placementGuardTripped = async (connectionId, action, message) => {
          held += 1;
          await new Promise<void>((resolve) => (release = resolve));
          await raise(connectionId, action, message);
        };
        port.pings.set('t1', 200);
        await guardFor(5);

        const round = await Promise.race([
          one.guard().then(() => 'sampled'),
          new Promise((resolve) => setTimeout(() => resolve('stuck'), 200)),
        ]);

        expect(round).toBe('sampled');
        expect(port.cancels).toEqual(['src']);
        expect(held).toBe(1);
        now += 6_000;
        await one.guard();
        expect(held).toBe(1);
        release();
        await one.stop();
        expect(port.tripped).toHaveLength(1);
      });

      it('still trips on slow replies that come back once a second', async () => {
        const base = now;

        await replyInTurn(base, [
          [0, 800, 300],
          [1_000, 800, 0],
          [2_000, 800, 0],
          [3_000, 800, 0],
          [4_000, 800, 0],
        ]);
        expect(port.cancels).toEqual([]);
        await replyInTurn(base, [[5_000, 800, 0]]);

        expect(port.cancels).toEqual(['src']);
        expect(port.tripped).toHaveLength(1);
      });

      it('closes the guard event of an action that ends while the event is raised', async () => {
        const order: string[] = [];
        const ended = port.placementActionEnded.bind(port);
        port.placementActionEnded = async (action) => {
          order.push(`ended ${action.id}`);
          await ended(action);
        };
        port.placementGuardTripped = async (connectionId, action, message) => {
          const done = await store.transitionPlacementAction(action.id, ['running'], {
            state: 'succeeded',
            message: null,
          });
          if (done) await port.placementActionEnded(done);
          port.tripped.push({ connectionId, actionId: action.id, message });
          order.push(`tripped ${action.id}`);
        };
        port.pings.set('t1', 200);

        await guardFor(6);

        expect(order).toEqual(['ended action-1', 'tripped action-1', 'ended action-1']);
        expect(port.cancels).toEqual([]);
      });

      it('closes the guard event on a later tick when the read after the warning fails', async () => {
        const order: string[] = [];
        const ended = port.placementActionEnded.bind(port);
        port.placementActionEnded = async (action) => {
          order.push(`ended ${action.id}`);
          await ended(action);
        };
        let failRead = false;
        const read = store.getPlacementAction.bind(store);
        jest.spyOn(store, 'getPlacementAction').mockImplementation(async (id) => {
          if (failRead) {
            failRead = false;
            throw new Error('storage is down');
          }
          return read(id);
        });
        port.placementGuardTripped = async (connectionId, action, message) => {
          const done = await store.transitionPlacementAction(action.id, ['running'], {
            state: 'succeeded',
            message: null,
          });
          if (done) await port.placementActionEnded(done);
          port.tripped.push({ connectionId, actionId: action.id, message });
          order.push(`tripped ${action.id}`);
          failRead = true;
        };
        port.pings.set('t1', 200);

        await guardFor(6);
        expect(order).toEqual(['ended action-1', 'tripped action-1']);
        await one.tick();

        expect(order).toEqual(['ended action-1', 'tripped action-1', 'ended action-1']);
      });

      it('keeps sampling and tripping other actions while a slow trip is handled', async () => {
        port.nodes = [...port.nodes, node('t4', [[800, 900]])];
        port.plans.set('t3', plan('t3', ['t4']));
        await one.run('other', 't3', confirmed('t3'), ACTOR, POLICY);
        let release: () => void = () => undefined;
        let held = 0;
        const raise = port.placementGuardTripped.bind(port);
        port.placementGuardTripped = async (connectionId, action, message) => {
          if (action.id === 'action-1') {
            held += 1;
            await new Promise<void>((resolve) => (release = resolve));
          }
          await raise(connectionId, action, message);
        };
        port.pings.set('t1', 200);
        await guardFor(5);
        const first = one.guard();
        for (let i = 0; i < 50 && held === 0; i += 1) await flush();
        expect(held).toBe(1);
        port.pings.set('t4', 200);

        for (let second = 1; second <= 12; second += 1) {
          now += 1_000;
          const round = await Promise.race([
            one.guard().then(() => 'sampled'),
            new Promise((resolve) => setTimeout(() => resolve('stuck'), 200)),
          ]);
          expect(round).toBe('sampled');
        }

        expect(port.cancels).toEqual(['src', 't3']);
        expect(held).toBe(1);
        release();
        await first;
        expect(port.cancels).toEqual(['src', 't3']);
      });

      it('waits on stop for a trip handler in flight', async () => {
        let release: () => void = () => undefined;
        let held = false;
        const raise = port.placementGuardTripped.bind(port);
        port.placementGuardTripped = async (connectionId, action, message) => {
          held = true;
          await new Promise<void>((resolve) => (release = resolve));
          await raise(connectionId, action, message);
        };
        port.pings.set('t1', 200);
        await guardFor(5);
        void one.guard();
        for (let i = 0; i < 50 && !held; i += 1) await flush();
        let stopped = false;
        const stopping = one.stop().then(() => {
          stopped = true;
        });

        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(stopped).toBe(false);
        release();
        await stopping;
        expect(port.tripped).toHaveLength(1);
      });

      it('still trips an action whose cached row is dropped during the PINGs', async () => {
        port.pings.set('t1', 200);
        await guardFor(5);
        const ping = port.pingNode.bind(port);
        port.pingNode = async (connectionId, nodeId) => {
          const cache = (one as unknown as { cache: Map<string, Map<string, unknown>> }).cache;
          for (const entries of cache.values()) entries.delete('action-1');
          return ping(connectionId, nodeId);
        };

        await guardFor(1);

        expect(warnings.join('\n')).not.toContain('guard round failed');
        expect(port.cancels).toEqual(['src']);
      });

      it('cancels nothing when the tripped action ends and another starts on its source during the PINGs', async () => {
        port.pings.set('t1', 200);
        await guardFor(5);
        const other = new FakePort();
        other.nodes = port.nodes;
        const ping = port.pingNode.bind(port);
        let swapped = false;
        port.pingNode = async (connectionId, nodeId) => {
          if (!swapped) {
            swapped = true;
            await store.transitionPlacementAction('action-1', ['running'], {
              state: 'aborted',
              message: 'Ended by another monitor.',
            });
            await runner(other).run('seed-a', 'src', confirmed(), ACTOR, POLICY);
          }
          return ping(connectionId, nodeId);
        };

        await guardFor(1);

        expect(other.sends).toHaveLength(1);
        expect(port.cancels).toEqual([]);
        const started = await store.getPlacementAction('action-2');
        expect(started?.action.state).toBe('running');
        expect(started?.steps[0]).toMatchObject({ state: 'running', cancelRequestedAt: null });
        expect(audits.filter((each) => each.action === 'placement.action.abort')).toEqual([]);
      });

      it('cancels nothing when the tripped step ends and the next one starts during the PINGs', async () => {
        port.pings.set('t1', 200);
        await guardFor(5);
        const other = new FakePort();
        let later = now + 10_000;
        const elsewhere = new PlacementRunner({
          store,
          port: other,
          now: () => later,
          newId: () => `action-${++ids}`,
          audit: (input) => audits.push(input),
          warn: (message) => warnings.push(message),
        });
        elsewhere.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
        const ping = port.pingNode.bind(port);
        let swapped = false;
        port.pingNode = async (connectionId, nodeId) => {
          if (!swapped) {
            swapped = true;
            finishStep('t1', [[0, 9]]);
            other.nodes = port.nodes;
            await elsewhere.followRuns('seed-a');
            later += PLACEMENT_STEP_PAUSE_MS;
            await elsewhere.tick();
            port.report = {
              jobViews: [
                { jobName: 'job-2', sourceNodeId: 'src', targetNodeId: 't2', slotRange: '10-19' },
              ],
              finishedJobs: [],
              failed: [],
            };
          }
          return ping(connectionId, nodeId);
        };

        await guardFor(1);

        expect(other.sends).toHaveLength(1);
        expect(port.cancels).toEqual([]);
        const stored = await store.getPlacementAction('action-1');
        expect(stored?.action.state).toBe('running');
        expect(stored?.steps[1]).toMatchObject({ state: 'running', cancelRequestedAt: null });
        expect(stored?.action.gateDecisions.some((decision) => decision.tripped)).toBe(false);
      });

      describe('with three steps', () => {
        beforeAll(() => {
          targets = ['t1', 't2', 't3'];
        });
        afterAll(() => {
          targets = null;
        });

        let later: number;

        const sendNextElsewhere = async () => {
          const other = new FakePort();
          later = now + 10_000;
          const elsewhere = new PlacementRunner({
            store,
            port: other,
            now: () => later,
            newId: () => `action-${++ids}`,
            audit: (input) => audits.push(input),
            warn: (message) => warnings.push(message),
          });
          elsewhere.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
          finishStep('t1', [[0, 9]]);
          other.nodes = port.nodes;
          await elsewhere.followRuns('seed-a');
          later += PLACEMENT_STEP_PAUSE_MS;
          await elsewhere.tick();
          port.report = {
            jobViews: [
              { jobName: 'job-2', sourceNodeId: 'src', targetNodeId: 't2', slotRange: '10-19' },
            ],
            finishedJobs: [],
            failed: [],
          };
        };

        it('stores no trip for a step that ended during the PINGs, and sends the next step', async () => {
          port.pings.set('t1', 200);
          await guardFor(5);
          const ping = port.pingNode.bind(port);
          let swapped = false;
          port.pingNode = async (connectionId, nodeId) => {
            if (!swapped) {
              swapped = true;
              await sendNextElsewhere();
            }
            return ping(connectionId, nodeId);
          };

          await guardFor(1);

          let stored = await store.getPlacementAction('action-1');
          expect(stored?.action.gateDecisions.some((decision) => decision.tripped)).toBe(false);
          expect(port.cancels).toEqual([]);
          finishStep('t2', [[10, 19]]);
          now = later + 10_000;
          await one.followRuns('seed-a');
          now += PLACEMENT_STEP_PAUSE_MS;
          await one.tick();

          stored = await store.getPlacementAction('action-1');
          expect(stored?.action.state).toBe('running');
          expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'done', 'running']);
          expect(port.sends.map((sent) => sent.targetNodeId)).toEqual(['t1', 't3']);
        });

        it('cancels nothing when a retried write finds the step ended and the next not sent', async () => {
          port.pings.set('t1', 200);
          await guardFor(5);
          const transition = store.transitionPlacementAction.bind(store);
          let swapped = false;
          store.transitionPlacementAction = async (...args) => {
            if (!swapped && args[2].gateDecisions?.at(-1)?.tripped) {
              swapped = true;
              finishStep('t1', [[0, 9]]);
              await one.followRuns('seed-a');
              return null;
            }
            return transition(...args);
          };

          await guardFor(1);

          const stored = await store.getPlacementAction('action-1');
          expect(swapped).toBe(true);
          expect(stored?.action.gateDecisions.some((decision) => decision.tripped)).toBe(false);
          expect(stored?.action.state).toBe('running');
          expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'planned', 'planned']);
          expect(port.cancels).toEqual([]);
          expect(audits.filter((each) => each.action === 'placement.action.abort')).toEqual([]);
        });

        it('stores no trip on a retried write once the next step has started', async () => {
          port.pings.set('t1', 200);
          await guardFor(5);
          const transition = store.transitionPlacementAction.bind(store);
          let swapped = false;
          store.transitionPlacementAction = async (...args) => {
            if (!swapped && args[2].gateDecisions?.at(-1)?.tripped) {
              swapped = true;
              await sendNextElsewhere();
              return null;
            }
            return transition(...args);
          };

          await guardFor(1);

          const stored = await store.getPlacementAction('action-1');
          expect(swapped).toBe(true);
          expect(stored?.action.gateDecisions.some((decision) => decision.tripped)).toBe(false);
          expect(stored?.action.state).toBe('running');
          expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'running', 'planned']);
          expect(port.cancels).toEqual([]);
        });
      });
    });

    it('ends an action cancelled between steps and closes its event', async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');

      const result = await one.cancelSource('seed-a', 'src', ACTOR);

      expect(result.status).toBe('cancelling');
      expect(port.cancels).toEqual([]);
      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('aborted');
      expect(port.resolved).toEqual([['event-1']]);
      expect(audits.at(-1)).toMatchObject({
        action: 'placement.action.abort',
        statusCode: 200,
        details: { step: null, outcome: 'cancelling' },
      });
    });

    const heldRead = (on: FakePort) => {
      const held: { release?: () => void } = {};
      let calls = 0;
      on.readSlotMoves = () => {
        calls += 1;
        const read = { report: on.report, nodes: on.nodes };
        if (calls > 1) return Promise.resolve(read);
        return new Promise((resolve) => {
          held.release = () => resolve(read);
        });
      };
      return held;
    };

    const flush = async () => {
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    it('cancels the step another runner sent while the cancel read the cluster, and keeps the action open', async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      const other = new FakePort();
      other.nodes = port.nodes;
      const held: { release?: () => void } = {};
      const read = store.getPlacementAction.bind(store);
      const spy = jest.spyOn(store, 'getPlacementAction').mockImplementationOnce(async (id) => {
        const snapshot = await read(id);
        await new Promise<void>((resolve) => {
          held.release = resolve;
        });
        return snapshot;
      });

      const cancelling = runner(other).cancelSource('seed-a', 'src', ACTOR);
      await flush();
      expect(held.release).toBeDefined();
      await one.tick();
      spy.mockRestore();
      expect(port.sends).toHaveLength(2);
      held.release?.();
      const result = await cancelling;

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('running');
      expect(stored?.steps[1].state).toBe('running');
      expect(stored?.steps[1].cancelAcceptedAt).not.toBeNull();
      expect(other.cancels).toEqual(['src']);
      expect(result.status).toBe('cancelling');
    });

    it('does not send a claimed step that a cancel reached before the send', async () => {
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      const held: { release?: () => void } = {};
      const count = store.placementStepsSince.bind(store);
      const spy = jest
        .spyOn(store, 'placementStepsSince')
        .mockImplementationOnce(async (seedId, since) => {
          const steps = await count(seedId, since);
          await new Promise<void>((resolve) => {
            held.release = resolve;
          });
          return steps;
        });

      const ticking = one.tick();
      await flush();
      expect(held.release).toBeDefined();
      spy.mockRestore();
      const other = new FakePort();
      other.nodes = port.nodes;
      expect((await runner(other).cancelSource('seed-a', 'src', ACTOR)).status).toBe('cancelling');
      held.release?.();
      await ticking;

      expect(port.sends).toHaveLength(1);
      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('aborted');
      expect(stored?.steps[1]).toMatchObject({
        state: 'cancelled',
        sendingAt: null,
        job: { state: 'cancelled', message: 'Cancelled before this step was sent.' },
      });
    });

    it('does not move to verifying while another runner sends the step the gate held', async () => {
      const closed: PlacementGateResult = {
        allowed: false,
        blockers: [{ kind: 'budget', scope: 'cluster', message: 'Budget used.' } as never],
        warnings: [],
      };
      one.setGate(async () => closed);
      finishStep('t1', [[0, 9]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      now += PLACEMENT_STEP_BLOCKED_MS;
      const held = heldRead(port);
      const other = new FakePort();
      other.nodes = port.nodes;

      const verifying = one.tick();
      await flush();
      await runner(other).tick();
      expect(other.sends).toHaveLength(1);
      held.release?.();
      await verifying;

      const stored = await store.getPlacementAction('action-1');
      expect(stored?.action.state).toBe('running');
      expect(stored?.steps.map((step) => step.state)).toEqual(['done', 'running']);
    });

    it('answers not_running for a source with no running action', async () => {
      expect(await one.cancelSource('seed-a', 't2', ACTOR)).toEqual({ status: 'not_running' });
      expect(audits.map((each) => each.action)).toEqual(['placement.action.start']);
    });

    it('lists the action as one run view with a job per step', async () => {
      const runs = await one.followRuns('seed-b');

      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        sourceShardId: 'src',
        state: 'running',
        startedBy: { userId: 'u1', email: 'ops@example.com' },
        jobs: [
          { targetShardId: 't1', state: 'running', jobName: 'job-1' },
          { targetShardId: 't2', state: 'planned' },
        ],
      });
    });
  });

  describe('with a proposal', () => {
    const propose = async (source = 'src') => {
      const proposedPlan = port.plans.get(source) ?? plan(source);
      const id = `proposal-${source}`;
      const steps = stepsOf(id, proposedPlan, (each) => each.keyCount * 10);
      await store.createPlacementAction(
        {
          id,
          connectionId: 'seed',
          clusterNodes: [source, ...proposedPlan.moves.map((each) => each.targetShardId)],
          kind: 'spread',
          state: 'proposed',
          modeAtCreation: 'approve',
          plan: proposedPlan,
          settingsSnapshot: defaultPlacementSettings(),
          policyVersion: 0,
          gateDecisions: [],
          approvedBy: null,
          proposedBy: null,
          loadBefore: null,
          loadProjected: { projectedRatio: 1.2 },
          loadMeasured: null,
          verdict: null,
          sourceShardId: source,
          rollbackOf: null,
          rolledBackBy: null,
          createdAt: START,
          approvedAt: null,
          startedAt: null,
          endedAt: null,
          verifiedAt: null,
          anomalyEventIds: [],
          message: null,
        },
        steps,
      );
      return id;
    };

    it('follows a run behind a full page of newer proposals and expiries', async () => {
      const id = await propose();
      const made = runner();
      await made.approve(id, confirmed(), ACTOR, 'ui', POLICY);
      const proposal = (await store.getPlacementAction(id))!;
      for (let i = 0; i < 150; i += 1) {
        await store.createPlacementAction(
          {
            ...proposal.action,
            id: `later-${i}`,
            state: i % 5 ? 'expired' : 'proposed',
            createdAt: START + 1 + i,
            approvedAt: null,
            startedAt: null,
          },
          [],
        );
      }

      const runs = await made.followRuns('seed-a');

      expect(runs.map((run) => run.state)).toEqual(['running']);
    });

    it('refuses a manual run while its source has an open proposal, naming it', async () => {
      const id = await propose();

      const result = await runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);

      expect(result).toEqual({ status: 'open_action', actionId: id, state: 'proposed' });
      expect(port.sends).toEqual([]);
      expect((await store.listOpenPlacementActions()).map((each) => each.id)).toEqual([id]);
    });

    it('checks the first step of a proposal with its own bytes before approving it', async () => {
      const id = await propose();
      const made = runner();
      const full: PlacementGateResult = {
        allowed: false,
        blockers: [{ kind: 'target_memory', scope: 'target', nodeId: 't1', detail: 'full' }],
        warnings: [],
      };
      const gate = jest.fn(async (_action: PlacementAction, step: PlacementStep) =>
        step.index === 0 ? full : { allowed: true, blockers: [], warnings: [] },
      );
      made.setGate(gate);

      const result = await made.approve(id, confirmed(), ACTOR, 'ui', POLICY);

      expect(result).toEqual({ status: 'blocked', blockedBy: 'gate', blockers: full.blockers });
      expect(gate).toHaveBeenCalledWith(
        expect.objectContaining({ id }),
        expect.objectContaining({ index: 0, bytesEstimated: expect.any(Number) }),
        undefined,
      );
      expect(port.sends).toEqual([]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('proposed');
    });

    it('stores the first step decision with the approval', async () => {
      const id = await propose();
      const warned: PlacementGateResult = {
        allowed: true,
        blockers: [],
        warnings: [{ kind: 'target_memory', scope: 'target', nodeId: 't1', detail: '85%' }],
      };
      const made = runner();
      made.setGate(async () => warned);

      expect((await made.approve(id, confirmed(), ACTOR, 'ui', POLICY)).status).toBe('started');

      expect((await store.getPlacementAction(id))?.action.gateDecisions).toEqual([
        { at: now, stepIndex: 0, result: warned },
      ]);
    });

    it('starts an approved proposal with the moves it showed', async () => {
      const id = await propose();
      const prepare = jest.spyOn(port, 'prepareSlotMove');
      now += MINUTE;
      const result = await runner().approve(id, confirmed(), ACTOR, 'mcp', POLICY);
      expect(result.status).toBe('started');
      expect(prepare).toHaveBeenCalledWith('seed', 'src', confirmed(), { part: true });
      const read = await store.getPlacementAction(id);
      expect(read?.action).toMatchObject({
        state: 'running',
        approvedBy: { source: 'mcp', ...ACTOR },
        approvedAt: START + MINUTE,
        policyVersion: POLICY.version,
      });
      expect(read?.steps.map((step) => step.bytesEstimated)).toEqual([5000, 5000]);
      expect(port.sends.map((each) => each.targetNodeId)).toEqual(['t1']);
    });

    it('checks a proposal once when the caller already checked it', async () => {
      const id = await propose();
      now += MINUTE;
      const made = runner();
      const checked = (await store.getPlacementAction(id))!;
      expect(await made.checkProposal(checked, confirmed())).toBeNull();
      const check = jest.spyOn(made, 'checkProposal');

      const result = await made.approve(id, confirmed(), ACTOR, 'ui', POLICY, checked);

      expect(result.status).toBe('started');
      expect(check).not.toHaveBeenCalled();
    });

    it('expires a proposal into the cache with its steps cancelled', async () => {
      const id = await propose();
      const made = runner();

      const expired = await made.expireProposal(id, 'Gone.');

      expect(expired).toMatchObject({ id, state: 'expired', message: 'Gone.' });
      const read = await store.getPlacementAction(id);
      expect(read?.steps.map((step) => step.job?.message)).toEqual([
        'Not sent: the proposal expired.',
        'Not sent: the proposal expired.',
      ]);
      expect(await made.expireProposal(id, 'Again.')).toBeNull();
    });

    it('starts a proposal confirmed with its moves in another order, in its own order', async () => {
      const id = await propose();
      now += MINUTE;

      const result = await runner().approve(id, [...confirmed()].reverse(), ACTOR, 'ui', POLICY);

      expect(result.status).toBe('started');
      expect(port.sends.map((each) => each.targetNodeId)).toEqual(['t1']);
    });

    it('refuses moves that differ from the proposal', async () => {
      const id = await propose();
      const stale = confirmed().slice(0, 1);
      expect(await runner().approve(id, stale, ACTOR, 'ui', POLICY)).toEqual({
        status: 'changed',
        reason: 'plan_changed',
      });
      expect((await store.getPlacementAction(id))?.action.state).toBe('proposed');
      expect(port.sends).toEqual([]);
    });

    it('expires a proposal whose plan the server no longer holds', async () => {
      const id = await propose();
      jest
        .spyOn(port, 'prepareSlotMove')
        .mockResolvedValue({ status: 'changed', reason: 'plan_changed' } as never);

      const result = await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY);

      expect(result).toEqual({ status: 'changed', reason: 'plan_changed' });
      const read = await store.getPlacementAction(id);
      expect(read?.action).toMatchObject({
        state: 'expired',
        message: 'The plan changed before it was approved.',
      });
      expect(read?.steps.every((step) => step.state === 'cancelled')).toBe(true);
      expect(port.sends).toEqual([]);
    });

    it('expires a proposal of a removed connection instead of failing it', async () => {
      const id = await propose();

      await runner().connectionRemoved('seed');

      const read = await store.getPlacementAction(id);
      expect(read?.action).toMatchObject({
        state: 'expired',
        message: 'The connection was removed while this action was open.',
      });
      expect(read?.steps.every((step) => step.state === 'cancelled')).toBe(true);
    });

    it('expires an approved action of a removed connection that never started', async () => {
      const id = await propose();
      await store.transitionPlacementAction(id, ['proposed'], {
        state: 'approved',
        approvedAt: START,
        anomalyEventIds: ['event-1'],
      });

      await runner().connectionRemoved('seed');

      const read = await store.getPlacementAction(id);
      expect(read?.action).toMatchObject({
        state: 'expired',
        message: 'The connection was removed while this action was open.',
      });
      expect(read?.steps.every((step) => step.state === 'cancelled')).toBe(true);
      expect(port.resolved).toEqual([['event-1']]);
      expect(port.sends).toEqual([]);
    });

    it('keeps a proposal open when this monitor holds no plan for its hot shard yet', async () => {
      const id = await propose();
      jest.spyOn(port, 'prepareSlotMove').mockResolvedValue({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          {
            kind: 'unknown',
            scope: 'source',
            detail:
              'This monitor has no plan for the hot shard yet, so the proposal stays open. Try again in a minute.',
          },
        ],
      } as never);

      const result = await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY);

      expect(result).toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          {
            kind: 'unknown',
            scope: 'source',
            detail:
              'This monitor has no plan for the hot shard yet, so the proposal stays open. Try again in a minute.',
          },
        ],
      });
      expect(PLACEMENT_HTTP_STATUS[result.status]).toBe(403);
      const read = await store.getPlacementAction(id);
      expect(read?.action.state).toBe('proposed');
      expect(read?.steps.every((step) => step.state === 'planned')).toBe(true);
      expect(port.sends).toEqual([]);
    });

    it('keeps a proposal open while another approved proposal runs', async () => {
      const first = await propose('src');
      const second = await propose('src2');
      const made = runner();
      expect((await made.approve(first, confirmed(), ACTOR, 'ui', POLICY)).status).toBe('started');
      jest
        .spyOn(port, 'prepareSlotMove')
        .mockResolvedValue({ status: 'blocked', blockedBy: 'migration_running' } as never);

      const result = await made.approve(second, confirmed('src2'), ACTOR, 'ui', POLICY);

      expect(result).toEqual({ status: 'blocked', blockedBy: 'migration_running' });
      expect(PLACEMENT_HTTP_STATUS[result.status]).toBe(403);
      expect((await store.getPlacementAction(second))?.action.state).toBe('proposed');
    });

    it.each([
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['rolling_back', 'rolling back'],
      ['aborted_pending', 'stopping'],
    ] as const)(
      'keeps a proposal open while another monitor holds one of its nodes %s, naming the holder',
      async (state, said) => {
        const id = await propose();
        const holderPlan = plan('t3', ['t1']);
        await store.createPlacementAction(
          {
            ...(await store.getPlacementAction(id))!.action,
            id: 'holder',
            clusterNodes: ['t3', 't1'],
            plan: holderPlan,
            sourceShardId: 't3',
            state: 'approved',
            proposedBy: 'monitor-b',
          },
          [],
        );
        await store.transitionPlacementAction('holder', ['approved'], {
          state: 'running',
          startedAt: START,
        });
        if (state !== 'running') {
          await store.transitionPlacementAction('holder', ['running'], { state });
        }

        const result = await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY);

        expect(result).toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [
            {
              kind: 'migration_running',
              scope: 'target',
              nodeId: 't1',
              detail: `Placement action holder is ${said} on t1:6379, a node of this plan, so the proposal stays open. Approve it again once that action ends.`,
            },
          ],
        });
        expect(PLACEMENT_HTTP_STATUS[result.status]).toBe(403);
        const read = await store.getPlacementAction(id);
        expect(read?.action).toMatchObject({ state: 'proposed', approvedBy: null });
        expect(read?.steps.every((step) => step.state === 'planned')).toBe(true);
        expect(port.sends).toEqual([]);
      },
    );

    it('names the hot shard when another action holds it', async () => {
      const id = await propose();
      await store.createPlacementAction(
        {
          ...(await store.getPlacementAction(id))!.action,
          id: 'holder',
          clusterNodes: ['t3', 'src'],
          plan: plan('t3', ['src']),
          sourceShardId: 't3',
          state: 'approved',
        },
        [],
      );
      await store.transitionPlacementAction('holder', ['approved'], {
        state: 'running',
        startedAt: START,
      });

      const result = await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY);

      expect(result).toMatchObject({
        blockers: [
          {
            scope: 'source',
            nodeId: 'src',
            detail: expect.stringContaining('Placement action holder is running on src:6379'),
          },
        ],
      });
      expect((await store.getPlacementAction(id))?.action.state).toBe('proposed');
    });

    it('ends a proposal whose node another monitor took after the check', async () => {
      const id = await propose();
      const transition = store.transitionPlacementAction.bind(store);
      jest
        .spyOn(store, 'transitionPlacementAction')
        .mockImplementation(async (actionId, from, patch) => {
          if (actionId === id && patch.state === 'running') {
            await store.createPlacementAction(
              {
                ...(await store.getPlacementAction(id))!.action,
                id: 'holder',
                clusterNodes: ['t3', 't1'],
                plan: plan('t3', ['t1']),
                sourceShardId: 't3',
                state: 'approved',
                approvedBy: null,
                proposedBy: 'monitor-b',
              },
              [],
            );
            await transition('holder', ['approved'], { state: 'running', startedAt: START });
          }
          return transition(actionId, from, patch);
        });

      const result = await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY);

      expect(result).toEqual({
        status: 'not_proposed',
        state: 'expired',
        message: 'Another placement action holds a node of this plan, so this proposal ended.',
      });
      expect(PLACEMENT_HTTP_STATUS[result.status]).toBe(409);
      const read = await store.getPlacementAction(id);
      expect(read?.action).toMatchObject({
        state: 'expired',
        message: 'Another placement action holds a node of this plan.',
      });
      expect(read?.steps.some((step) => step.state === 'planned')).toBe(false);
      expect(port.sends).toEqual([]);
    });

    it.each([
      ['no_plan', 'The hot shard has no plan any more, so this proposal ended.'],
      ['slots_moved', 'The hot shard no longer owns these slots, so this proposal ended.'],
      ['source_unhealthy', 'The hot shard is not a healthy primary now, so this proposal ended.'],
      ['target_unhealthy', 'A target shard is not a healthy primary now, so this proposal ended.'],
      [
        'policy_excludes',
        'The placement policy now excludes a shard or a slot of this proposal, so it ended.',
      ],
    ])(
      'expires a proposal whose plan the recheck drops with %s, storing the message it answers',
      async (reason, message) => {
        const id = await propose();
        jest
          .spyOn(port, 'prepareSlotMove')
          .mockResolvedValue({ status: 'changed', reason } as never);

        const result = await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY);

        expect(result).toEqual({ status: 'changed', reason });
        const read = await store.getPlacementAction(id);
        expect(read?.action).toMatchObject({ state: 'expired', message });
        expect(placementRefusal(result as never, { proposal: true }).getResponse()).toMatchObject({
          message,
        });
        expect(read?.steps.every((step) => step.state === 'cancelled')).toBe(true);
      },
    );

    it('holds an approval back while an Auto action of the cluster is open', async () => {
      const id = await propose();
      await store.createPlacementAction(
        {
          ...(await store.getPlacementAction(id))!.action,
          id: 'auto-1',
          clusterNodes: ['z9', 'z8'],
          plan: plan('z9', ['z8']),
          sourceShardId: 'z9',
          state: 'approved',
          modeAtCreation: 'auto',
          approvedBy: null,
        },
        [],
      );

      expect(await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY)).toEqual({
        status: 'blocked',
        blockedBy: 'migration_running',
      });
      expect((await store.getPlacementAction(id))?.action.state).toBe('proposed');
    });

    it('answers that an action is no longer proposed', async () => {
      const id = await propose();
      await runner().reject(id);
      expect(await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY)).toEqual({
        status: 'not_proposed',
        state: 'rejected',
      });
      expect(await runner().approve('missing', confirmed(), ACTOR, 'ui', POLICY)).toEqual({
        status: 'not_found',
      });
    });

    it('refuses and expires a proposal past its 30 minutes', async () => {
      const id = await propose();
      now = START + 30 * MINUTE;
      const prepare = jest.spyOn(port, 'prepareSlotMove');

      expect(await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY)).toEqual({
        status: 'not_proposed',
        state: 'expired',
      });
      const read = await store.getPlacementAction(id);
      expect(read?.action).toMatchObject({
        state: 'expired',
        message: 'Not approved within 30 minutes.',
      });
      expect(read?.steps.map((step) => [step.state, step.job?.message])).toEqual([
        ['cancelled', 'Not sent: the proposal expired.'],
        ['cancelled', 'Not sent: the proposal expired.'],
      ]);
      expect(prepare).not.toHaveBeenCalled();
      expect(port.sends).toEqual([]);
    });

    it('reuses the baseline of an approved action after a restart of the monitor that started it', async () => {
      const id = await propose();
      const baseline = [
        { nodeId: 'src', shardId: 'src', p50Ms: 1 },
        { nodeId: 't1', shardId: 't1', p50Ms: 30 },
        { nodeId: 't2', shardId: 't2', p50Ms: 2 },
      ];
      let one = runner(port, 'instance-1:host-a');
      await one.approve(id, confirmed(), ACTOR, 'ui', { ...POLICY, pingBaseline: baseline });
      expect((await store.getPlacementAction(id))?.action.loadBefore).toEqual({
        pings: baseline,
        monitorId: 'instance-1:host-a',
      });
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed');
      await one.stop();
      one = runner(port, 'instance-1:host-a');
      await one.followRuns('seed');
      port.pings.set('t1', 100);

      for (let second = 0; second < 6; second += 1) {
        await one.guard();
        now += 1_000;
      }

      expect(port.cancels).toEqual(['src']);
      expect(port.tripped.map((each) => each.message)).toEqual([
        'PING to node t1 took over 90 ms for 5 seconds.',
      ]);
    });

    it('approves a proposal just inside its 30 minutes', async () => {
      const id = await propose();
      now = START + 30 * MINUTE - 1;

      expect((await runner().approve(id, confirmed(), ACTOR, 'ui', POLICY)).status).toBe('started');
    });

    it('leaves the proposal open when its first move is bigger than the hourly byte limit', async () => {
      const id = await propose();
      const result = await runner().approve(id, confirmed(), ACTOR, 'ui', {
        ...POLICY,
        settings: { ...POLICY.settings, maxBytesPerHour: 4000 },
      });
      expect(result).toMatchObject({ status: 'blocked', blockedBy: 'gate' });
      expect((await store.getPlacementAction(id))?.action.state).toBe('proposed');
    });

    it('leaves the proposal open when the steps of the last hour spent the budget', async () => {
      const id = await propose();
      const limits = { ...POLICY, settings: { ...POLICY.settings, maxBytesPerHour: 9000 } };
      const [first] = (await store.getPlacementAction(id))?.steps ?? [];
      jest.spyOn(store, 'placementStepsSince').mockResolvedValue([
        {
          ...first,
          actionId: 'earlier',
          sourceShardId: 'other',
          bytesEstimated: 5000,
          state: 'done',
          sendingAt: now - 10 * MINUTE,
        },
      ]);

      const result = await runner().approve(id, confirmed(), ACTOR, 'ui', limits);

      expect(result).toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [PLACEMENT_BUDGET_USED],
      });
      expect((await store.getPlacementAction(id))?.action.state).toBe('proposed');
    });

    it('rejects a proposal and cancels its planned steps', async () => {
      const id = await propose();
      const result = await runner().reject(id);
      expect(result).toMatchObject({ status: 'rejected', action: { id, state: 'rejected' } });
      const read = await store.getPlacementAction(id);
      expect(read?.action.endedAt).not.toBeNull();
      expect(read?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
    });

    it('counts each change of an action state in its cluster', async () => {
      const id = await propose();
      const made = runner();
      const before = made.revisionOf('seed');

      await made.reject(id);

      expect(made.revisionOf('seed')).toBeGreaterThan(before);
      expect(made.revisionOf('other')).toBe(0);
    });

    it('reads no proposal while ticking', async () => {
      await propose();
      const made = runner();
      const read = jest.spyOn(store, 'getPlacementAction');

      await made.tick();

      expect(read).not.toHaveBeenCalled();
    });

    it('does not count a proposal as an open run', async () => {
      await propose();
      const made = runner();
      await made.tick();
      expect(made.actionOpen('seed')).toBe(false);
    });

    it('asks the proposer on its own pass and not during a tick', async () => {
      const made = runner();
      const proposer = jest.fn(async () => {});
      made.setProposer(proposer);
      await made.tick();
      expect(proposer).not.toHaveBeenCalled();
      await made.propose();
      expect(proposer).toHaveBeenCalledTimes(1);
    });

    it('runs one proposer pass at a time and waits for it when stopping', async () => {
      const made = runner();
      let finish: () => void = () => {};
      const proposer = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      made.setProposer(proposer);
      const first = made.propose();
      void made.propose();
      let stopped = false;
      const stopping = made.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(proposer).toHaveBeenCalledTimes(1);
      expect(stopped).toBe(false);
      finish();
      await first;
      await stopping;
      expect(stopped).toBe(true);
      await made.propose();
      expect(proposer).toHaveBeenCalledTimes(1);
    });

    it('cancels an action by its id and refuses a proposal', async () => {
      const id = await propose();
      const made = runner();
      expect(await made.cancelAction(id, ACTOR)).toEqual({ status: 'not_running' });
      expect(await made.cancelAction('missing', ACTOR)).toEqual({ status: 'not_found' });
      await made.approve(id, confirmed(), ACTOR, 'ui', POLICY);
      expect((await made.cancelAction(id, ACTOR)).status).toBe('cancelling');
    });

    it('ends an approved action that has not started when it is cancelled', async () => {
      const id = await propose();
      await store.transitionPlacementAction(id, ['proposed'], {
        state: 'approved',
        approvedAt: START,
        anomalyEventIds: ['event-1'],
      });
      const made = runner();

      const result = await made.cancelAction(id, ACTOR);

      expect(result.status).toBe('cancelling');
      const stored = await store.getPlacementAction(id);
      expect(stored?.action).toMatchObject({ state: 'aborted', message: 'Cancelled.' });
      expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
      expect(port.sends).toEqual([]);
      expect(port.cancels).toEqual([]);
      expect(port.resolved).toEqual([['event-1']]);
      expect(made.actionOpen('seed')).toBe(false);
      expect(audits.at(-1)).toMatchObject({
        action: 'placement.action.abort',
        statusCode: 200,
        targetId: id,
        details: expect.objectContaining({ step: null, outcome: 'cancelling' }),
      });
    });

    it('ends an approved action aborted when another monitor tries to start it during the cancel', async () => {
      const id = await propose();
      await store.transitionPlacementAction(id, ['proposed'], {
        state: 'approved',
        approvedAt: START,
        anomalyEventIds: ['event-1'],
      });
      const transition = store.transitionPlacementAction.bind(store);
      const update = store.updatePlacementStep.bind(store);
      let started: unknown = 'not tried';
      jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (...args) => {
        if (started === 'not tried' && args[3].state === 'cancelled') {
          started = await transition(id, ['approved'], { state: 'running', startedAt: now });
        }
        return update(...args);
      });
      const made = runner();

      const result = await made.cancelAction(id, ACTOR);

      expect(started).toBeNull();
      expect(result.status).toBe('cancelling');
      const stored = await store.getPlacementAction(id);
      expect(stored?.action).toMatchObject({ state: 'aborted', message: 'Cancelled.' });
      expect(stored?.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
      expect(await store.claimPlacementStep(id, 0, { jobsBefore: [], sendingAt: now })).toBeNull();
      expect(port.resolved).toEqual([['event-1']]);
      expect(audits.at(-1)).toMatchObject({ action: 'placement.action.abort', statusCode: 200 });
    });
  });
  describe('verifying a finished move on node CPU', () => {
    const OTHERS = { t3: 200_000, n4: 200_000, n5: 200_000 };
    const BEFORE = { src: 500_000, t1: 200_000, t2: 200_000, ...OTHERS };
    const PROJECTED = { src: 350_000, t1: 275_000, t2: 275_000, ...OTHERS };
    const READ_MS = 15_000;
    let one: PlacementRunner;
    let cpuSec: Record<string, number>;

    const read = () => {
      for (const [node, rate] of Object.entries(lastRates)) {
        cpuSec[node] = (cpuSec[node] ?? 0) + (rate * READ_MS) / 1_000_000_000;
      }
      one.observeNodeCpu('seed', now, { ...cpuSec });
      if (redirectRates) {
        for (const [node, rate] of Object.entries(redirectRates)) {
          movedCount[node] = (movedCount[node] ?? 0) + (rate(now) * READ_MS) / 1_000;
          commandCount[node] = (commandCount[node] ?? 0) + (20_000 * READ_MS) / 1_000;
        }
        const readable = (entry: [string, number]) => !unreadable(entry[0], now);
        one.observeNodeRedirects('seed', {
          at: now,
          movedByNode: Object.fromEntries(Object.entries(movedCount).filter(readable)),
          commandsByNode: Object.fromEntries(Object.entries(commandCount).filter(readable)),
          atByNode: {},
        });
      }
    };
    let lastRates: Record<string, number> = BEFORE;
    let redirectRates: Record<string, (at: number) => number> | null = null;
    let movedCount: Record<string, number> = {};
    let commandCount: Record<string, number> = {};
    /** A node whose INFO read failed at that time: its counters are not in the read. */
    let unreadable: (node: string, at: number) => boolean = () => false;
    beforeEach(() => {
      unreadable = () => false;
      redirectRates = null;
      movedCount = {};
      commandCount = {};
    });

    const runFor = async (ms: number, rates: Record<string, number> | null) => {
      for (let passed = 0; passed < ms; passed += READ_MS) {
        now += READ_MS;
        if (rates) {
          lastRates = rates;
          read();
        }
        await one.tick();
      }
    };

    const finishMove = async () => {
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed-a');
      port.report = empty();
      port.nodes = port.nodes.map((each) =>
        each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
      );
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      port.nodes = port.nodes.map((each) =>
        each.id === 't2' ? { ...each, slots: [...each.slots, [10, 19]] } : each,
      );
      now += 10_000;
      await one.followRuns('seed-a');
      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('verifying');
    };

    const start = async (
      settings: Partial<PlacementSettings> = {},
      before: Record<string, number> | null = BEFORE,
      mode: 'approve' | 'auto' = 'approve',
    ) => {
      port.plans.set('src', {
        ...plan('src'),
        moves: plan('src').moves.map((each) => ({ ...each, cpuUsecPerSecond: 75_000 })),
      });
      one = runner();
      cpuSec = {};
      lastRates = BEFORE;
      if (before) {
        now -= 10 * MINUTE + READ_MS;
        await runFor(10 * MINUTE + READ_MS, before);
      }
      if (mode === 'auto') {
        const autoPlan = port.plans.get('src') ?? plan('src');
        const steps = stepsOf('action-1', autoPlan, (each) => each.keyCount * 10);
        ids = 1;
        const settingsSnapshot = { ...defaultPlacementSettings(), ...settings };
        const action = await store.createPlacementAction(
          {
            ...autoActionOf('action-1', autoPlan, now),
            settingsSnapshot,
            loadBefore: one.autoLoadBefore('seed', settingsSnapshot, 0, []),
          },
          steps,
        );
        await one.launchApproved(action, steps);
        await one.tick();
      } else {
        await one.run('seed-a', 'src', confirmed(), ACTOR, {
          ...POLICY,
          settings: { ...defaultPlacementSettings(), ...settings },
        });
      }
      await finishMove();
    };

    const stored = async () => (await store.getPlacementAction('action-1'))!.action;

    it('stores the node CPU of every primary over verifyMinutes before the move', async () => {
      await start();

      const { nodeCpu } = (await stored()).loadBefore as { nodeCpu: Record<string, number> };
      expect(
        Object.fromEntries(Object.entries(nodeCpu).map(([node, cpu]) => [node, Math.round(cpu)])),
      ).toEqual(BEFORE);
    });

    it('builds the node CPU and PING baseline an Auto action is stored with, and keeps it at launch', async () => {
      port.plans.set('src', plan('src'));
      one = runner(port, 'monitor-1');
      cpuSec = {};
      lastRates = BEFORE;
      now -= 10 * MINUTE + READ_MS;
      await runFor(10 * MINUTE + READ_MS, BEFORE);
      const autoPlan = plan('src');
      const steps = stepsOf('action-1', autoPlan, (each) => each.keyCount * 10);
      ids = 1;
      const pings = [{ nodeId: 'src', shardId: 'src', p50Ms: 1.5 }];
      const loadBefore = one.autoLoadBefore('seed', defaultPlacementSettings(), 0, pings);
      const action = await store.createPlacementAction(
        { ...autoActionOf('action-1', autoPlan, now), loadBefore },
        steps,
      );

      await one.launchApproved(action, steps);
      await one.tick();

      expect((await stored()).loadBefore).toEqual(loadBefore);
      const { nodeCpu, ...rest } = (await stored()).loadBefore as {
        nodeCpu: Record<string, number>;
      };
      expect(
        Object.fromEntries(Object.entries(nodeCpu).map(([node, cpu]) => [node, Math.round(cpu)])),
      ).toEqual(BEFORE);
      expect(rest).toEqual({ pings, monitorId: 'monitor-1' });
    });

    it('counts a change of state another monitor wrote to an action it follows', async () => {
      await start();
      const seedId = (await stored()).connectionId;
      const before = one.revisionOf(seedId);
      await store.transitionPlacementAction('action-1', ['verifying'], {
        state: 'succeeded',
        verifiedAt: now,
      });

      now += READ_MS;
      await one.tick();

      expect(one.revisionOf(seedId)).toBeGreaterThan(before);
    });

    it('keeps verifying until the move settled and verifyMinutes of reads were taken', async () => {
      await start();

      await runFor(MINUTE + 9 * MINUTE, PROJECTED);

      expect((await stored()).state).toBe('verifying');
    });

    it('caps a verifyMinutes of 120 at the 59 minutes of node CPU it keeps, and records the window', async () => {
      await start({ verifyMinutes: 120 });

      await runFor(MINUTE + 59 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({ verdict: 'pass', windowMinutes: 59 });
    });

    it('records the verifyMinutes it used when under the cap', async () => {
      await start();

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).verdict).toMatchObject({ verdict: 'pass', windowMinutes: 10 });
    });

    it('ends a move judged more than an hour after it ended inconclusive with no reads, not as a pass', async () => {
      await start({ verifyMinutes: 120 });

      for (let passed = 0; passed < 2 * 60 * MINUTE + 2 * MINUTE; passed += READ_MS) {
        now += READ_MS;
        lastRates = PROJECTED;
        read();
      }
      await one.tick();

      const action = await stored();
      expect(action.state).toBe('inconclusive');
      expect(action.verdict).toMatchObject({
        verdict: 'inconclusive',
        reason: 'no_samples',
        windowMinutes: 0,
      });
    });

    it('passes a move whose node CPU dropped as projected, and closes its event', async () => {
      await start();

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verifiedAt).toBeGreaterThan(START);
      expect(action.verdict).toMatchObject({ verdict: 'pass', worse: [] });
      expect((action.verdict as { measuredNodeRatio: number }).measuredNodeRatio).toBeCloseTo(
        350 / 237.5,
      );
      expect(action.loadMeasured).toEqual({
        measuredNodeRatio: (action.verdict as { measuredNodeRatio: number }).measuredNodeRatio,
      });
      expect(port.resolved).toEqual([['event-1']]);
      expect(one.actionOpen('seed-a')).toBe(false);
    });

    it('stores no measured load for a move a target of which had no node CPU before it', async () => {
      const { t1: _t1, ...withoutT1 } = BEFORE;
      await start({}, withoutT1);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.verdict).toMatchObject({ verdict: 'inconclusive', reason: 'no_samples' });
      expect(action.loadMeasured).toBeNull();
    });

    it('stores no measured load for a move judged worse on PING without full node CPU', async () => {
      await start({ autoRollback: false }, null);
      port.pings.set('t1', 80);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.verdict).toMatchObject({
        verdict: 'worse',
        actualDrop: null,
        measuredNodeRatio: null,
      });
      expect(action.loadMeasured).toBeNull();
    });

    it('announces the outcome of a finished move once, from the runner whose write ended it', async () => {
      await start();

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
      now += 1_000;
      await one.followRuns('seed-a');
      await one.tick();

      expect(port.outcomes).toEqual([{ id: 'action-1', state: 'succeeded' }]);
    });

    it('announces the outcome and closes the event when keeping the PING clients fails', async () => {
      await start();
      port.keepPingClients = () => {
        throw new Error('discovery is gone');
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('succeeded');
      expect(port.outcomes).toEqual([{ id: 'action-1', state: 'succeeded' }]);
      expect(port.resolved).toEqual([['event-1']]);
    });

    it('announces no outcome from a runner that lost the write that ended the move', async () => {
      await start();
      const transition = store.transitionPlacementAction.bind(store);
      store.transitionPlacementAction = async (id, from, patch, guard) => {
        if (patch.state === 'succeeded') {
          await transition(id, from, { ...patch, state: 'inconclusive' }, guard);
        }
        return transition(id, from, patch, guard);
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('inconclusive');
      expect(port.outcomes).toEqual([]);
    });

    it('passes a move whose targets run over their projection and push the median up, as on a live cluster', async () => {
      const quiet = { src: 500_000, t1: 50_000, t2: 50_000, t3: 40_000, n4: 40_000, n5: 40_000 };
      await start({}, quiet);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, {
        ...quiet,
        src: 350_000,
        t1: 200_000,
        t2: 187_500,
      });

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({ verdict: 'pass', worse: [] });
      expect((action.verdict as { reason?: string }).reason).toBeUndefined();
    });

    it('ends a move ineffective when the node CPU stays on the source', async () => {
      await start();

      await runFor(MINUTE + 10 * MINUTE + READ_MS, { ...PROJECTED, src: 500_000 });

      const action = await stored();
      expect(action.state).toBe('ineffective');
      expect(action.verdict).toMatchObject({ verdict: 'ineffective' });
      expect(port.resolved).toEqual([['event-1']]);
      expect(await store.getPlacementAction('action-2')).toBeNull();
    });

    describe('MOVED replies', () => {
      let staleFrom = Infinity;
      const STALE = { src: (at: number) => (at >= staleFrom ? 500 : 0) };
      beforeEach(() => {
        staleFrom = Infinity;
      });

      it('stores the MOVED rate of every primary over verifyMinutes before the move', async () => {
        redirectRates = { src: () => 30, t1: () => 0 };

        await start();

        const { redirects } = (await stored()).loadBefore as { redirects: Record<string, number> };
        expect(redirects.src).toBeCloseTo(30);
        expect(redirects.t1).toBeCloseTo(0);
      });

      it('stores no redirects before the move when none were read', async () => {
        await start();

        expect((await stored()).loadBefore).not.toHaveProperty('redirects');
      });

      it('records a stale rate on the source of a pass without changing the verdict or the state', async () => {
        redirectRates = STALE;
        await start();
        staleFrom = now;

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        const stale = await stored();
        expect(stale.state).toBe('succeeded');
        expect(stale.verdict).toMatchObject({
          verdict: 'pass',
          worse: [],
          explanation: 'stale_slot_maps',
          redirects: [{ nodeId: 'src', sustained: true }],
        });
        const { redirects, explanation, ...rest } = stale.verdict as unknown as Record<
          string,
          unknown
        >;
        expect(redirects).toHaveLength(1);
        expect(explanation).toBe('stale_slot_maps');
        expect(rest.measuredNodeRatio).toBeCloseTo(350 / 237.5);
        expect(stale.loadMeasured).toEqual({ measuredNodeRatio: rest.measuredNodeRatio });
      });

      it('takes no rate from before the move from two early reads, and holds nothing', async () => {
        // The source already answered 500 MOVED/s before the move, but only its first two reads
        // of the 10 minutes before it succeeded.
        redirectRates = { src: () => 500 };
        const moveAt = now;
        unreadable = (node, at) =>
          node === 'src' && at > moveAt - 10 * MINUTE + 2 * READ_MS && at <= moveAt;
        await start();
        expect((await stored()).loadBefore).not.toHaveProperty('redirects.src');

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        const action = await stored();
        expect(action.state).toBe('succeeded');
        expect(action.verdict).toMatchObject({
          verdict: 'pass',
          redirects: [{ nodeId: 'src', beforePerSecond: null, sustained: false }],
        });
        expect(action.verdict).not.toHaveProperty('explanation');
      });

      it('keeps an ineffective move ineffective, and rolls nothing back', async () => {
        redirectRates = STALE;
        await start();
        staleFrom = now;

        await runFor(MINUTE + 10 * MINUTE + READ_MS, { ...PROJECTED, src: 500_000 });

        const action = await stored();
        expect(action.state).toBe('ineffective');
        expect(action.verdict).toMatchObject({
          verdict: 'ineffective',
          explanation: 'stale_slot_maps',
        });
        expect(await store.getPlacementAction('action-2')).toBeNull();
      });

      it('still rolls back a worse move, with the rows on its verdict', async () => {
        redirectRates = STALE;
        await start();
        staleFrom = now;
        port.pings.set('t1', 80);

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        const action = await stored();
        expect(['rolling_back', 'rolled_back']).toContain(action.state);
        expect(action.verdict).toMatchObject({
          verdict: 'worse',
          redirects: [{ nodeId: 'src', sustained: true }],
        });
      });

      it('marks a constant stale rate over the shortest window, read every 10 seconds', async () => {
        redirectRates = STALE;
        await start({ verifyMinutes: 1 });
        for (let passed = 0; passed <= 2 * MINUTE; passed += 10_000) {
          now += 10_000;
          movedCount.src += 5_000;
          commandCount.src += 200_000;
          one.observeNodeRedirects('seed', {
            at: now,
            movedByNode: { ...movedCount },
            commandsByNode: { ...commandCount },
            atByNode: {},
          });
          await one.tick();
        }

        expect((await stored()).verdict).toMatchObject({
          explanation: 'stale_slot_maps',
          redirects: [{ nodeId: 'src', sustained: true }],
        });
      });

      it('adds no key to the verdict when no redirects were read', async () => {
        await start();

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        const verdict = (await stored()).verdict as object;
        expect(verdict).not.toHaveProperty('redirects');
        expect(verdict).not.toHaveProperty('explanation');
      });
    });

    it('ends a move inconclusive when no node CPU was read', async () => {
      await start({}, null);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, null);

      const action = await stored();
      expect(action.state).toBe('inconclusive');
      expect(action.verdict).toMatchObject({ verdict: 'inconclusive', reason: 'no_samples' });
      expect(port.resolved).toEqual([['event-1']]);
    });

    it('PINGs the nodes of the move while verifying and flags a slow target without autoRollback', async () => {
      await start({ autoRollback: false });
      port.pings.set('t1', 80);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({
        verdict: 'worse',
        worse: [{ nodeId: 't1', rule: 'ping', value: 80, limit: 50 }],
      });
    });

    it('shows a rollback another monitor requested of a kept worse move it already followed', async () => {
      await start({ autoRollback: false });
      port.pings.set('t1', 80);
      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
      expect((await one.followRuns('seed-a'))[0]).not.toHaveProperty('rollbackRequested');
      await store.transitionPlacementAction('action-1', ['succeeded'], {
        state: 'succeeded',
        rolledBackBy: 'action-9',
      });

      const [run] = await one.followRuns('seed-a');

      expect(run).toMatchObject({ verdict: 'worse', rollbackRequested: true });
    });

    it('takes no PING sample while a full pool leaves no client, so the move is not judged worse', async () => {
      await start();
      port.pings.set('t1', 'no_slot');

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({ verdict: 'pass', worse: [] });
    });

    it('passes a healthy move when the guard ran its last round as the move ended', async () => {
      const rounds: Promise<void>[] = [];
      onGuarded = (each) => {
        if (!each) rounds.push(one.guard());
      };
      await start();
      await Promise.all(rounds);
      expect(rounds).toHaveLength(2);
      const pingedBefore = port.pinged.length;

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({ verdict: 'pass', worse: [] });
      expect(new Set(port.pinged.slice(pingedBefore))).toEqual(new Set(['src', 't1', 't2']));
      expect(port.kept.at(-1)).toEqual([]);
    });

    it('takes no PING sample while the last PING to the node is still out, so the move is not judged worse', async () => {
      await start();
      port.pings.set('t1', 'in_flight');

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({ verdict: 'pass', worse: [] });
    });

    it('takes verify PING samples only on its own tick, not when the runs are read', async () => {
      await start();
      now += MINUTE + READ_MS;
      await one.tick();
      const pingedBefore = port.pinged.length;

      for (let read = 0; read < 5; read += 1) await one.followRuns('seed-a');

      expect(port.pinged).toHaveLength(pingedBefore);
      expect((await stored()).state).toBe('verifying');
    });

    it('takes no PING sample for a node whose client was released, so the move is not judged worse', async () => {
      await start();
      port.pings.set('t1', 'not_kept');

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('succeeded');
      expect(action.verdict).toMatchObject({ verdict: 'pass', worse: [] });
    });

    it('cannot judge a move whose target is no longer listed, and does not roll it back', async () => {
      await start();
      port.pings.set('t1', 'unlisted');

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      const action = await stored();
      expect(action.state).toBe('inconclusive');
      expect(action.verdict).toMatchObject({
        verdict: 'inconclusive',
        reason: 'node_unlisted',
        worse: [],
      });
      expect(await store.getPlacementAction('action-2')).toBeNull();
    });

    it('counts a verify PING that timed out as failed', async () => {
      await start({ autoRollback: false });
      port.pings.set('t1', null);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).verdict).toMatchObject({
        verdict: 'worse',
        worse: [{ nodeId: 't1', rule: 'ping', failed: true }],
      });
    });

    it('releases the verify PING clients once another monitor judged the move', async () => {
      await start();
      await runFor(MINUTE + 2 * MINUTE, PROJECTED);
      expect(new Set(port.kept.at(-1)?.map((each) => each.nodeId))).toEqual(
        new Set(['src', 't1', 't2']),
      );

      await store.transitionPlacementAction('action-1', ['verifying'], {
        state: 'succeeded',
        verifiedAt: now,
      });
      await runFor(READ_MS, PROJECTED);

      expect((await stored()).state).toBe('succeeded');
      expect(port.kept.at(-1)).toEqual([]);
    });

    it('keeps the PING clients of a move still verifying when another move is judged', async () => {
      await start();
      const first = (await store.getPlacementAction('action-1'))!;
      await store.createPlacementAction(
        {
          ...first.action,
          id: 'action-9',
          connectionId: 'other',
          clusterNodes: first.action.clusterNodes.map((nodeId) => `o-${nodeId}`),
          state: 'proposed',
        },
        first.steps.map((step) => ({
          ...step,
          actionId: 'action-9',
          sourceNodeId: `o-${step.sourceNodeId}`,
          targetNodeId: `o-${step.targetNodeId}`,
          endedAt: step.endedAt === null ? null : step.endedAt + 5 * MINUTE,
        })),
      );
      for (const [from, to] of [
        ['proposed', 'approved'],
        ['approved', 'running'],
        ['running', 'verifying'],
      ] as const) {
        expect(
          await store.transitionPlacementAction('action-9', [from], { state: to }),
        ).not.toBeNull();
      }

      await runFor(MINUTE + 6 * MINUTE, PROJECTED);
      expect(
        new Set(port.kept.at(-1)?.map((each) => `${each.connectionId} ${each.nodeId}`)),
      ).toEqual(
        new Set(['seed src', 'seed t1', 'seed t2', 'other o-src', 'other o-t1', 'other o-t2']),
      );
      port.pinged = [];
      await runFor(READ_MS, PROJECTED);
      expect(new Set(port.pinged)).toEqual(new Set(['src', 't1', 't2', 'o-src', 'o-t1', 'o-t2']));

      await runFor(4 * MINUTE, PROJECTED);

      expect((await stored()).state).toBe('succeeded');
      expect((await store.getPlacementAction('action-9'))?.action.state).toBe('verifying');
      expect(port.kept.at(-1)).toEqual(
        expect.arrayContaining([
          { connectionId: 'other', nodeId: 'o-src' },
          { connectionId: 'other', nodeId: 'o-t1' },
          { connectionId: 'other', nodeId: 'o-t2' },
        ]),
      );
      expect(port.kept.at(-1)?.every((each) => each.connectionId === 'other')).toBe(true);
      port.pinged = [];
      await runFor(READ_MS, PROJECTED);
      expect(new Set(port.pinged)).toEqual(new Set(['o-src', 'o-t1', 'o-t2']));
    });

    it('keeps the PING clients of a step it guards when a move it verified is judged', async () => {
      await start();
      await runFor(MINUTE + 9 * MINUTE, PROJECTED);
      expect((await stored()).state).toBe('verifying');
      const first = (await store.getPlacementAction('action-1'))!;
      await store.createPlacementAction(
        {
          ...first.action,
          id: 'action-9',
          connectionId: 'other',
          clusterNodes: first.action.clusterNodes.map((nodeId) => `o-${nodeId}`),
          state: 'proposed',
        },
        first.steps.map((step) => ({
          ...step,
          actionId: 'action-9',
          sourceNodeId: `o-${step.sourceNodeId}`,
          targetNodeId: `o-${step.targetNodeId}`,
          ...(step.index === 0
            ? {
                state: 'running' as const,
                endedAt: null,
                job: { jobName: 'o-job', state: 'running' },
              }
            : { state: 'planned' as const, endedAt: null, job: null }),
        })),
      );
      for (const [from, to] of [
        ['proposed', 'approved'],
        ['approved', 'running'],
      ] as const) {
        expect(
          await store.transitionPlacementAction('action-9', [from], { state: to }),
        ).not.toBeNull();
      }
      port.report = {
        jobViews: [
          { jobName: 'o-job', sourceNodeId: 'o-src', targetNodeId: 'o-t1', slotRange: '0-9' },
        ],
        finishedJobs: [],
        failed: [],
      };

      await runFor(MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('succeeded');
      const moving = (await store.getPlacementAction('action-9'))!;
      expect([moving.action.state, moving.steps[0].state]).toEqual(['running', 'running']);
      expect(port.kept.at(-1)).toEqual(
        expect.arrayContaining([
          { connectionId: 'other', nodeId: 'o-src' },
          { connectionId: 'other', nodeId: 'o-t1' },
        ]),
      );
      expect(port.kept.at(-1)?.every((each) => each.connectionId === 'other')).toBe(true);
    });

    it('keeps the PING clients of the nodes it verifies', async () => {
      await start();
      await one.guard();

      expect(new Set(port.kept.at(-1)?.map((each) => each.nodeId))).toEqual(
        new Set(['src', 't1', 't2']),
      );
    });

    const SLOW_GATE: PlacementGateResult = {
      allowed: false,
      blockers: [{ kind: 'failover', scope: 'cluster', detail: 'A failover is running.' }],
      warnings: [],
    };

    const ownedBySrc = (slots: number[][]) => {
      port.nodes = port.nodes.map((each) => (each.id === 'src' ? { ...each, slots } : each));
    };

    const rollback = async () => (await store.getPlacementAction('action-2'))!;

    const finishRollback = async () => {
      port.report = {
        jobViews: [
          { jobName: 'job-r1', sourceNodeId: 't1', targetNodeId: 'src', slotRange: '0-9' },
        ],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await one.followRuns('seed-a');
      port.report = empty();
      ownedBySrc([[0, 100]]);
      now += 10_000;
      await one.followRuns('seed-a');
      now += PLACEMENT_STEP_PAUSE_MS;
      await one.tick();
      now += 10_000;
      await one.followRuns('seed-a');
    };

    it('leaves out a verify reply that the event-loop lag could explain', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 80);
      let seen = port.pinged.length;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        const lag = port.pinged.length > seen ? 150 : 0;
        seen = port.pinged.length;
        return lag;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect(port.pinged).toContain('t1');
      expect((await stored()).state).toBe('succeeded');
    });

    it('leaves out a verify reply that the lag could bring under the PING limit', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 80);
      let seen = port.pinged.length;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        const lag = port.pinged.length > seen ? 30 : 0;
        seen = port.pinged.length;
        return lag;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect(port.pinged).toContain('t1');
      expect((await stored()).state).toBe('succeeded');
    });

    it('counts a verify reply that stays over the PING limit after the lag', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 80);
      let seen = port.pinged.length;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        const lag = port.pinged.length > seen ? 20 : 0;
        seen = port.pinged.length;
        return lag;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('rolling_back');
    });

    it('never lowers the verify PING median by taking the lag off a reply', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 70);
      let seen = port.pinged.length;
      let rounds = 0;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        if (port.pinged.length === seen) return 0;
        seen = port.pinged.length;
        rounds += 1;
        return rounds % 3 === 0 ? 0 : 24;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('rolling_back');
    });
    it('does not take a stall that begins after the verify PING replies off their times', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 60);
      let seen = port.pinged.length;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        const lag = port.pinged.length > seen ? 20 : 0;
        seen = port.pinged.length;
        now += lag;
        return lag;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('rolling_back');
    });

    it('takes off a verify reply only the lag that came before it', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 60);
      const ping = port.pingNode.bind(port);
      port.pingNode = async (connectionId: string, nodeId: string) => {
        if (nodeId === 'src') {
          await new Promise((resolve) => setImmediate(resolve));
          now += 20;
        }
        return ping(connectionId, nodeId);
      };
      let seen = port.pinged.length;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        const lag = port.pinged.length > seen ? 20 : 0;
        seen = port.pinged.length;
        return lag;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('rolling_back');
    });

    it('counts a verify PING round when the event loop lagged only before the PINGs', async () => {
      await start();
      ownedBySrc([[20, 100]]);
      port.pings.set('t1', 80);
      let seen = port.pinged.length;
      loopDelay = (reader) => {
        if (reader !== 'verify') return undefined;
        const lag = port.pinged.length > seen ? 0 : 150;
        seen = port.pinged.length;
        return lag;
      };

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('rolling_back');
    });

    it('says when it starts and stops verifying a move', async () => {
      await start();
      expect(verifying).toEqual([true]);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).state).toBe('succeeded');
      expect(verifying).toEqual([true, false]);
    });

    it('reads the event-loop lag of the guard apart from that of verify', async () => {
      await start();
      const readers = new Set<string | undefined>();
      loopDelay = (reader) => {
        readers.add(reader);
        return undefined;
      };

      await runFor(2 * MINUTE, PROJECTED);
      await one.guard();

      expect(readers).toEqual(new Set(['verify', 'guard']));
    });

    describe('rolling back a worse move', () => {
      const verifyWorse = async (settings: Partial<PlacementSettings> = {}) => {
        await start(settings);
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
      };

      it('rolls back an Auto action that ends worse with the trigger verdict and counts toward the breaker', async () => {
        await start({}, BEFORE, 'auto');
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        const original = await stored();
        expect(original).toMatchObject({
          state: 'rolling_back',
          modeAtCreation: 'auto',
          rolledBackBy: 'action-2',
        });
        expect(original.verdict).toMatchObject({ verdict: 'worse' });
        expect((await rollback()).action).toMatchObject({
          kind: 'rollback',
          rollbackOf: 'action-1',
          approvedBy: { source: 'system' },
        });
        const drop = (recent: PlacementAction[]) =>
          autoDropReason({
            optIn: {
              userId: 'u1',
              email: 'ops@example.com',
              at: original.createdAt,
              policyVersion: 1,
              host: 'h',
              port: 1,
            },
            issues: [],
            recent,
            now,
          });
        expect(drop([original, (await rollback()).action])).toBeNull();
        expect(drop([original, { ...original, id: 'action-9' }])).toMatchObject({
          reason: 'circuit_breaker',
        });
      });

      it('stops keeping the PING clients it verified once the move rolls back', async () => {
        await verifyWorse();

        expect((await stored()).state).toBe('rolling_back');
        expect(port.kept.at(-1)?.map((each) => each.nodeId)).not.toContain('t2');
      });

      it('moves the original to rolling_back and sends a system rollback of its ranges', async () => {
        await verifyWorse();

        const original = await stored();
        expect(original).toMatchObject({ state: 'rolling_back', rolledBackBy: 'action-2' });
        expect(original.verdict).toMatchObject({ verdict: 'worse' });
        expect(original.verifiedAt).toBeGreaterThan(START);
        const { action, steps } = await rollback();
        expect(action).toMatchObject({
          kind: 'rollback',
          rollbackOf: 'action-1',
          sourceShardId: 'src',
          state: 'running',
          approvedBy: { source: 'system' },
        });
        expect(
          steps.map(({ sourceNodeId, targetNodeId, ranges }) => ({
            sourceNodeId,
            targetNodeId,
            ranges,
          })),
        ).toEqual([
          { sourceNodeId: 't1', targetNodeId: 'src', ranges: [[0, 9]] },
          { sourceNodeId: 't2', targetNodeId: 'src', ranges: [[10, 19]] },
        ]);
        expect(port.sends.at(-1)).toEqual({ source: 't1', targetNodeId: 'src', ranges: [[0, 9]] });
      });

      it('sends the rollback even when the hourly budget is spent', async () => {
        await verifyWorse({ maxMigrationsPerHour: 2 });

        expect((await rollback()).action.state).toBe('running');
        expect(port.sends.at(-1)).toEqual({ source: 't1', targetNodeId: 'src', ranges: [[0, 9]] });
      });

      it('ends the rollback and the original rolled_back once every range is back', async () => {
        await verifyWorse();

        await finishRollback();

        expect((await rollback()).action.state).toBe('rolled_back');
        expect((await stored()).state).toBe('rolled_back');
        expect(one.actionOpen('seed-a')).toBe(false);
        expect(port.endedActions).toEqual(expect.arrayContaining(['action-1', 'action-2']));
      });

      it('ends rollback_blocked when the gate keeps the rollback from starting for 30 minutes', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        one.setGate(async () => SLOW_GATE);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        expect((await rollback()).action.state).toBe('approved');

        await runFor(PLACEMENT_STEP_BLOCKED_MS - MINUTE, null);
        expect((await rollback()).action.state).toBe('approved');
        await runFor(2 * MINUTE, null);

        expect((await rollback()).action.state).toBe('rollback_blocked');
        expect((await stored()).state).toBe('rollback_blocked');
        expect(port.sends.filter((each) => each.targetNodeId === 'src')).toEqual([]);
      });

      it('ends a cancelled rollback that waits at the gate rollback_failed, and its original with it', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        one.setGate(async () => SLOW_GATE);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        expect((await rollback()).action.state).toBe('approved');

        await expect(one.cancelAction('action-2', ACTOR)).resolves.toMatchObject({
          status: 'cancelling',
        });

        expect((await rollback()).action.state).toBe('rollback_failed');
        expect((await stored()).state).toBe('rollback_failed');
        expect(port.outcomes).toEqual([
          { id: 'action-2', state: 'rollback_failed' },
          { id: 'action-1', state: 'rollback_failed', rollback: 'action-2' },
        ]);
        expect(port.endedActions).toEqual(expect.arrayContaining(['action-1', 'action-2']));
        expect(one.actionOpen('seed-a')).toBe(false);
      });

      it('rolls back a worse move in the round that judged it when keeping the PING clients fails', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.keepPingClients = () => {
          throw new Error('discovery is gone');
        };
        port.pings.set('t1', 80);

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        expect((await stored()).state).toBe('rolling_back');
        expect((await rollback()).action.kind).toBe('rollback');
        expect(warnings).toContain('Keeping the PING clients failed: discovery is gone');
        expect(warnings.filter((each) => each.includes('tick failed'))).toEqual([]);
      });

      it('announces nothing from a gate cancel that lost its write to another runner', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        one.setGate(async () => SLOW_GATE);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        port.outcomes = [];
        const transition = store.transitionPlacementAction.bind(store);
        store.transitionPlacementAction = async (id, from, patch, guard) => {
          if (id === 'action-2' && patch.state === 'rollback_failed') {
            await transition(id, from, { ...patch, state: 'rollback_blocked' }, guard);
          }
          return transition(id, from, patch, guard);
        };

        await one.cancelAction('action-2', ACTOR);

        expect((await rollback()).action.state).toBe('rollback_blocked');
        expect(port.outcomes).toEqual([]);
      });

      it('does not hold the rollback on the slow node it moves slots off', async () => {
        await verifyWorse();
        port.report = {
          jobViews: [
            { jobName: 'job-r1', sourceNodeId: 't1', targetNodeId: 'src', slotRange: '0-9' },
          ],
          finishedJobs: [],
          failed: [],
        };
        now += 1_000;
        await one.followRuns('seed-a');

        for (let second = 0; second < 10; second += 1) {
          await one.guard();
          now += 1_000;
        }

        expect(port.cancels).toEqual([]);
        expect((await rollback()).action.state).toBe('running');
      });

      it('ends rollback_failed when the guard trips on the source it moves slots back to', async () => {
        await verifyWorse();
        port.report = {
          jobViews: [
            { jobName: 'job-r1', sourceNodeId: 't1', targetNodeId: 'src', slotRange: '0-9' },
          ],
          finishedJobs: [],
          failed: [],
        };
        now += 1_000;
        await one.followRuns('seed-a');
        port.pings.set('src', 200);

        for (let second = 0; second < 10; second += 1) {
          await one.guard();
          now += 1_000;
        }
        expect(port.cancels).toEqual(['t1']);
        port.report = empty();
        now += 1_000;
        await one.followRuns('seed-a');

        expect((await rollback()).action.state).toBe('rollback_failed');
        expect((await stored()).state).toBe('rollback_failed');
      });

      it('ends rollback_failed when a range it moves back left its node since', async () => {
        await verifyWorse();
        port.report = {
          jobViews: [
            { jobName: 'job-r1', sourceNodeId: 't1', targetNodeId: 'src', slotRange: '0-9' },
          ],
          finishedJobs: [],
          failed: [],
        };
        now += 1_000;
        await one.followRuns('seed-a');
        port.report = empty();
        ownedBySrc([[0, 100]]);
        port.nodes = port.nodes.map((each) =>
          each.id === 't2' ? { ...each, slots: [[400, 500]] } : each,
        );
        now += 10_000;
        await one.followRuns('seed-a');
        now += PLACEMENT_STEP_PAUSE_MS;
        await one.tick();
        now += READ_MS;
        await one.tick();

        const { action, steps } = await rollback();
        expect(steps.map((step) => step.state)).toEqual(['done', 'cancelled']);
        expect(action.state).toBe('rollback_failed');
        expect(action.message).toBe(steps[1].job?.message);
        expect((await stored()).state).toBe('rollback_failed');
      });

      const whileRollingBack = (change: () => void) => {
        const read = port.readSlotMoves.bind(port);
        port.readSlotMoves = async (connectionId?: string) => {
          if ((await store.getPlacementAction('action-1'))?.action.state === 'rolling_back') {
            change();
          }
          return read(connectionId);
        };
      };

      const t2Keeps = (slots: number[]) =>
        port.nodes.map((each) => (each.id === 't2' ? { ...each, slots: [slots] } : each));

      it('moves back only the slots still on their targets', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        whileRollingBack(() => {
          ownedBySrc([[15, 100]]);
          port.nodes = t2Keeps([10, 14]);
        });
        port.pings.set('t1', 80);

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        expect(
          (await rollback()).steps.map(({ sourceNodeId, ranges }) => ({ sourceNodeId, ranges })),
        ).toEqual([
          { sourceNodeId: 't1', ranges: [[0, 9]] },
          { sourceNodeId: 't2', ranges: [[10, 14]] },
        ]);
      });

      it('stores a rollback that moved nothing and ends rollback_failed when another node owns a slot of the move now', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        whileRollingBack(() => {
          port.nodes = t2Keeps([10, 14]).map((each) =>
            each.id === 't3' ? { ...each, slots: [...each.slots, [15, 19]] } : each,
          );
        });
        port.pings.set('t1', 80);

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        expect(await rollback()).toMatchObject({
          action: {
            kind: 'rollback',
            rollbackOf: 'action-1',
            state: 'rollback_failed',
            message: 'Some slots moved to another node since, so none were moved back.',
          },
          steps: [],
        });
        expect(await stored()).toMatchObject({
          state: 'rollback_failed',
          rolledBackBy: 'action-2',
          message: 'Some slots moved to another node since, so none were moved back.',
        });
      });

      it('stores a rollback that moved nothing and ends rolled_back when every slot is back on the source', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        whileRollingBack(() => {
          ownedBySrc([[0, 100]]);
          port.nodes = port.nodes.map((each) =>
            each.id === 't1' || each.id === 't2' ? { ...each, slots: [] } : each,
          );
        });
        port.pings.set('t1', 80);

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        expect(await rollback()).toMatchObject({
          action: {
            kind: 'rollback',
            state: 'rolled_back',
            message: 'Every slot was back on its source already.',
          },
          steps: [],
        });
        expect(await stored()).toMatchObject({
          state: 'rolled_back',
          rolledBackBy: 'action-2',
          message: 'Every slot was back on its source already.',
        });
      });

      it('keeps the original linked to the rollback another monitor created before this one found every slot back', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        const other = runner(port, 'monitor-2');
        const read = port.readSlotMoves.bind(port);
        let racing = true;
        port.readSlotMoves = async (connectionId?: string) => {
          if (
            racing &&
            (await store.getPlacementAction('action-1'))?.action.state === 'rolling_back'
          ) {
            racing = false;
            await other.tick();
            ownedBySrc([[0, 100]]);
            port.nodes = port.nodes.map((each) =>
              each.id === 't1' || each.id === 't2' ? { ...each, slots: [] } : each,
            );
          }
          return read(connectionId);
        };

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        expect(await stored()).toMatchObject({ state: 'rolling_back', rolledBackBy: 'action-2' });
        expect((await rollback()).action.state).not.toBe('rolled_back');
        expect((await rollback()).steps.length).toBeGreaterThan(0);
      });

      it('creates no rollback while the cluster cannot be read, and creates it once it can', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        const read = port.readSlotMoves.bind(port);
        let unreadable = true;
        port.readSlotMoves = async (connectionId?: string) => {
          if (
            unreadable &&
            (await store.getPlacementAction('action-1'))?.action.state === 'rolling_back'
          ) {
            throw new Error('The cluster is down.');
          }
          return read(connectionId);
        };

        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

        expect((await stored()).state).toBe('rolling_back');
        expect(await store.getPlacementAction('action-2')).toBeNull();

        unreadable = false;
        now += READ_MS;
        await one.tick();

        expect((await rollback()).action).toMatchObject({
          rollbackOf: 'action-1',
          state: 'running',
        });
      });

      it('ends rollback_failed once no rollback could be created for 30 minutes', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        const read = port.readSlotMoves.bind(port);
        port.readSlotMoves = async (connectionId?: string) => {
          if ((await store.getPlacementAction('action-1'))?.action.state === 'rolling_back') {
            throw new Error('The cluster is down.');
          }
          return read(connectionId);
        };
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        expect((await stored()).state).toBe('rolling_back');

        await runFor(PLACEMENT_ROLLBACK_BLOCKED_MS - MINUTE, null);
        expect((await stored()).state).toBe('rolling_back');
        await runFor(2 * MINUTE, null);

        expect(await stored()).toMatchObject({
          state: 'rollback_failed',
          rolledBackBy: 'action-2',
          message: 'The rollback could not be started within 30 minutes.',
        });
        expect((await rollback()).action).toMatchObject({
          kind: 'rollback',
          rollbackOf: 'action-1',
          state: 'rollback_failed',
          message: 'The rollback could not be started within 30 minutes.',
        });
        expect((await rollback()).steps).toEqual([]);
        expect(one.actionOpen('seed-a')).toBe(false);
      });

      it('keeps the original linked to the rollback another monitor created while this one ran out of time', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        const other = runner(port, 'monitor-2');
        const read = port.readSlotMoves.bind(port);
        let down = true;
        let racing = false;
        port.readSlotMoves = async (connectionId?: string) => {
          if ((await store.getPlacementAction('action-1'))?.action.state === 'rolling_back') {
            if (down) throw new Error('The cluster is down.');
            if (racing) {
              racing = false;
              await other.tick();
              now += 2 * MINUTE;
            }
          }
          return read(connectionId);
        };
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        await runFor(PLACEMENT_ROLLBACK_BLOCKED_MS - MINUTE, null);
        expect((await stored()).state).toBe('rolling_back');

        down = false;
        racing = true;
        now += READ_MS;
        await one.tick();

        expect(await stored()).toMatchObject({ state: 'rolling_back', rolledBackBy: 'action-2' });
        expect((await rollback()).action).toMatchObject({ kind: 'rollback' });
        expect((await rollback()).action.state).not.toBe('rollback_failed');
      });

      it('announces a failed automatic rollback once when another monitor still saw it rolling back', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        one.setGate(async () => SLOW_GATE);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        expect((await stored()).state).toBe('rolling_back');
        const seen = (await store.listOpenPlacementActions()).filter(
          (action) => action.kind !== 'rollback',
        );
        const before = (await store.getPlacementAction('action-1'))!;
        await one.cancelAction('action-2', ACTOR);
        expect((await stored()).state).toBe('rollback_failed');
        const announced = port.outcomes.length;
        const message = (await stored()).message;
        jest.spyOn(store, 'listOpenPlacementActions').mockResolvedValueOnce(seen);
        const get = store.getPlacementAction.bind(store);
        jest
          .spyOn(store, 'getPlacementAction')
          .mockImplementation(async (id) => (id === 'action-1' ? before : get(id)));

        await runner(port, 'monitor-2').tick();

        expect(port.outcomes.length).toBe(announced);
        expect((await get('action-1'))?.action).toMatchObject({
          state: 'rollback_failed',
          message,
        });
      });

      it.each(['rollback_blocked', 'rollback_failed'] as const)(
        'rolls back by hand a move whose automatic rollback ended %s, and announces it once',
        async (state) => {
          await start();
          ownedBySrc([[20, 100]]);
          port.pings.set('t1', 80);
          one.setGate(async () => SLOW_GATE);
          await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
          if (state === 'rollback_blocked') {
            await runFor(PLACEMENT_STEP_BLOCKED_MS + MINUTE, null);
          } else {
            await one.cancelAction('action-2', ACTOR);
          }
          expect((await stored()).state).toBe(state);
          one.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
          const sent = port.sends.length;
          const announced = port.outcomes.length;

          await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
            status: 'started',
          });

          expect(await stored()).toMatchObject({ state, rolledBackBy: 'action-3' });
          expect(port.sends.slice(sent)).toEqual([
            { source: 't1', targetNodeId: 'src', ranges: [[0, 9]] },
          ]);
          await finishRollback();

          expect((await store.getPlacementAction('action-3'))?.action.state).toBe('rolled_back');
          expect((await stored()).state).toBe('rolled_back');
          expect(port.outcomes.slice(announced)).toEqual([
            { id: 'action-3', state: 'rolled_back' },
          ]);
        },
      );

      it('ends rollback_failed when the cluster read that would create the rollback ends after 30 minutes', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        const read = port.readSlotMoves.bind(port);
        let slow = false;
        port.readSlotMoves = async (connectionId?: string) => {
          if ((await store.getPlacementAction('action-1'))?.action.state === 'rolling_back') {
            if (!slow) throw new Error('The cluster is down.');
            slow = false;
            now += 2 * MINUTE;
          }
          return read(connectionId);
        };
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        await runFor(PLACEMENT_ROLLBACK_BLOCKED_MS - MINUTE, null);
        expect((await stored()).state).toBe('rolling_back');

        slow = true;
        now += READ_MS;
        await one.tick();

        expect(await stored()).toMatchObject({
          state: 'rollback_failed',
          rolledBackBy: 'action-2',
          message: 'The rollback could not be started within 30 minutes.',
        });
        expect((await rollback()).action.state).toBe('rollback_failed');
      });

      it('announces only the ranges a cancelled rollback moved back', async () => {
        await verifyWorse();
        port.report = {
          jobViews: [
            { jobName: 'job-r1', sourceNodeId: 't1', targetNodeId: 'src', slotRange: '0-9' },
          ],
          finishedJobs: [],
          failed: [],
        };
        now += 1_000;
        await one.followRuns('seed-a');
        port.report = empty();
        ownedBySrc([
          [0, 9],
          [20, 100],
        ]);
        now += 10_000;
        await one.followRuns('seed-a');
        expect((await rollback()).steps.map((step) => step.state)).toEqual(['done', 'planned']);

        await one.cancelAction('action-2', ACTOR);

        expect((await rollback()).action.state).toBe('rollback_failed');
        const announced = port.movedBack.at(-1)?.plan as RebalancePlan;
        expect(announced.moves.map((move) => move.ranges)).toEqual([[[0, 9]]]);
      });

      it('refuses to cancel the source of a move that is rolling back and leaves its rollback running', async () => {
        await verifyWorse();
        const cancels = port.cancels.length;

        await expect(one.cancelSource('seed-a', 'src', ACTOR)).resolves.toEqual({
          status: 'rolling_back',
          rollbackActionId: 'action-2',
        });

        expect((await rollback()).action.state).toBe('running');
        expect((await stored()).state).toBe('rolling_back');
        expect(port.cancels.length).toBe(cancels);
      });

      it('refuses to cancel a move that is rolling back by its id', async () => {
        await verifyWorse();

        await expect(one.cancelAction('action-1', ACTOR)).resolves.toEqual({
          status: 'rolling_back',
          rollbackActionId: 'action-2',
        });

        expect((await rollback()).action.state).toBe('running');
      });

      it('names no finished rollback when its move has not caught up with its end', async () => {
        await verifyWorse();
        await store.transitionPlacementAction('action-2', ['running'], { state: 'rolled_back' });
        const transition = store.transitionPlacementAction.bind(store);
        jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
          if (args[0] === 'action-1' && args[1].includes('rolling_back')) return null;
          return transition(...args);
        });

        const answer = await one.cancelAction('action-1', ACTOR);

        expect(answer).not.toMatchObject({ rollbackActionId: 'action-2' });
        expect(answer).toEqual({ status: 'not_running' });
        expect((await stored()).state).toBe('rolling_back');
      });

      it('names no rollback in the refusal while the rollback is not stored yet', async () => {
        const read = port.readSlotMoves.bind(port);
        port.readSlotMoves = async (connectionId?: string) => {
          if ((await store.getPlacementAction('action-1'))?.action.state === 'rolling_back') {
            throw new Error('cluster unreachable');
          }
          return read(connectionId);
        };
        await verifyWorse();
        expect(await store.getPlacementAction('action-2')).toBeNull();

        await expect(one.cancelAction('action-1', ACTOR)).resolves.toEqual({
          status: 'rolling_back',
          rollbackActionId: null,
        });
      });

      it('shows a move that is rolling back as rolling_back on the runs card', async () => {
        await verifyWorse();

        const [run] = await one.followRuns('seed-a');

        expect(run).toMatchObject({ state: 'rolling_back', rollback: 'running' });
      });

      it('ends a running rollback before its move when the connection is removed', async () => {
        await verifyWorse();
        port.outcomes = [];
        port.movedBack = [];

        await one.connectionRemoved('seed');

        expect((await rollback()).action.state).toBe('rollback_failed');
        expect((await stored()).state).toBe('rollback_failed');
        expect(port.outcomes).toEqual([
          { id: 'action-2', state: 'rollback_failed' },
          { id: 'action-1', state: 'rollback_failed', rollback: 'action-2' },
        ]);
        expect((port.movedBack.at(-1)?.plan as RebalancePlan).moves).toEqual([]);
        expect(one.actionOpen('seed-a')).toBe(false);
      });

      it('logs at debug, not as a warning, a rollback another monitor stored first', async () => {
        const create = store.createPlacementAction.bind(store);
        jest.spyOn(store, 'createPlacementAction').mockImplementation(async (action, steps) => {
          if (action.kind === 'rollback') {
            await create({ ...action, approvedBy: { ...action.approvedBy! } }, steps);
            throw new Error('duplicate key value violates unique constraint');
          }
          return create(action, steps);
        });

        await verifyWorse();

        expect(warnings.filter((each) => each.includes('Could not store the rollback'))).toEqual([]);
        expect(debugs).toEqual([
          'Rollback action-2 of placement action action-1 was stored by another monitor first.',
        ]);
      });

      it('warns when a rollback could not be stored and no other monitor stored it', async () => {
        const create = store.createPlacementAction.bind(store);
        jest.spyOn(store, 'createPlacementAction').mockImplementation(async (action, steps) => {
          if (action.kind === 'rollback') throw new Error('storage is gone');
          return create(action, steps);
        });

        await verifyWorse();

        expect(warnings).toContain(
          'Could not store the rollback of placement action action-1: storage is gone',
        );
        expect(debugs).toEqual([]);
      });

      it('ends a rollback still waiting on the safety checks as failed when the connection is removed', async () => {
        await start();
        ownedBySrc([[20, 100]]);
        port.pings.set('t1', 80);
        one.setGate(async () => SLOW_GATE);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        expect((await rollback()).action.state).toBe('approved');
        port.outcomes = [];

        await one.connectionRemoved('seed');

        expect((await rollback()).action).toMatchObject({
          state: 'rollback_failed',
          message: 'The connection was removed while this action was open.',
        });
        expect((await stored()).state).toBe('rollback_failed');
        expect(port.outcomes).toEqual([
          { id: 'action-2', state: 'rollback_failed' },
          { id: 'action-1', state: 'rollback_failed', rollback: 'action-2' },
        ]);
      });

      it('stores a rollback that moved nothing when the connection is removed before it was stored', async () => {
        const create = store.createPlacementAction.bind(store);
        jest.spyOn(store, 'createPlacementAction').mockImplementation(async (action, steps) => {
          if (action.kind === 'rollback' && action.state !== 'rollback_failed') {
            throw new Error('storage is gone');
          }
          return create(action, steps);
        });
        await verifyWorse();
        expect(await store.getPlacementAction('action-2')).toBeNull();
        port.outcomes = [];
        port.movedBack = [];

        await one.connectionRemoved('seed');

        expect((await rollback()).action).toMatchObject({
          kind: 'rollback',
          state: 'rollback_failed',
          message: 'The connection was removed while this action was open.',
        });
        expect((await rollback()).steps).toEqual([]);
        expect((await stored())).toMatchObject({
          state: 'rollback_failed',
          rolledBackBy: 'action-2',
        });
        expect(port.outcomes).toEqual([
          { id: 'action-1', state: 'rollback_failed', rollback: 'action-2' },
        ]);
        expect((port.movedBack.at(-1)?.plan as RebalancePlan).moves).toEqual([]);
        expect(one.actionOpen('seed-a')).toBe(false);
      });

      describe('after a rollback by hand of a move whose automatic rollback was blocked', () => {
        const retried = async () => {
          await start();
          ownedBySrc([[20, 100]]);
          port.pings.set('t1', 80);
          one.setGate(async () => SLOW_GATE);
          await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
          await runFor(PLACEMENT_STEP_BLOCKED_MS + MINUTE, null);
          expect((await stored()).state).toBe('rollback_blocked');
          one.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
          await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
            status: 'started',
          });
        };

        const blockedThenCreating = async (change: () => Promise<unknown>) => {
          await start();
          ownedBySrc([[20, 100]]);
          port.pings.set('t1', 80);
          one.setGate(async () => SLOW_GATE);
          await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
          await runFor(PLACEMENT_STEP_BLOCKED_MS + MINUTE, null);
          expect((await stored()).state).toBe('rollback_blocked');
          one.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
          const create = store.createPlacementRollback.bind(store);
          store.createPlacementRollback = async (action, steps, link) => {
            await change();
            return create(action, steps, link);
          };
        };

        it('reads the linked rollback of a run once to list the runs', async () => {
          await retried();
          const linked = (await stored()).rolledBackBy;
          jest
            .spyOn(one as unknown as { follow: () => Promise<undefined> }, 'follow')
            .mockResolvedValue(undefined);
          const reads = jest.spyOn(store, 'getPlacementAction');

          await one.followRuns('seed-a');

          expect(reads.mock.calls.filter(([id]) => id === linked)).toHaveLength(1);
        });

        it('lists a finished rollback by hand from runsSnapshot without settling its move', async () => {
          await retried();
          const ended = (await stored()).rolledBackBy!;
          await store.transitionPlacementAction(ended, ['running'], { state: 'rolled_back' });
          const before = await stored();
          const writes = jest.spyOn(store, 'transitionPlacementAction');
          const reads = jest.spyOn(port, 'readSlotMoves');

          const [snapshot] = await one.runsSnapshot('seed-a');

          expect(writes).not.toHaveBeenCalled();
          expect(reads).not.toHaveBeenCalled();
          expect(await stored()).toEqual(before);
          expect(snapshot).toMatchObject({ actionId: 'action-1', rollback: 'done' });
          expect(snapshot.state).not.toBe('rolling_back');

          jest
            .spyOn(one as unknown as { follow: () => Promise<undefined> }, 'follow')
            .mockResolvedValue(undefined);
          const [followed] = await one.followRuns('seed-a');

          expect(writes).toHaveBeenCalled();
          expect((await stored()).rolledBackBy).toBe(ended);
          expect((await stored()).state).not.toBe(before.state);
          expect(followed).toMatchObject({ state: snapshot.state, rollback: snapshot.rollback });
        });

        it('fails runsSnapshot when the rollback of a move cannot be read', async () => {
          await retried();
          const linked = (await stored()).rolledBackBy!;
          const read = store.getPlacementAction.bind(store);
          jest.spyOn(store, 'getPlacementAction').mockImplementation(async (id) => {
            if (id === linked) throw new Error('storage down');
            return read(id);
          });

          // Taking the failed read for "no rollback" would drop the move and return an empty list.
          await expect(one.runsSnapshot('seed-a')).rejects.toThrow('storage down');
        });

        it('shows the newer retry when one is linked while the ended one is settled', async () => {
          await retried();
          const ended = (await stored()).rolledBackBy!;
          const first = (await store.getPlacementAction(ended))!;
          await store.transitionPlacementAction(ended, ['running'], { state: 'rolled_back' });
          jest
            .spyOn(one as unknown as { follow: () => Promise<undefined> }, 'follow')
            .mockResolvedValue(undefined);
          const transition = store.transitionPlacementAction.bind(store);
          jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
            if (args[0] === 'action-1' && args[3]?.rolledBackBy === ended) {
              await store.createPlacementAction(
                { ...first.action, id: 'action-9', state: 'approved', startedAt: null },
                [],
              );
              await transition('action-1', ['rollback_blocked'], {
                state: 'rollback_blocked',
                rolledBackBy: 'action-9',
              });
            }
            return transition(...args);
          });

          const [run] = await one.followRuns('seed-a');

          expect(run).toMatchObject({ state: 'rolling_back', rollback: 'running' });
        });

        it('shows a retried rollback as running on the run, not as blocked', async () => {
          await retried();

          const [run] = await one.followRuns('seed-a');

          expect(run).toMatchObject({ state: 'rolling_back', rollback: 'running' });
        });

        it('links the original to its new rollback when the older one ended it meanwhile', async () => {
          await blockedThenCreating(() =>
            store.transitionPlacementAction('action-1', ['rollback_blocked'], {
              state: 'rollback_failed',
            }),
          );

          await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
            status: 'started',
          });
          expect(await stored()).toMatchObject({
            state: 'rollback_failed',
            rolledBackBy: 'action-3',
          });

          await finishRollback();

          expect((await stored()).state).toBe('rolled_back');
        });

        it('stores no rollback of an original another rollback took meanwhile', async () => {
          await blockedThenCreating(() =>
            store.transitionPlacementAction('action-1', ['rollback_blocked'], {
              state: 'rollback_blocked',
              rolledBackBy: 'action-9',
            }),
          );
          const sent = port.sends.length;

          await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
            status: 'cannot_roll_back',
            reason: 'state',
          });

          expect(port.sends.length).toBe(sent);
          expect(await store.getPlacementAction('action-3')).toBeNull();
          expect(await stored()).toMatchObject({
            state: 'rollback_blocked',
            rolledBackBy: 'action-9',
          });
        });

        it('leaves the original to a newer rollback when an older one ends', async () => {
          await retried();
          await store.transitionPlacementAction('action-1', ['rollback_blocked'], {
            state: 'rollback_blocked',
            rolledBackBy: 'action-9',
          });

          await finishRollback();

          expect((await store.getPlacementAction('action-3'))?.action.state).toBe('rolled_back');
          expect(await stored()).toMatchObject({
            state: 'rollback_blocked',
            rolledBackBy: 'action-9',
          });
        });

        it('ends the original as its rollback ended when the monitor stopped before writing it', async () => {
          await retried();
          const transition = store.transitionPlacementAction.bind(store);
          const lost = jest
            .spyOn(store, 'transitionPlacementAction')
            .mockImplementation(async (id, ...rest) =>
              id === 'action-1' ? null : transition(id, ...rest),
            );
          await finishRollback();
          lost.mockRestore();
          expect((await store.getPlacementAction('action-3'))?.action.state).toBe('rolled_back');
          expect((await stored()).state).toBe('rollback_blocked');
          const announced = port.outcomes.length;

          const [settled] = await runner(port, 'monitor-2').settledRollbacks([await stored()]);

          expect(settled).toMatchObject({ id: 'action-1', state: 'rolled_back' });
          expect((await stored()).state).toBe('rolled_back');
          expect(port.outcomes.length).toBe(announced);
        });

        it('reads no rollback for an original whose state its rollback already set', async () => {
          await retried();
          await finishRollback();
          const original = await stored();
          const other = runner(port, 'monitor-2');
          const read = jest.spyOn(store, 'getPlacementAction');

          await other.settledRollbacks([original]);

          expect(read).not.toHaveBeenCalled();
        });
      });

      it('creates the rollback on a later tick when storing it failed', async () => {
        const create = store.createPlacementAction.bind(store);
        let failed = false;
        store.createPlacementAction = async (action, steps) => {
          if (action.kind === 'rollback' && !failed) {
            failed = true;
            throw new Error('The disk is full.');
          }
          return create(action, steps);
        };

        await verifyWorse();
        now += READ_MS;
        await one.tick();

        expect(failed).toBe(true);
        expect((await stored()).state).toBe('rolling_back');
        expect((await rollback()).action).toMatchObject({
          rollbackOf: 'action-1',
          state: 'running',
        });
      });
    });

    describe('rolling back a finished move by hand', () => {
      const passed = async (settings: Partial<PlacementSettings> = {}) => {
        await start(settings);
        await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);
        expect((await stored()).state).toBe('succeeded');
        ownedBySrc([[20, 100]]);
      };

      it('stores no rollback when another monitor linked one first', async () => {
        await passed();
        const create = store.createPlacementRollback.bind(store);
        store.createPlacementRollback = async (action, steps, link) => {
          await store.transitionPlacementAction('action-1', ['succeeded'], {
            state: 'succeeded',
            rolledBackBy: 'action-9',
          });
          return create(action, steps, link);
        };
        const sent = port.sends.length;
        const announced = port.outcomes.length;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
          status: 'cannot_roll_back',
          reason: 'state',
        });

        expect(port.sends.length).toBe(sent);
        expect(port.outcomes.length).toBe(announced);
        expect(await store.getPlacementAction('action-2')).toBeNull();
        expect(await stored()).toMatchObject({ state: 'succeeded', rolledBackBy: 'action-9' });
      });

      it('sends nothing for a rollback by hand whose connection was removed while it was stored', async () => {
        await passed();
        const create = store.createPlacementRollback.bind(store);
        store.createPlacementRollback = async (action, steps, link) => {
          const created = await create(action, steps, link);
          port.knows = () => false;
          await one.connectionRemoved('seed');
          return created;
        };
        const sent = port.sends.length;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'refused',
        });

        expect(port.sends.length).toBe(sent);
        expect(await stored()).toMatchObject({ rolledBackBy: 'action-2' });
        expect((await rollback()).action).toMatchObject({
          state: 'rollback_failed',
          message: 'The connection was removed while this action was open.',
        });
        await one.tick();
        expect(port.sends.length).toBe(sent);
        expect((await rollback()).action.state).toBe('rollback_failed');
      });

      it('stores no rollback and links nothing when storing it throws', async () => {
        await passed();
        jest
          .spyOn(store, 'createPlacementRollback')
          .mockRejectedValueOnce(new Error('storage is gone'));
        const sent = port.sends.length;
        const announced = port.outcomes.length;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).rejects.toThrow('storage is gone');

        expect(port.sends.length).toBe(sent);
        expect(await store.getPlacementAction('action-2')).toBeNull();
        now += PLACEMENT_STEP_BLOCKED_MS + MINUTE;
        await one.tick();
        expect(port.outcomes.length).toBe(announced);
        expect(await stored()).toMatchObject({ state: 'succeeded', rolledBackBy: null });
        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'started',
        });
      });

      it('sends the rollback approved by the admin and links it from the original', async () => {
        await passed();
        const sent = port.sends.length;

        const result = await one.rollbackAction('action-1', ACTOR, 'ui');

        expect(result.status).toBe('started');
        expect(await stored()).toMatchObject({ state: 'succeeded', rolledBackBy: 'action-2' });
        expect((await rollback()).action).toMatchObject({
          kind: 'rollback',
          rollbackOf: 'action-1',
          state: 'running',
          approvedBy: { source: 'ui', userId: 'u1', email: 'ops@example.com' },
        });
        expect(port.sends.slice(sent)).toEqual([
          { source: 't1', targetNodeId: 'src', ranges: [[0, 9]] },
        ]);
      });

      it('sends it even when the hourly budget is spent', async () => {
        await passed({ maxMigrationsPerHour: 2 });

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'started',
        });
      });

      it('leaves the original as it was once the rollback is done', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'mcp');

        await finishRollback();

        expect((await rollback()).action.state).toBe('rolled_back');
        expect((await stored()).state).toBe('succeeded');
        expect(one.actionOpen('seed-a')).toBe(false);
      });

      it('does not count its own start as a running migration in its safety checks', async () => {
        await passed();
        const running: boolean[] = [];
        one.setGate(async () => {
          running.push(one.stepRunning('seed-a'));
          return one.stepRunning('seed-a')
            ? {
                allowed: false,
                blockers: [
                  { kind: 'migration_running', scope: 'cluster', detail: 'A slot migration is running.' },
                ],
                warnings: [],
              }
            : { allowed: true, blockers: [], warnings: [] };
        });
        const sent = port.sends.length;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'started',
        });

        expect(running).toEqual([false]);
        expect(port.sends.length).toBe(sent + 1);
        expect(one.stepRunning('seed-a')).toBe(true);
      });

      it('shows the rollback by hand on the run while it runs and once it is done', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');

        const [moving] = await one.followRuns('seed-a');
        expect(moving).toMatchObject({ state: 'rolling_back', rollback: 'running', verdict: 'pass' });

        await finishRollback();

        const [done] = await one.followRuns('seed-a');
        expect(done).toMatchObject({ state: 'succeeded', rollback: 'done', verdict: 'pass' });
      });

      it('shows a rollback by hand made over an hour after the move until an hour after it ends', async () => {
        const wall = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          await passed();
          now += 2 * 60 * MINUTE;
          expect(await one.followRuns('seed-a')).toEqual([]);
          await one.rollbackAction('action-1', ACTOR, 'ui');

          const [moving] = await one.followRuns('seed-a');
          expect(moving).toMatchObject({ state: 'rolling_back', rollback: 'running' });

          await finishRollback();

          const [done] = await one.followRuns('seed-a');
          expect(done).toMatchObject({ state: 'succeeded', rollback: 'done', verdict: 'pass' });
          now += 59 * MINUTE;
          expect(await one.followRuns('seed-a')).toHaveLength(1);
          now += 2 * MINUTE;
          expect(await one.followRuns('seed-a')).toEqual([]);
        } finally {
          wall.mockRestore();
        }
      });

      it('shows a rollback by hand of a move that more than 100 later runs pushed down the list', async () => {
        const wall = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          await passed();
          const move = await stored();
          for (let index = 0; index < 100; index += 1) {
            const at = now + index + 1;
            await store.createPlacementAction(
              {
                ...move,
                id: `later-${index}`,
                state: 'failed',
                createdAt: at,
                startedAt: at,
                endedAt: at,
                verifiedAt: null,
              },
              [],
            );
          }
          now += 2 * 60 * MINUTE;
          await one.rollbackAction('action-1', ACTOR, 'ui');

          const runs = await one.followRuns('seed-a');

          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({ state: 'rolling_back', rollback: 'running' });
        } finally {
          wall.mockRestore();
        }
      });

      it('reads no rollback of a run that is too old to show', async () => {
        const wall = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          await passed();
          await one.rollbackAction('action-1', ACTOR, 'ui');
          await finishRollback();
          now += 2 * 60 * MINUTE;
          const reads = jest.spyOn(store, 'getPlacementAction');

          expect(await one.followRuns('seed-a')).toEqual([]);

          expect(reads.mock.calls.filter(([id]) => id === 'action-2')).toEqual([]);
        } finally {
          wall.mockRestore();
        }
      });

      it('refuses to cancel a move whose rollback by hand is running and leaves the rollback running', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');
        const cancels = port.cancels.length;

        await expect(one.cancelAction('action-1', ACTOR)).resolves.toEqual({
          status: 'rolling_back',
          rollbackActionId: 'action-2',
        });
        await expect(one.cancelSource('seed-a', 'src', ACTOR)).resolves.toEqual({
          status: 'rolling_back',
          rollbackActionId: 'action-2',
        });

        expect((await rollback()).action.state).toBe('running');
        expect(port.cancels.length).toBe(cancels);
      });

      it('reads no move to cancel by source when the open rollback is of another shard', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');
        const two = runner(port, 'monitor-2');
        const reads = jest.spyOn(store, 'getPlacementAction');

        await expect(two.cancelSource('seed-a', 't1', ACTOR)).resolves.toEqual({
          status: 'not_running',
        });

        expect(reads.mock.calls.filter(([id]) => id === 'action-1')).toEqual([]);
      });

      it('refuses to cancel by source on another monitor while a rollback by hand is running', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');
        const two = runner(port, 'monitor-2');
        const cancels = port.cancels.length;

        await expect(two.cancelSource('seed-a', 'src', ACTOR)).resolves.toEqual({
          status: 'rolling_back',
          rollbackActionId: 'action-2',
        });

        expect((await rollback()).action.state).toBe('running');
        expect(port.cancels.length).toBe(cancels);
      });

      it('refuses when a range moved off its target since', async () => {
        await passed();
        port.nodes = port.nodes.map((each) =>
          each.id === 't1'
            ? { ...each, slots: [[200, 300]] }
            : each.id === 't3'
              ? { ...each, slots: [...each.slots, [5, 9]] }
              : each,
        );
        const sent = port.sends.length;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
          status: 'cannot_roll_back',
          reason: 'ranges_moved',
        });
        expect(await store.getPlacementAction('action-2')).toBeNull();
        expect((await stored()).rolledBackBy).toBeNull();
        expect(port.sends.length).toBe(sent);
      });

      it('refuses a move that ended more than 24 hours ago', async () => {
        await passed();
        now = (await stored()).endedAt! + 24 * 60 * MINUTE + 1;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
          status: 'cannot_roll_back',
          reason: 'too_old',
        });
      });

      it('answers blocked and stores nothing when another action holds a node of the move', async () => {
        await passed();
        const original = await stored();
        await store.createPlacementAction(
          {
            ...original,
            id: 'holder',
            clusterNodes: ['t3', 't1'],
            sourceShardId: 't3',
            state: 'approved',
            endedAt: null,
            verifiedAt: null,
            verdict: null,
          },
          [],
        );
        await store.transitionPlacementAction('holder', ['approved'], {
          state: 'running',
          startedAt: START,
        });
        const sent = port.sends.length;
        const announced = port.outcomes.length;

        const result = await one.rollbackAction('action-1', ACTOR, 'ui');

        expect(result).toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: [
            {
              kind: 'migration_running',
              scope: 'target',
              nodeId: 't1',
              detail: expect.stringMatching(
                /^Placement action holder is running on .+, a node of this move, so nothing was rolled back\. Roll it back again once that action ends\.$/,
              ),
            },
          ],
        });
        expect(await store.getPlacementAction('action-2')).toBeNull();
        expect((await stored()).rolledBackBy).toBeNull();
        expect(port.sends.length).toBe(sent);
        expect(port.outcomes.length).toBe(announced);
      });

      it('refuses to roll back the same move twice', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
          status: 'cannot_roll_back',
          reason: 'state',
        });
        expect(await store.getPlacementAction('action-3')).toBeNull();
      });

      const endFirstRollback = async (state: 'rollback_failed' | 'rollback_blocked') => {
        await store.transitionPlacementAction('action-2', ['approved', 'running'], {
          state,
          message: 'It did not finish.',
        });
        now += 1_000;
        await one.followRuns('seed-a');
      };

      it.each(['rollback_failed', 'rollback_blocked'] as const)(
        'rolls a move back again once its first rollback ended %s',
        async (state) => {
          await passed();
          await one.rollbackAction('action-1', ACTOR, 'ui');
          await endFirstRollback(state);
          const sent = port.sends.length;

          const result = await one.rollbackAction('action-1', ACTOR, 'ui');

          expect(result.status).toBe('started');
          expect(await stored()).toMatchObject({ state: 'succeeded', rolledBackBy: 'action-3' });
          expect((await store.getPlacementAction('action-3'))?.action).toMatchObject({
            kind: 'rollback',
            rollbackOf: 'action-1',
            state: 'running',
          });
          expect(port.sends.slice(sent)).toEqual([
            { source: 't1', targetNodeId: 'src', ranges: [[0, 9]] },
          ]);
        },
      );

      it('ends a rollback whose start finds its nodes held rollback_blocked, and offers it again', async () => {
        await passed();
        const transition = store.transitionPlacementAction.bind(store);
        let held = false;
        store.transitionPlacementAction = async (id, from, patch, guard) => {
          if (id === 'action-2' && patch.state === 'running' && !held) {
            held = true;
            return null;
          }
          return transition(id, from, patch, guard);
        };

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'migration_running',
        });

        expect((await rollback()).action).toMatchObject({
          state: 'rollback_blocked',
          message: 'Another placement action holds a node of this plan.',
        });
        expect(port.outcomes).toEqual([
          { id: 'action-1', state: 'succeeded' },
          { id: 'action-2', state: 'rollback_blocked' },
        ]);
        expect(port.endedActions).toContain('action-2');
        expect(await stored()).toMatchObject({ state: 'succeeded', rolledBackBy: 'action-2' });
        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'started',
        });
      });

      it('ends a rollback left approved by a monitor that stopped rollback_blocked, and offers it again', async () => {
        await passed();
        const transition = store.transitionPlacementAction.bind(store);
        store.transitionPlacementAction = async (id, from, patch, guard) =>
          id === 'action-2' && patch.state === 'running'
            ? new Promise(() => undefined)
            : transition(id, from, patch, guard);
        void one.rollbackAction('action-1', ACTOR, 'ui');
        for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
        store.transitionPlacementAction = transition;
        const other = new FakePort();
        other.nodes = port.nodes;
        const follower = runner(other);
        await follower.tick();

        now += PLACEMENT_APPROVED_START_MS;
        await follower.tick();

        expect((await rollback()).action.state).toBe('rollback_blocked');
        expect(other.outcomes).toEqual([{ id: 'action-2', state: 'rollback_blocked' }]);
        expect(other.endedActions).toContain('action-2');
        expect(await stored()).toMatchObject({ state: 'succeeded', rolledBackBy: 'action-2' });
        await expect(follower.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'started',
        });
      });

      it('moves back only the ranges the first rollback left on their targets', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');
        port.nodes = port.nodes.map((each) =>
          each.id === 't1'
            ? { ...each, slots: [[200, 300]] }
            : each.id === 'src'
              ? { ...each, slots: [[0, 9], ...each.slots] }
              : each,
        );
        await endFirstRollback('rollback_failed');
        const sent = port.sends.length;

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toMatchObject({
          status: 'started',
        });

        const { action, steps } = (await store.getPlacementAction('action-3'))!;
        expect(steps.map(({ sourceNodeId, ranges }) => ({ sourceNodeId, ranges }))).toEqual([
          { sourceNodeId: 't2', ranges: [[10, 19]] },
        ]);
        expect(
          (action.plan as RebalancePlan).moves.map(({ targetShardId, ranges, slotCount }) => ({
            targetShardId,
            ranges,
            slotCount,
          })),
        ).toEqual([{ targetShardId: 't2', ranges: [[10, 19]], slotCount: 10 }]);
        expect(port.sends.slice(sent)).toEqual([
          { source: 't2', targetNodeId: 'src', ranges: [[10, 19]] },
        ]);
      });

      it('previews only the ranges a retried rollback would move back, storing nothing', async () => {
        await passed();
        await one.rollbackAction('action-1', ACTOR, 'ui');
        port.nodes = port.nodes.map((each) =>
          each.id === 't1'
            ? { ...each, slots: [[200, 300]] }
            : each.id === 'src'
              ? { ...each, slots: [[0, 9], ...each.slots] }
              : each,
        );
        await endFirstRollback('rollback_failed');
        const sent = port.sends.length;

        const preview = await one.previewRollback('action-1');

        expect(preview.status).toBe('ready');
        expect(
          preview.status === 'ready' &&
            (preview.plan as RebalancePlan).moves.map(({ targetShardId, ranges }) => ({
              targetShardId,
              ranges,
            })),
        ).toEqual([{ targetShardId: 't2', ranges: [[10, 19]] }]);
        expect(await store.getPlacementAction('action-3')).toBeNull();
        expect(port.sends.length).toBe(sent);
      });

      it('previews the same refusal the rollback would give', async () => {
        await passed();
        now = (await stored()).endedAt! + 24 * 60 * MINUTE + 1;

        await expect(one.previewRollback('action-1')).resolves.toEqual({
          status: 'cannot_roll_back',
          reason: 'too_old',
        });
        await expect(one.previewRollback('missing')).resolves.toEqual({ status: 'not_found' });
      });

      it('stores nothing when the safety checks hold it', async () => {
        await passed();
        one.setGate(async () => SLOW_GATE);

        await expect(one.rollbackAction('action-1', ACTOR, 'ui')).resolves.toEqual({
          status: 'blocked',
          blockedBy: 'gate',
          blockers: SLOW_GATE.blockers,
        });
        expect(await store.getPlacementAction('action-2')).toBeNull();
        expect((await stored()).rolledBackBy).toBeNull();
      });

      it('answers not_found for an unknown action', async () => {
        one = runner();

        await expect(one.rollbackAction('nope', ACTOR, 'ui')).resolves.toEqual({
          status: 'not_found',
        });
      });
    });

    it('records the slot CPU each finished step carried', async () => {
      await start();
      port.slotCpu.set('t1', 70_000);

      await runFor(MINUTE + 10 * MINUTE + READ_MS, PROJECTED);

      expect((await stored()).verdict).toMatchObject({
        carried: [
          { stepIndex: 0, slotCpuBefore: 75_000, slotCpuNow: 70_000 },
          { stepIndex: 1, slotCpuBefore: 75_000, slotCpuNow: null },
        ],
      });
    });
  });

  describe('in Auto', () => {
    const THEIRS = {
      jobName: 'theirs',
      sourceNodeId: 't3',
      targetNodeId: 't2',
      slotRange: '600-609',
    };
    let paused: Array<[string, string]>;
    let pausedPolicy: boolean;
    let policyMode: PlacementMode;
    let pauseLands: boolean;

    const autoRunner = (settings: Partial<PlacementSettings> = {}) => {
      const made = runner();
      made.setGate(
        async () => ({ allowed: true, blockers: [], warnings: [] }),
        async () => ({ ...storedPolicy(settings), mode: policyMode, paused: pausedPolicy }),
      );
      made.setAutoPause(async (seedId, jobName) => {
        paused.push([seedId, jobName]);
        return pauseLands;
      });
      return made;
    };

    const launchAuto = async (made: PlacementRunner) => {
      const id = await launchOnly(made);
      await made.tick();
      return id;
    };

    const launchOnly = async (made: PlacementRunner) => {
      const autoPlan = plan('src', ['t1', 't2']);
      const steps = stepsOf('auto-1', autoPlan, (each) => each.keyCount * 10);
      const autoAction = autoActionOf('auto-1', autoPlan, now);
      const action = await store.createPlacementAction(
        {
          ...autoAction,
          loadBefore: made.autoLoadBefore('seed', autoAction.settingsSnapshot, 0, []),
        },
        steps,
      );
      await made.launchApproved(action, steps);
      return 'auto-1';
    };

    it('sends nothing for an Auto action whose first step the gate holds as export_buffer', async () => {
      const made = autoRunner();
      const held = {
        kind: 'export_buffer' as const,
        scope: 'source' as const,
        detail: 'Moving 10 slots would pass the hard limit.',
      };
      made.setGate(
        async () => ({ allowed: false, blockers: [held], warnings: [] }),
        async () => ({ ...storedPolicy(), mode: policyMode, paused: false }),
      );

      const id = await launchAuto(made);

      const stored = await store.getPlacementAction(id);
      expect(port.sends).toEqual([]);
      expect(stored?.steps.map((step) => step.state)).toEqual(['planned', 'planned']);
      expect(stored?.action.gateDecisions.at(-1)?.result.blockers).toEqual([held]);
    });

    const finishFirstStep = async (made: PlacementRunner) => {
      port.report = {
        jobViews: [{ jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await made.followRuns('seed');
      port.report = empty();
      port.nodes = port.nodes.map((each) =>
        each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
      );
      now += 10_000;
      await made.followRuns('seed');
      now += PLACEMENT_STEP_PAUSE_MS;
    };

    beforeEach(() => {
      paused = [];
      pausedPolicy = false;
      policyMode = 'auto';
      pauseLands = true;
    });

    it.each(['approve', 'observe'] as const)(
      'expires an Auto action that has not started once the cluster is set to %s',
      async (mode) => {
        policyMode = mode;
        const made = autoRunner();
        const autoPlan = plan('src', ['t1', 't2']);
        await store.createPlacementAction(
          autoActionOf('auto-1', autoPlan, now),
          stepsOf('auto-1', autoPlan, (each) => each.keyCount * 10),
        );

        await made.tick();

        expect(port.sends).toEqual([]);
        expect((await store.getPlacementAction('auto-1'))?.action).toMatchObject({
          state: 'expired',
          message: 'Auto is no longer on, so this Auto move did not start.',
        });
      },
    );

    it('starts an Auto action approved by the system once it is launched', async () => {
      const id = await launchAuto(autoRunner());

      expect(port.sends).toEqual([{ source: 'src', targetNodeId: 't1', ranges: [[0, 9]] }]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('running');
    });

    it("holds a later Auto step to Auto's halved hourly budget", async () => {
      const made = autoRunner({ maxMigrationsPerHour: 2 });
      const id = await launchAuto(made);
      await finishFirstStep(made);

      await made.tick();

      expect(port.sends).toHaveLength(1);
      expect(
        (await store.getPlacementAction(id))?.action.gateDecisions.at(-1)?.result.blockers,
      ).toEqual([
        {
          kind: 'budget',
          scope: 'cluster',
          detail: 'Half of the hourly migration budget, all that Auto may use, is used up.',
        },
      ]);
    });

    it('pauses Auto when a migration job that is not ours is listed on any primary between steps', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([['seed', 'theirs']]);
      expect(port.sends).toHaveLength(1);
      expect(port.cancels).toEqual([]);
      expect(
        (await store.getPlacementAction(id))?.steps.map((step) => step.state),
      ).toEqual(['done', 'planned']);
      expect((await store.getPlacementAction(id))?.action.gateDecisions.at(-1)).toMatchObject({
        stepIndex: 1,
        result: {
          allowed: false,
          blockers: [
            {
              kind: 'migration_running',
              scope: 'cluster',
              detail: 'Slot migration job theirs is not ours, so Auto is paused.',
            },
          ],
        },
      });
    });

    it('records the job that paused Auto during a step as the first blocker of the next step', async () => {
      const made = autoRunner();
      const policyOf = async () => ({
        ...storedPolicy(),
        mode: policyMode,
        paused: pausedPolicy,
      });
      made.setGate(
        async () =>
          pausedPolicy
            ? {
                allowed: false,
                blockers: [
                  { kind: 'paused', scope: 'cluster', detail: 'An admin paused slot moves.' },
                ],
                warnings: [],
              }
            : { allowed: true, blockers: [], warnings: [] },
        policyOf,
      );
      const id = await launchAuto(made);
      port.report = {
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          THEIRS,
        ],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;
      await made.followRuns('seed');
      expect(paused).toEqual([['seed', 'theirs']]);
      expect(port.cancels).toEqual([]);
      expect((await store.getPlacementAction(id))?.steps.map((step) => step.state)).toEqual([
        'running',
        'planned',
      ]);
      pausedPolicy = true;
      port.report = empty();
      port.nodes = port.nodes.map((each) =>
        each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
      );
      now += 10_000;
      await made.followRuns('seed');
      now += PLACEMENT_STEP_PAUSE_MS;

      await made.tick();
      now += 30_000;
      await made.tick();

      expect(port.sends).toHaveLength(1);
      const decisions = (await store.getPlacementAction(id))?.action.gateDecisions.filter(
        (decision) => decision.stepIndex === 1,
      );
      expect(decisions?.[0]?.result.blockers).toEqual([
        {
          kind: 'migration_running',
          scope: 'cluster',
          detail: 'Slot migration job theirs is not ours, so Auto is paused.',
        },
      ]);
    });

    it('sends no Auto step once the stored mode is no longer Auto when the step is claimed', async () => {
      const made = autoRunner();
      await store.savePlacementMode({ connectionId: 'seed', mode: 'approve', updatedAt: now });

      await launchAuto(made);

      expect(port.sends).toEqual([]);
    });

    it('does not pause Auto for a failed import task that is not ours', async () => {
      const made = autoRunner();
      await launchAuto(made);
      await finishFirstStep(made);
      port.report = { jobViews: [{ ...THEIRS, phase: 'failed' }], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([]);
      expect(port.sends).toHaveLength(2);
    });

    it('records no Auto paused blocker when the pause did not land', async () => {
      pauseLands = false;
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([['seed', 'theirs']]);
      const details = (await store.getPlacementAction(id))?.action.gateDecisions.flatMap(
        (decision) => decision.result.blockers.map((blocker) => blocker.detail),
      );
      expect(details).not.toContain('Slot migration job theirs is not ours, so Auto is paused.');
    });

    it('holds the next Auto step as unreadable when the Auto pause write throws', async () => {
      const made = autoRunner();
      made.setAutoPause(async () => {
        throw new Error('down');
      });
      const id = await launchAuto(made);
      await finishFirstStep(made);
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(port.sends).toHaveLength(1);
      expect((await store.getPlacementAction(id))?.action.gateDecisions.at(-1)).toMatchObject({
        stepIndex: 1,
        result: {
          allowed: false,
          blockers: [expect.objectContaining({ detail: 'Could not run the safety checks.' })],
        },
      });
    });

    it('holds the next Auto step as unreadable when the check for a job that is not ours throws', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };
      const list = store.listPlacementActions.bind(store);
      jest.spyOn(store, 'listPlacementActions').mockImplementation(async (seedId, params) => {
        if (params?.endedFrom !== undefined) throw new Error('down');
        return list(seedId, params);
      });

      await made.tick();

      expect(port.sends).toHaveLength(1);
      expect((await store.getPlacementAction(id))?.action.gateDecisions.at(-1)).toMatchObject({
        stepIndex: 1,
        result: {
          allowed: false,
          blockers: [expect.objectContaining({ detail: 'Could not run the safety checks.' })],
        },
      });
    });

    it('does not look for a job that is not ours again while Auto is already paused', async () => {
      const made = autoRunner();
      await launchAuto(made);
      await finishFirstStep(made);
      pausedPolicy = true;
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };
      const recent = jest.spyOn(store, 'listPlacementActions');

      await made.tick();

      expect(paused).toEqual([]);
      expect(recent).not.toHaveBeenCalled();
    });

    it('launches an Auto action without waiting for the pass it starts', async () => {
      const made = autoRunner();
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const read = port.readSlotMoves.bind(port);
      port.readSlotMoves = async (connectionId?: string) => {
        await held;
        return read(connectionId);
      };
      let launched = false;

      const launching = launchOnly(made).then(() => (launched = true));
      await new Promise((resolve) => setImmediate(resolve));

      expect(launched).toBe(true);
      expect(port.sends).toEqual([]);
      release();
      await launching;
      await made.tick();
      expect(port.sends).toHaveLength(1);
    });

    it('launches an Auto action without waiting for a pass already running', async () => {
      const made = autoRunner();
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const read = port.readSlotMoves.bind(port);
      port.readSlotMoves = async (connectionId?: string) => {
        await held;
        return read(connectionId);
      };
      await store.createPlacementAction(
        autoActionOf('other-1', plan('t3', ['t4']), now),
        stepsOf('other-1', plan('t3', ['t4']), (each) => each.keyCount * 10),
      );
      const running = made.tick();
      let launched = false;

      const launching = launchOnly(made).then(() => (launched = true));
      await new Promise((resolve) => setImmediate(resolve));

      expect(launched).toBe(true);
      release();
      await Promise.all([running, launching]);
    });

    it('pauses Auto when one is listed during a step, without cancelling', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      port.report = {
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          THEIRS,
        ],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;

      await made.followRuns('seed');

      expect(paused).toEqual([['seed', 'theirs']]);
      expect(port.cancels).toEqual([]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('running');
    });

    it('does not pause Auto for the job another monitor sent on the same storage during the pass', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      const otherPlan = plan('t3', ['t4']);
      await store.createPlacementAction(
        autoActionOf('other-1', otherPlan, now),
        stepsOf('other-1', otherPlan, (each) => each.keyCount * 10),
      );
      await store.transitionPlacementAction('other-1', ['approved'], {
        state: 'running',
        startedAt: now,
      });
      await store.claimPlacementStep('other-1', 0, { jobsBefore: [], sendingAt: now });
      const read = port.readSlotMoves.bind(port);
      port.readSlotMoves = async (connectionId?: string) => {
        await store.updatePlacementStep('other-1', 0, ['sending'], {
          state: 'running',
          job: { jobName: 'theirs', state: 'running' },
        });
        return read(connectionId);
      };
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('running');
    });

    it('does not pause Auto for the job of a rollback another monitor ended after the report was read', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      const otherPlan = plan('t3', ['t4']);
      const read = port.readSlotMoves.bind(port);
      port.readSlotMoves = async (connectionId?: string) => {
        await store.createPlacementAction(
          { ...autoActionOf('other-rb', otherPlan, now), kind: 'rollback' },
          stepsOf('other-rb', otherPlan, (each) => each.keyCount * 10),
        );
        await store.transitionPlacementAction('other-rb', ['approved'], {
          state: 'running',
          startedAt: now,
        });
        await store.claimPlacementStep('other-rb', 0, { jobsBefore: [], sendingAt: now });
        await store.updatePlacementStep('other-rb', 0, ['sending'], {
          state: 'running',
          job: { jobName: 'theirs', state: 'running' },
        });
        const answer = await read(connectionId);
        await store.updatePlacementStep('other-rb', 0, ['running'], { state: 'done' });
        await store.transitionPlacementAction('other-rb', ['running'], {
          state: 'succeeded',
          endedAt: now,
        });
        return answer;
      };
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('running');
    });

    it('does not pause Auto for the job of a rollback that ends between the open and the ended reads', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      const otherPlan = plan('t3', ['t4']);
      let armed = false;
      const read = port.readSlotMoves.bind(port);
      port.readSlotMoves = async (connectionId?: string) => {
        await store.createPlacementAction(
          { ...autoActionOf('other-rb', otherPlan, now), kind: 'rollback' },
          stepsOf('other-rb', otherPlan, (each) => each.keyCount * 10),
        );
        await store.transitionPlacementAction('other-rb', ['approved'], {
          state: 'running',
          startedAt: now,
        });
        await store.claimPlacementStep('other-rb', 0, { jobsBefore: [], sendingAt: now });
        await store.updatePlacementStep('other-rb', 0, ['sending'], {
          state: 'running',
          job: { jobName: 'theirs', state: 'running' },
        });
        armed = true;
        return read(connectionId);
      };
      const listOpen = store.listOpenPlacementActions.bind(store);
      jest.spyOn(store, 'listOpenPlacementActions').mockImplementation(async () => {
        if (armed) await new Promise((resolve) => setTimeout(resolve, 0));
        return listOpen();
      });
      const list = store.listPlacementActions.bind(store);
      jest.spyOn(store, 'listPlacementActions').mockImplementation(async (...args) => {
        const page = await list(...args);
        if (armed) {
          armed = false;
          await store.updatePlacementStep('other-rb', 0, ['running'], { state: 'done' });
          await store.transitionPlacementAction('other-rb', ['running'], {
            state: 'succeeded',
            endedAt: now,
          });
        }
        return page;
      });
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('running');
    });

    it('does not pause Auto for the job of an older rollback that ended in the last 5 minutes', async () => {
      const made = autoRunner();
      const id = await launchAuto(made);
      await finishFirstStep(made);
      const otherPlan = plan('t3', ['t4']);
      const created = now - 60 * 60_000;
      await store.createPlacementAction(
        { ...autoActionOf('old-rb', otherPlan, created), kind: 'rollback' },
        stepsOf('old-rb', otherPlan, (each) => each.keyCount * 10),
      );
      await store.transitionPlacementAction('old-rb', ['approved'], {
        state: 'running',
        startedAt: created,
      });
      await store.claimPlacementStep('old-rb', 0, { jobsBefore: [], sendingAt: created });
      await store.updatePlacementStep('old-rb', 0, ['sending'], {
        state: 'done',
        job: { jobName: 'theirs', state: 'success' },
      });
      await store.transitionPlacementAction('old-rb', ['running'], {
        state: 'succeeded',
        endedAt: now - 60_000,
      });
      for (let index = 0; index < 25; index += 1) {
        const newer = plan(`x${index}`, ['t4']);
        await store.createPlacementAction(
          {
            ...autoActionOf(`newer-${index}`, newer, created + 1 + index),
            state: 'expired',
            endedAt: created + 2 + index,
          },
          stepsOf(`newer-${index}`, newer, (each) => each.keyCount * 10),
        );
      }
      port.report = { jobViews: [THEIRS], finishedJobs: [], failed: [] };

      await made.tick();

      expect(paused).toEqual([]);
      expect((await store.getPlacementAction(id))?.action.state).toBe('running');
    });

    it('stores a plan run by hand in Auto as an Approve action with the full hourly budget', async () => {
      const settings = { ...defaultPlacementSettings(), maxMigrationsPerHour: 2 };
      const made = autoRunner({ maxMigrationsPerHour: 2 });
      port.plans.set('src', plan('src', ['t1', 't2']));
      const result = await made.run('seed-a', 'src', confirmed(), ACTOR, {
        ...POLICY,
        mode: 'auto',
        settings,
      });
      expect(result.status).toBe('started');
      const id = (await store.listOpenPlacementActions())[0].id;
      expect((await store.getPlacementAction(id))?.action.modeAtCreation).toBe('approve');
      await finishFirstStep(made);

      await made.tick();

      expect(port.sends).toHaveLength(2);
    });

    it('does not pause Auto for a foreign job during a plan run by hand in Auto', async () => {
      const made = autoRunner();
      await made.run('seed-a', 'src', confirmed(), ACTOR, { ...POLICY, mode: 'auto' });
      port.report = {
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          THEIRS,
        ],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;

      await made.followRuns('seed-a');

      expect(paused).toEqual([]);
    });

    it('does not pause for a foreign job while an Approve action runs', async () => {
      const made = autoRunner();
      await made.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      port.report = {
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' },
          THEIRS,
        ],
        finishedJobs: [],
        failed: [],
      };
      now += 1_000;

      await made.followRuns('seed-a');

      expect(paused).toEqual([]);
    });
  });

  describe('the slot export buffer', () => {
    const LOST =
      'Connection lost to target. Check CLUSTER GETSLOTMIGRATIONS on the target node for more information.';
    const HARD = 256 * 1024 ** 2;
    let one: PlacementRunner;
    let state: { bufferBytes: number | null; disconnections: number | null } | null;

    const listed = (phase: string) => ({
      jobViews: [
        { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9', phase },
      ],
      finishedJobs: [],
      failed: [],
    });
    const lost = (message = LOST) => ({
      jobViews: [],
      finishedJobs: [],
      failed: [
        {
          jobName: 'job-1',
          message,
          sourceNodeId: 'src',
          targetNodeId: 't1',
          slotRange: '0-9',
        },
      ],
    });
    const stored = async () => (await store.getPlacementAction('action-1'))!;
    const NEAR = HARD / 2;
    const grow = async () => {
      state = { bufferBytes: NEAR, disconnections: 4 };
      now += 5_000;
      await one.followRuns('seed-a');
    };

    beforeEach(async () => {
      state = { bufferBytes: 10, disconnections: 4 };
      port.plans.set('src', plan('src', ['t1']));
      port.readExportState = jest.fn(async () => state);
      port.readExportLimit = jest.fn(async () => ({
        hardBytes: HARD,
        softBytes: 64 * 1024 ** 2,
        softSeconds: 60,
      }));
      one = runner(port, 'instance-1:host-a');
      await one.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      port.report = listed('snapshotting');
      now += 5_000;
      await one.followRuns('seed-a');
    });

    it('records the peak buffer on each follow and the disconnect counter once', async () => {
      expect((await stored()).steps[0].job).toMatchObject({
        state: 'running',
        exportPeakBytes: 10,
        exportDisconnectsBefore: 4,
      });

      state = { bufferBytes: 30, disconnections: 7 };
      now += 5_000;
      await one.followRuns('seed-a');
      state = { bufferBytes: 20, disconnections: 7 };
      now += 5_000;
      await one.followRuns('seed-a');

      expect((await stored()).steps[0].job).toMatchObject({
        exportPeakBytes: 30,
        exportDisconnectsBefore: 4,
      });
    });

    it('says a counter rise cannot be tied to the move when the buffer stayed small', async () => {
      state = { bufferBytes: 100, disconnections: 5 };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportOverrun).toMatchObject({ evidence: 'unconfirmed' });
      expect(action.message).toContain("the close can't be tied to this move");
      expect(action.message).not.toContain('Raise the replica class limit');
    });

    it('ends the action naming the buffer when the disconnect counter rose', async () => {
      await grow();
      state = { bufferBytes: 100, disconnections: 5 };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportOverrun).toEqual({
        evidence: 'counter',
        hardBytes: HARD,
        softBytes: 64 * 1024 ** 2,
        softSeconds: 60,
        peakBytes: NEAR,
      });
      expect(action.message).toContain(LOST);
      expect(action.message).toContain('The slot export buffer on');
      expect(action.message).toContain('client_output_buffer_limit_disconnections rose');
      expect(steps[0].job?.message).toBe(action.message);
    });

    it('does not name an overrun when the counter was read and did not move, whatever the peak', async () => {
      state = { bufferBytes: HARD / 2, disconnections: 4 };
      now += 5_000;
      await one.followRuns('seed-a');
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(steps[0].job?.exportOverrun).toBeUndefined();
      expect(action.message).toBe(LOST);
    });

    it('falls back to the peak when the counter cannot be read but the buffer reached half the limit', async () => {
      state = { bufferBytes: HARD / 2, disconnections: 4 };
      now += 5_000;
      await one.followRuns('seed-a');
      state = { bufferBytes: null, disconnections: null };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(steps[0].job?.exportOverrun).toMatchObject({ evidence: 'peak', peakBytes: HARD / 2 });
      expect(action.message).toContain('most likely passed it');
    });

    it('leaves the message alone when the buffer stayed low and the counter did not rise', async () => {
      state = { bufferBytes: 5, disconnections: 4 };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action).toMatchObject({ state: 'failed', message: LOST });
      expect(steps[0].job?.exportOverrun).toBeUndefined();
    });

    it('never classifies a failure with another message', async () => {
      state = { bufferBytes: HARD, disconnections: 9 };
      port.report = lost('Failed to AUTH to target node');
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.message).toBe('Failed to AUTH to target node');
      expect(steps[0].job?.exportOverrun).toBeUndefined();
    });

    it('uses the counter taken before the send when the step fails on its first follow', async () => {
      store = new MemoryAdapter();
      await store.initialize();
      ids = 0;
      const fresh = new FakePort();
      fresh.plans.set('src', plan('src', ['t1']));
      const counter = [3, 4];
      fresh.readExportState = jest.fn(async () => ({
        bufferBytes: null,
        disconnections: counter.length > 1 ? (counter.shift() as number) : counter[0],
      }));
      fresh.readExportLimit = jest.fn(async () => ({
        hardBytes: HARD,
        softBytes: 64 * 1024 ** 2,
        softSeconds: 60,
      }));
      const two = runner(fresh, 'instance-2:host-a');
      await two.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      expect((await stored()).steps[0].job?.exportDisconnectsBefore).toBe(3);

      fresh.report = lost();
      now += 5_000;
      await two.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportOverrun?.evidence).toBe('counter');
      expect(action.message).toContain('The slot export buffer on');
    });

    it('tries again on the next follow when the first check could not be stored', async () => {
      const update = store.updatePlacementStep.bind(store);
      let failures = 1;
      jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (...args) => {
        const patch = args[3] as { job?: { exportChecked?: boolean } };
        if (patch.job?.exportChecked && failures-- > 0) throw new Error('disk full');
        return update(...args);
      });
      await grow();
      state = { bufferBytes: 100, disconnections: 5 };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');

      expect((await stored()).action.state).toBe('running');

      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportChecked).toBe(true);
      expect(action.message).toContain('The slot export buffer on');
    });

    it('ends with the plain message once the checks keep failing for two minutes', async () => {
      port.readExportState = jest.fn(async () => {
        throw new Error('INFO timed out');
      });
      port.readExportLimit = jest.fn(async () => null);
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');
      expect((await stored()).action.state).toBe('running');

      now += 2 * MINUTE;
      await one.followRuns('seed-a');

      expect(await stored()).toMatchObject({ action: { state: 'failed', message: LOST } });
    });

    it('names an overrun on a failure first found by recovery after a restart', async () => {
      await grow();
      await one.stop();
      state = { bufferBytes: 100, disconnections: 5 };
      port.report = lost();
      now += 2 * MINUTE;
      const restarted = runner(port, 'instance-3:host-a');
      await restarted.recover();
      await restarted.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportOverrun?.evidence).toBe('counter');
    });

    const deferred = <T>() => {
      let resolve: (value: T) => void = () => {};
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const turn = () => new Promise((resolve) => setImmediate(resolve));

    it('bounds the snapshot start of a step it sends by the send', async () => {
      const [step] = (await stored()).steps;

      expect(step.job?.snapshotStartedAt).toBe(step.sendingAt);
    });

    it('starts the snapshot clock when a slow or handed-over read was started', async () => {
      store = new MemoryAdapter();
      await store.initialize();
      ids = 0;
      const fresh = new FakePort();
      fresh.plans.set('src', plan('src', ['t1']));
      const two = runner(fresh, 'instance-6:host-a');
      await two.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      const startAfter = async () => (await stored()).steps[0].job?.snapshotStartAfter;

      now += 5_000;
      const readAt = now;
      const waiting = listed('waiting-to-snapshot');
      fresh.readSlotMoves = async () => {
        now += 4_000;
        return { report: waiting, nodes: fresh.nodes };
      };
      await two.followRuns('seed-a');
      expect(await startAfter()).toBe(readAt);

      now += 5_000;
      await two.followOnPoll('seed-a', {
        report: waiting,
        reportReadFrom: now - 3_000,
        nodes: fresh.nodes,
      });
      expect(await startAfter()).toBe(now - 3_000);
    });

    it('keeps the higher peak when a slower write of a lower one is still pending', async () => {
      const update = store.updatePlacementStep.bind(store);
      let release: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (...args) => {
        const patch = args[3] as { job?: { exportPeakBytes?: number } };
        if (patch.job?.exportPeakBytes === 30) {
          held = true;
          await pending;
        }
        return update(...args);
      });
      state = { bufferBytes: 30, disconnections: 4 };
      now += 5_000;
      const first = one.followRuns('seed-a');
      while (!held) await new Promise((resolve) => setImmediate(resolve));

      const report = listed('snapshotting');
      const second = one.followOnPoll('seed-a', {
        report: { ...report, jobViews: [{ ...report.jobViews[0], remainingReplBytes: 900 }] },
      });
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await Promise.all([first, second]);

      expect((await stored()).steps[0].job?.exportPeakBytes).toBe(900);
    });

    it('queues writes of one step in call order without blocking another', async () => {
      const order: string[] = [];
      let release: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (id, _index, _from, patch) => {
        const name = (patch as { job: { message: string } }).job.message;
        if (name === 'first') await pending;
        order.push(`${id}:${name}`);
        return null;
      });
      const write = (id: string, message: string) =>
        (one as any).writeStep(id, 0, ['running'], { job: { state: 'running', message } });

      const queued = [write('x', 'first'), write('x', 'second')];
      await write('y', 'other');
      release();
      await Promise.all(queued);

      expect(order).toEqual(['y:other', 'x:first', 'x:second']);
    });

    it('keeps a higher peak stored while a read was pending, and reads one at a time', async () => {
      const slow = deferred<typeof state>();
      const read = jest.fn(() => slow.promise);
      port.readExportState = read;
      now += 5_000;
      const first = one.followRuns('seed-a');
      while (read.mock.calls.length === 0) await turn();

      const report = listed('snapshotting');
      await one.followOnPoll('seed-a', {
        report: { ...report, jobViews: [{ ...report.jobViews[0], remainingReplBytes: 900 }] },
      });
      slow.resolve({ bufferBytes: 30, disconnections: 4 });
      await first;

      expect(read).toHaveBeenCalledTimes(1);
      expect((await stored()).steps[0].job?.exportPeakBytes).toBe(900);
    });

    it('sends nothing when stopped while the baseline is being read', async () => {
      store = new MemoryAdapter();
      await store.initialize();
      ids = 0;
      const fresh = new FakePort();
      fresh.plans.set('src', plan('src', ['t1']));
      const slow = deferred<typeof state>();
      const read = jest.fn(() => slow.promise);
      fresh.readExportState = read;
      const two = runner(fresh, 'instance-5:host-a');
      const running = two.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      while (read.mock.calls.length === 0) await turn();

      const stopping = two.stop();
      slow.resolve({ bufferBytes: 0, disconnections: 4 });
      const [answer] = await Promise.all([running, stopping]);

      expect(answer.status).toBe('refused');
      expect(fresh.sends).toEqual([]);
      // A start by hand that is refused drops the step it gave back.
      expect((await stored()).steps[0].state).toBe('cancelled');
    });

    it('stays open while neither the counter nor the limit can be read, then classifies', async () => {
      state = { bufferBytes: HARD / 2, disconnections: 4 };
      now += 5_000;
      await one.followRuns('seed-a');
      state = { bufferBytes: null, disconnections: null };
      const limit = port.readExportLimit!;
      port.readExportLimit = jest.fn(async () => null);
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');
      expect((await stored()).action.state).toBe('running');

      port.readExportLimit = limit;
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportOverrun?.evidence).toBe('peak');
    });

    it('takes no counter evidence from a read after the first one failed', async () => {
      const limit = port.readExportLimit!;
      port.readExportLimit = jest.fn(async () => null);
      state = null;
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');
      expect((await stored()).action.state).toBe('running');

      port.readExportLimit = limit;
      state = { bufferBytes: 100, disconnections: 9 };
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action).toMatchObject({ state: 'failed', message: LOST });
      expect(steps[0].job?.exportOverrun).toBeUndefined();
    });

    it('keeps the counter as first read after the failure when the check is retried', async () => {
      const update = store.updatePlacementStep.bind(store);
      let failures = 1;
      jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (...args) => {
        const patch = args[3] as { job?: { exportChecked?: boolean } };
        if (patch.job?.exportChecked && failures-- > 0) throw new Error('disk full');
        return update(...args);
      });
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');
      expect((await stored()).action.state).toBe('running');

      state = { bufferBytes: 100, disconnections: 9 };
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action).toMatchObject({ state: 'failed', message: LOST });
      expect(steps[0].job).toMatchObject({ exportDisconnectsAfter: 4, exportChecked: true });
      expect(steps[0].job?.exportOverrun).toBeUndefined();
    });

    it('reads the limit again on a counter rise, keeping the first counter sample', async () => {
      const limit = port.readExportLimit!;
      port.readExportLimit = jest.fn(async () => null);
      state = { bufferBytes: 100, disconnections: 5 };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');
      expect((await stored()).action.state).toBe('running');
      expect((await stored()).steps[0].job).toMatchObject({ exportDisconnectsAfter: 5 });

      // An unrelated disconnect after the first sample is not used.
      port.readExportLimit = limit;
      state = { bufferBytes: 100, disconnections: 9 };
      now += 5_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job).toMatchObject({ exportDisconnectsAfter: 5 });
      // A 100-byte peak does not back the rise against a limit that was read.
      expect(steps[0].job?.exportOverrun?.evidence).toBe('unconfirmed');
      expect(steps[0].job?.exportOverrun?.hardBytes).not.toBeNull();
    });

    it('leaves a counter rise unconfirmed when the limit stays unreadable for the retry window', async () => {
      port.readExportLimit = jest.fn(async () => null);
      state = { bufferBytes: 100, disconnections: 5 };
      port.report = lost();
      now += 5_000;
      await one.followRuns('seed-a');
      expect((await stored()).action.state).toBe('running');

      now += 2 * 60_000;
      await one.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action.state).toBe('failed');
      expect(steps[0].job?.exportOverrun).toMatchObject({
        evidence: 'unconfirmed',
        hardBytes: null,
      });
      expect(action.message).toContain('client-output-buffer-limit could not be read');
    });

    it('refuses a run whose first step the gate holds as export_buffer, before storing or sending anything', async () => {
      store = new MemoryAdapter();
      await store.initialize();
      ids = 0;
      const fresh = new FakePort();
      fresh.plans.set('src', plan('src', ['t1']));
      const three = runner(fresh, 'instance-4:host-a');
      const held = {
        kind: 'export_buffer' as const,
        scope: 'source' as const,
        detail: 'Moving 10 slots would pass the hard limit.',
      };
      const gate = jest.fn(async (_action: PlacementAction, step: PlacementStep) =>
        step.bytesEstimated > 1000
          ? { allowed: false, blockers: [held], warnings: [] }
          : { allowed: true, blockers: [], warnings: [] },
      );
      three.setGate(gate);

      const answer = await three.run('seed-a', 'src', confirmed(), ACTOR, POLICY);

      expect(answer).toMatchObject({ status: 'blocked', blockedBy: 'gate', blockers: [held] });
      expect(gate).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'spread', modeAtCreation: 'approve' }),
        expect.objectContaining({ index: 0, bytesEstimated: 5000 }),
        undefined,
      );
      expect(fresh.sends).toEqual([]);
      expect((await store.listPlacementActions('seed', { limit: 10 })).items).toEqual([]);
    });

    it('starts a run whose first step the gate allows', async () => {
      store = new MemoryAdapter();
      await store.initialize();
      ids = 0;
      const fresh = new FakePort();
      fresh.plans.set('src', plan('src', ['t1']));
      const three = runner(fresh, 'instance-4:host-a');
      const gate = jest.fn(async () => ({ allowed: true, blockers: [], warnings: [] }));
      three.setGate(gate);

      const answer = await three.run('seed-a', 'src', confirmed(), ACTOR, POLICY);

      expect(answer.status).toBe('started');
      expect(fresh.sends).toHaveLength(1);
      expect(gate).toHaveBeenCalled();
    });

    it('changes nothing and throws nothing on a port without the reads', async () => {
      store = new MemoryAdapter();
      await store.initialize();
      ids = 0;
      const bare = new FakePort();
      bare.plans.set('src', plan('src', ['t1']));
      const two = runner(bare, 'instance-2:host-a');
      await two.run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      bare.report = listed('snapshotting');
      now += 5_000;
      await two.followRuns('seed-a');
      bare.report = lost();
      now += 5_000;
      await two.followRuns('seed-a');

      const { action, steps } = await stored();
      expect(action).toMatchObject({ state: 'failed', message: LOST });
      expect(steps[0].job?.exportPeakBytes).toBeUndefined();
      expect(warnings).toEqual([]);
    });

    it('survives a failed read of the buffer', async () => {
      port.readExportState = jest.fn(async () => {
        throw new Error('INFO timed out');
      });
      now += 5_000;
      await one.followRuns('seed-a');

      expect((await stored()).steps[0].state).toBe('running');
    });
  });

  describe('history', () => {
    // One step per run, each on nodes of its own, so no run waits for another.
    const startOn = async (
      on: PlacementRunner,
      source: string,
      target: string,
      connectionId = 'seed-a',
    ) => {
      port.plans.set(source, plan(source, [target]));
      const result = await on.run(connectionId, source, confirmed(source), ACTOR, POLICY);
      expect(result.status).toBe('started');
    };
    const sources = async (on: PlacementRunner, since: number, limit?: number) =>
      (await on.historyRuns('seed-a', { since, limit })).map((view) => view.sourceShardId);

    beforeEach(() => {
      port.nodes = [...port.nodes, node('src2', [[800, 900]]), node('src3', [[1000, 1100]])];
    });

    afterEach(() => jest.restoreAllMocks());

    it('lists a run with its outcome after the live list dropped it', async () => {
      // The store stamps the end of an action with the wall clock.
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const one = runner();
      await startOn(one, 'src', 't1');
      port.nodes = port.nodes.map((each) =>
        each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
      );
      now += 10_000;
      await one.followRuns('seed-a');
      now += 10 * MINUTE;
      await one.tick();
      // The move is judged after its verification window, which also ends the action.
      now += 120 * MINUTE;
      await one.tick();
      await one.followRuns('seed-a');
      expect((await store.getPlacementAction('action-1'))?.action.endedAt).not.toBeNull();
      now += 61 * MINUTE;

      expect(await one.followRuns('seed-a')).toEqual([]);
      for (const each of [one, runner()]) {
        expect(await each.historyRuns('seed-b', { since: START - MINUTE })).toEqual([
          expect.objectContaining({
            sourceShardId: 'src',
            state: 'succeeded',
            startedBy: expect.objectContaining({ email: 'ops@example.com' }),
            outcomeUnavailable: true,
          }),
        ]);
      }
    });

    it('leaves out runs started before since', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      now += 60 * MINUTE;
      await startOn(one, 'src2', 't2');

      expect(await sources(one, START + MINUTE)).toEqual(['src2']);
      expect(await sources(one, now)).toEqual(['src2']);
      expect(await sources(one, now + 1)).toEqual([]);
    });

    it('keeps a run that was approved before since and started after it', async () => {
      const create = store.createPlacementAction.bind(store);
      jest.spyOn(store, 'createPlacementAction').mockImplementationOnce(async (...args) => {
        const created = await create(...args);
        now += 30_000;
        return created;
      });
      const one = runner();
      await startOn(one, 'src', 't1');

      expect(await sources(one, START + 1_000)).toEqual(['src']);
    });

    it('lists the newest runs first, at most the limit', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      now += MINUTE;
      await startOn(one, 'src2', 't2');
      now += MINUTE;
      await startOn(one, 'src3', 't3');

      expect(await sources(one, START)).toEqual(['src3', 'src2', 'src']);
      expect(await sources(one, START, 2)).toEqual(['src3', 'src2']);
      expect(await sources(one, START, 0)).toEqual(['src3']);
    });

    it('returns 50 runs by default and never more than 200', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      const stored = (await store.getPlacementAction('action-1'))!;
      jest.spyOn(store, 'listPlacementActions').mockResolvedValue({
        items: Array.from({ length: 250 }, (_, index) => ({
          ...stored.action,
          id: `listed-${index}`,
        })),
        nextCursor: null,
      });
      jest.spyOn(store, 'getPlacementAction').mockResolvedValue(stored);

      expect(await sources(one, START)).toHaveLength(50);
      expect(await sources(one, START, 10_000)).toHaveLength(200);
    });

    it('reads further pages past actions it leaves out', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      const stored = (await store.getPlacementAction('action-1'))!;
      const list = jest
        .spyOn(store, 'listPlacementActions')
        .mockResolvedValueOnce({
          items: [{ ...stored.action, id: 'never-started', startedAt: null }],
          nextCursor: 'next',
        })
        .mockResolvedValueOnce({ items: [stored.action], nextCursor: null });

      expect(await sources(one, START)).toEqual(['src']);
      expect(list).toHaveBeenLastCalledWith('seed', expect.objectContaining({ cursor: 'next' }));
    });

    it('leaves out an action that never started', async () => {
      jest
        .spyOn(store, 'transitionPlacementAction')
        .mockImplementationOnce(() => new Promise(() => undefined));
      void runner().run('seed-a', 'src', confirmed(), ACTOR, POLICY);
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      now += PLACEMENT_APPROVED_START_MS;
      const other = runner(new FakePort());
      await other.tick();

      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('expired');
      expect(await sources(other, START - MINUTE)).toEqual([]);
    });

    it('lists only the runs of the asked cluster', async () => {
      const one = runner();
      await startOn(one, 'src', 't1', 'other-conn');

      expect(await sources(one, START)).toEqual([]);
      expect(await one.historyRuns('other-conn', { since: START })).toHaveLength(1);
    });

    it('keeps a proposal stored long before since that was approved and started after it', async () => {
      // A proposal in Approve waits up to 30 minutes for a person, keeping its createdAt.
      const create = store.createPlacementAction.bind(store);
      jest.spyOn(store, 'createPlacementAction').mockImplementationOnce(async (...args) => {
        const created = await create(...args);
        now += 20 * MINUTE;
        return created;
      });
      const one = runner();
      await startOn(one, 'src', 't1');

      expect(await sources(one, START + 10 * MINUTE)).toEqual(['src']);
    });

    it('lists only started actions, from a day before since', async () => {
      const one = runner();
      const list = jest.spyOn(store, 'listPlacementActions');

      await sources(one, START);

      expect(list).toHaveBeenCalledWith(
        'seed',
        expect.objectContaining({ startedOnly: true, from: START - 24 * 60 * MINUTE }),
      );
    });

    it('reads every page it needs, past ten', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      const stored = (await store.getPlacementAction('action-1'))!;
      const pages = 15;
      jest.spyOn(store, 'listPlacementActions').mockImplementation(async (_seed, params) => {
        const index = params.cursor === undefined ? 0 : Number(params.cursor);
        return {
          items: [
            {
              ...stored.action,
              id: `listed-${index}`,
              createdAt: START - index * MINUTE,
              startedAt: START - index * MINUTE,
            },
          ],
          nextCursor: index + 1 < pages ? String(index + 1) : null,
        };
      });
      jest.spyOn(store, 'getPlacementAction').mockResolvedValue(stored);

      expect(await sources(one, START - 60 * MINUTE)).toHaveLength(pages);
    });

    it('stops reading once no older page can hold a newer run', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      const stored = (await store.getPlacementAction('action-1'))!;
      const list = jest.spyOn(store, 'listPlacementActions').mockResolvedValueOnce({
        items: [
          { ...stored.action, id: 'newest', createdAt: START, startedAt: START },
          { ...stored.action, id: 'old', createdAt: START - 2 * 24 * 60 * MINUTE, startedAt: null },
        ],
        nextCursor: 'next',
      });
      jest.spyOn(store, 'getPlacementAction').mockResolvedValue(stored);

      expect(await sources(one, 0, 1)).toHaveLength(1);
      expect(list).toHaveBeenCalledTimes(1);
    });

    it('orders by start, not by when the action was stored', async () => {
      const one = runner();
      await startOn(one, 'src', 't1');
      const stored = (await store.getPlacementAction('action-1'))!;
      jest.spyOn(store, 'listPlacementActions').mockResolvedValue({
        items: [
          {
            ...stored.action,
            id: 'stored-late',
            sourceShardId: 'early',
            createdAt: START,
            startedAt: START,
          },
          {
            ...stored.action,
            id: 'stored-early',
            sourceShardId: 'late',
            createdAt: START - 20 * MINUTE,
            startedAt: START + MINUTE,
          },
        ],
        nextCursor: null,
      });
      jest
        .spyOn(store, 'getPlacementAction')
        .mockImplementation(async (id) => ({ ...stored, action: { ...stored.action, id } }));
      jest
        .spyOn(
          one as unknown as { settledRollback: (a: PlacementAction) => unknown },
          'settledRollback',
        )
        .mockImplementation(async (action) => ({ action, rollback: null }));

      expect(await sources(one, START, 1)).toEqual(['late']);
    });

    it('shows a move rolled back by hand with its rollback', async () => {
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const one = runner();
      await startOn(one, 'src', 't1');
      const original = (await store.getPlacementAction('action-1'))!;
      await store.transitionPlacementAction('action-1', ['running'], {
        state: 'succeeded',
        endedAt: now,
      });
      await store.createPlacementAction(
        {
          ...original.action,
          id: 'action-9',
          kind: 'rollback',
          rollbackOf: 'action-1',
          state: 'rolled_back',
          approvedBy: { ...original.action.approvedBy!, source: 'ui' },
          startedAt: now,
          endedAt: now,
        },
        [],
      );
      await store.transitionPlacementAction('action-1', ['succeeded'], {
        state: 'succeeded',
        rolledBackBy: 'action-9',
      });

      const [run] = await one.historyRuns('seed-a', { since: START - MINUTE });

      // The original stays succeeded with only rolledBackBy set; the rollback is read through it.
      expect((await store.getPlacementAction('action-1'))?.action.state).toBe('succeeded');
      expect(run).toMatchObject({ sourceShardId: 'src', rollback: 'done' });
    });
  });
});
