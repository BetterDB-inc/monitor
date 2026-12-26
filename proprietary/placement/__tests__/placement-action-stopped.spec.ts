import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementStep,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import type { RunReport } from '../../anomaly-detection/slot-rebalance-run';
import {
  PLACEMENT_CANCELLED,
  PlacementRunner,
  type SlotMoveCall,
  type SlotMoveNode,
  type SlotMovePort,
} from '../placement-runner';
import { PLACEMENT_STEP_PAUSE_MS } from '../placement-steps';

const START = Date.UTC(2026, 11, 2, 12, 0);
const MINUTE = 60_000;
const ACTOR = { userId: 'u1', email: 'ops@example.com', via: 'session' as const, tokenId: null };
const POLICY = { mode: 'approve' as const, settings: defaultPlacementSettings(), version: 1 };

const plan = (targets = ['t1', 't2']): RebalancePlan => ({
  kind: 'plan',
  action: 'spread',
  effect: 'resolves',
  sourceShardId: 'src',
  moves: targets.map((target, index) => ({
    targetShardId: target,
    targetAddr: `${target}:6379`,
    ranges: [[index * 10, index * 10 + 9]] as Array<[number, number]>,
    slotCount: 10,
    keyCount: 100,
    cpuUsecPerSecond: 1000,
    shareOfShard: 0.1,
  })),
  pinnedSlots: [],
  projection: [
    {
      shardId: 'src',
      nodeAddr: 'src:6379',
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

const slotNode = (id: string, slots: number[][]): SlotMoveNode => ({
  id,
  address: `${id}:6379`,
  role: 'master',
  state: 'healthy',
  slots,
});

interface Stopped {
  state: PlacementAction['state'];
  message: string | null;
  steps: Array<[string, PlacementStep['state']]>;
}
const stoppedOf = (
  action: PlacementAction,
  steps: readonly PlacementStep[],
): Stopped => ({
  state: action.state,
  message: action.message,
  steps: [...steps]
    .sort((a, b) => a.index - b.index)
    .map((step): [string, PlacementStep['state']] => [step.targetNodeId, step.state]),
});

class Port implements SlotMovePort {
  plan = plan();
  nodes: SlotMoveNode[] = [
    slotNode('src', [[0, 100]]),
    slotNode('t1', [[200, 300]]),
    slotNode('t2', [[400, 500]]),
  ];
  report: RunReport = { jobViews: [], finishedJobs: [], failed: [] };
  reply: () => Promise<SlotMoveCall> = async () => ({ status: 'sent' });
  sends: string[] = [];
  stopped: Stopped[] = [];
  ended: string[] = [];
  outcomes: string[] = [];
  started: string | null = 'event';
  // The saved placement_action events, as the storage every monitor reads holds them.
  constructor(readonly saved = new Set<string>()) {}
  savedRead: () => Promise<void> = async () => {};

  seedOf(connectionId: string) {
    return connectionId.startsWith('seed') ? 'seed' : connectionId;
  }
  knows() {
    return true;
  }
  async prepareSlotMove() {
    return {
      status: 'ready' as const,
      plan: this.plan,
      nodes: this.nodes,
      jobsBefore: [],
      bytesPerKey: 50 as number | null,
    };
  }
  async readSlotMoves() {
    return { report: this.report, nodes: this.nodes };
  }
  async sendMigrateSlots(
    _connectionId: string,
    _source: SlotMoveNode,
    sent: { targetNodeId: string },
  ): Promise<SlotMoveCall> {
    this.sends.push(sent.targetNodeId);
    return this.reply();
  }
  async cancelSlotMigrations(): Promise<SlotMoveCall> {
    return { status: 'sent' };
  }
  refusePlan() {}
  cancelBlocker() {
    return null;
  }
  slotMoveStarted() {}
  slotMoveEnded() {}
  sampleOf() {
    return null;
  }
  slotCpuOf() {
    return null;
  }
  async placementActionStarted(_connectionId: string, action: PlacementAction) {
    if (this.started === null) return null;
    this.saved.add(action.id);
    return `${this.started}-${action.id}`;
  }
  async placementStartSaved(action: PlacementAction) {
    await this.savedRead();
    return this.saved.has(action.id);
  }
  async placementActionEnded(action: PlacementAction) {
    this.ended.push(action.state);
  }
  // Answer the move guard's calls too (a steady 1 ms PING), so a runner that
  // guards each step against latency runs these tests unchanged.
  async pingNode(): Promise<number | null | 'unlisted'> {
    return 1;
  }
  keepPingClients() {}
  async placementGuardTripped() {}
  async placementActionOutcome(
    action: PlacementAction,
    _rollback?: PlacementAction,
    stoppedSteps?: readonly PlacementStep[],
  ) {
    this.outcomes.push(action.state);
    if (stoppedSteps) this.stopped.push(stoppedOf(action, stoppedSteps));
  }
}
describe('placement.action.stopped from the runner', () => {
  let store: MemoryAdapter;
  let port: Port;
  let now: number;
  let warnings: string[];

  const runner = (on: SlotMovePort = port) => {
    const made = new PlacementRunner({
      store,
      port: on,
      now: () => now,
      newId: () => 'action-1',
      warn: (message) => warnings.push(message),
    });
    made.setGate(async () => ({ allowed: true, blockers: [], warnings: [] }));
    return made;
  };
  const moves = () =>
    port.plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges }));

  const land = (target: string, ranges: number[][]) => {
    port.report = { jobViews: [], finishedJobs: [], failed: [] };
    port.nodes = port.nodes.map((each) =>
      each.id === target ? { ...each, slots: [...each.slots, ...ranges] } : each,
    );
  };

  // Runs the first step to the end, then sends the second one.
  const secondStepSent = async (one: PlacementRunner) => {
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);
    land('t1', [[0, 9]]);
    now += 10_000;
    await one.followRuns('seed-a');
    now += PLACEMENT_STEP_PAUSE_MS;
    await one.tick();
  };

  beforeEach(async () => {
    store = new MemoryAdapter();
    await store.initialize();
    port = new Port();
    now = START;
    warnings = [];
  });

  it('reports a move whose second step the server refused, with the first step done', async () => {
    const one = runner();
    port.reply = async () => ({ status: 'sent' });
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);
    land('t1', [[0, 9]]);
    now += 10_000;
    await one.followRuns('seed-a');
    port.reply = async () => ({ status: 'reply_error', message: 'ERR Target node is busy' });
    now += PLACEMENT_STEP_PAUSE_MS;
    await one.tick();

    expect(port.sends).toEqual(['t1', 't2']);
    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'ERR Target node is busy',
        steps: [
          ['t1', 'done'],
          ['t2', 'failed'],
        ],
      },
    ]);
  });

  it('reports a move whose running step failed on the server', async () => {
    const one = runner();
    await secondStepSent(one);
    port.report = {
      jobViews: [],
      finishedJobs: [],
      failed: [
        {
          jobName: 'job-2',
          message: 'target refused',
          sourceNodeId: 'src',
          targetNodeId: 't2',
          slotRange: '10-19',
        },
      ],
    };
    now += 10_000;
    await one.followRuns('seed-a');

    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'target refused',
        steps: [
          ['t1', 'done'],
          ['t2', 'failed'],
        ],
      },
    ]);
  });

  it('reports a move an admin cancelled while its second step ran', async () => {
    const one = runner();
    await secondStepSent(one);

    await one.cancelSource('seed-a', 'src', ACTOR);
    land('t2', []);
    now += 10_000;
    await one.followRuns('seed-a');

    expect(port.stopped).toEqual([
      {
        state: 'aborted',
        message: PLACEMENT_CANCELLED,
        steps: [
          ['t1', 'done'],
          ['t2', 'cancelled'],
        ],
      },
    ]);
  });

  it('reports the open move of a connection that is removed', async () => {
    const one = runner();
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);

    await one.connectionRemoved('seed');

    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'The connection was removed while this action was open.',
        steps: [
          ['t1', 'running'],
          ['t2', 'cancelled'],
        ],
      },
    ]);
  });

  it('reports nothing for a move whose first step the server refused, as nothing started', async () => {
    port.reply = async () => ({ status: 'reply_error', message: 'NOPERM' });

    const result = await runner().run('seed-a', 'src', moves(), ACTOR, POLICY);

    expect(result.status).toBe('refused');
    expect(port.ended).toEqual(['failed']);
    expect(port.stopped).toEqual([]);
  });

  it('reports nothing for a move that finished every step', async () => {
    const one = runner();
    await secondStepSent(one);
    land('t2', [[10, 19]]);
    now += 10_000;
    await one.followRuns('seed-a');
    now += 70 * MINUTE;
    await one.tick();
    // This fake reads no node CPU, so the verdict is inconclusive: verified, not stopped.
    const state = (await store.getPlacementAction('action-1'))?.action.state;
    expect(state).toBe('inconclusive');
    expect(port.outcomes).toEqual([state]);
    expect(port.stopped).toEqual([]);
  });

  it('reports a move once when two monitors on one store follow it to its failure', async () => {
    const one = runner();
    await secondStepSent(one);
    const other = new Port();
    other.nodes = port.nodes;
    const two = runner(other);
    await two.followRuns('seed-a');
    const failed: RunReport = {
      jobViews: [],
      finishedJobs: [],
      failed: [
        {
          jobName: 'job-2',
          message: 'target refused',
          sourceNodeId: 'src',
          targetNodeId: 't2',
          slotRange: '10-19',
        },
      ],
    };
    port.report = failed;
    other.report = failed;
    now += 10_000;

    await Promise.all([one.followRuns('seed-a'), two.followRuns('seed-a')]);

    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(port.stopped.length + other.stopped.length).toBe(1);
  });

  it('still ends the action when the outcome report throws, and logs it', async () => {
    port.placementActionOutcome = async () => {
      throw new Error('dispatcher down');
    };
    const one = runner();
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);
    await one.connectionRemoved('seed');
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(warnings).toContain(
      'Could not announce the end of placement action action-1: dispatcher down',
    );
  });
  it('passes no steps when the start event was never raised, so no stopped pairs a missing started', async () => {
    port.started = null;
    const one = runner();
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);
    await one.connectionRemoved('seed');
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(port.outcomes).toEqual(['failed']);
    expect(port.stopped).toEqual([]);
  });
  it('reports a move whose first step stayed in sending after its running write failed', async () => {
    const update = store.updatePlacementStep.bind(store);
    let failOnce = true;
    jest.spyOn(store, 'updatePlacementStep').mockImplementation(async (...args) => {
      const [, , from, patch] = args;
      if (failOnce && from?.includes('sending') && patch.state === 'running') {
        failOnce = false;
        throw new Error('store down');
      }
      return update(...args);
    });
    const one = runner();
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);
    const read = await store.getPlacementAction('action-1');
    expect(read?.steps.find((step) => step.index === 0)).toMatchObject({
      state: 'sending',
      startedAt: null,
    });
    expect(read?.action.anomalyEventIds).toEqual(['event-action-1']);
    await one.connectionRemoved('seed');
    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'The connection was removed while this action was open.',
        steps: [
          ['t1', 'sending'],
          ['t2', 'cancelled'],
        ],
      },
    ]);
  });
  it('passes the steps of a verifying move whose connection is removed, for the port to skip', async () => {
    const one = runner();
    await secondStepSent(one);
    land('t2', [[10, 19]]);
    now += 10_000;
    await one.followRuns('seed-a');
    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('verifying');
    await one.connectionRemoved('seed');
    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'The connection was removed while this action was open.',
        steps: [
          ['t1', 'done'],
          ['t2', 'done'],
        ],
      },
    ]);
  });
  it('reports from a monitor that never saw the start id, after the monitor that raised it restarted', async () => {
    const transition = store.transitionPlacementAction.bind(store);
    let failOnce = true;
    jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
      const [, , patch] = args;
      if (failOnce && patch.anomalyEventIds !== undefined) {
        failOnce = false;
        throw new Error('store down');
      }
      return transition(...args);
    });
    await runner().run('seed-a', 'src', moves(), ACTOR, POLICY);
    expect((await store.getPlacementAction('action-1'))?.action.anomalyEventIds).toEqual([]);

    // The monitor that raised the start restarts: its held id is gone. Another
    // monitor on the same storage follows step 1 to done and sends step 2, which
    // the server refuses.
    const other = new Port(port.saved);
    other.nodes = port.nodes;
    const two = runner(other);
    land('t1', [[0, 9]]);
    other.nodes = port.nodes;
    now += 10_000;
    await two.followRuns('seed-a');
    other.reply = async () => ({ status: 'reply_error', message: 'ERR Target node is busy' });
    now += PLACEMENT_STEP_PAUSE_MS;
    await two.tick();

    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(port.stopped).toEqual([]);
    expect(other.stopped).toEqual([
      {
        state: 'failed',
        message: 'ERR Target node is busy',
        steps: [
          ['t1', 'done'],
          ['t2', 'failed'],
        ],
      },
    ]);
  });
  it('counts a sent step as the start when the start event cannot be read', async () => {
    const transition = store.transitionPlacementAction.bind(store);
    let failOnce = true;
    jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
      const [, , patch] = args;
      if (failOnce && patch.anomalyEventIds !== undefined) {
        failOnce = false;
        throw new Error('store down');
      }
      return transition(...args);
    });
    await runner().run('seed-a', 'src', moves(), ACTOR, POLICY);
    const other = new Port(port.saved);
    other.savedRead = async () => {
      throw new Error('storage down');
    };
    await runner(other).connectionRemoved('seed');
    expect(other.stopped).toHaveLength(1);
    expect(warnings).toContain(
      'Could not read the start event of placement action action-1: storage down',
    );
  });
  it('reports the steps as stored with the end, when another monitor finished a step just before it', async () => {
    const one = runner();
    await secondStepSent(one);
    const transition = store.transitionPlacementAction.bind(store);
    jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
      const [id, , patch] = args;
      if (patch.state === 'failed') {
        // Another monitor records the running step done between this runner's read
        // of the steps and its write that ends the action.
        await store.updatePlacementStep(id, 1, ['running'], {
          state: 'done',
          job: { state: 'succeeded' },
          endedAt: now,
        });
      }
      return transition(...args);
    });

    await one.connectionRemoved('seed');

    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'The connection was removed while this action was open.',
        steps: [
          ['t1', 'done'],
          ['t2', 'done'],
        ],
      },
    ]);
  });
  it('reports the steps the end committed with, though reads fail after the end', async () => {
    const one = runner();
    await secondStepSent(one);
    const transition = store.transitionPlacementAction.bind(store);
    const read = store.getPlacementAction.bind(store);
    let ended = false;
    jest.spyOn(store, 'getPlacementAction').mockImplementation(async (id) => {
      if (ended) throw new Error('store down');
      return read(id);
    });
    jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
      const written = await transition(...args);
      if (written?.state === 'failed') ended = true;
      return written;
    });

    await one.connectionRemoved('seed');

    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'The connection was removed while this action was open.',
        steps: [
          ['t1', 'done'],
          ['t2', 'running'],
        ],
      },
    ]);
  });
  it('reports a step as the end left it when a follow in flight writes it after the end', async () => {
    const one = runner();
    await secondStepSent(one);
    const transition = store.transitionPlacementAction.bind(store);
    jest.spyOn(store, 'transitionPlacementAction').mockImplementation(async (...args) => {
      const written = await transition(...args);
      if (written?.state === 'failed') {
        await store.updatePlacementStep(written.id, 1, ['running'], {
          state: 'done',
          job: { state: 'succeeded' },
          endedAt: now,
        });
      }
      return written;
    });

    await one.connectionRemoved('seed');

    expect(port.stopped).toEqual([
      {
        state: 'failed',
        message: 'The connection was removed while this action was open.',
        steps: [
          ['t1', 'done'],
          ['t2', 'running'],
        ],
      },
    ]);
  });
  it('sends a stopped once when one monitor ends the action while another raises its start', async () => {
    const one = runner();
    await secondStepSent(one);
    const other = new Port(port.saved);
    other.nodes = port.nodes;
    await runner(other).connectionRemoved('seed');
    await one.tick();
    await one.connectionRemoved('seed');
    expect(port.stopped.length + other.stopped.length).toBe(1);
  });
});
