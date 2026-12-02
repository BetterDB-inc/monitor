import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementStep,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import type { RunReport } from '../../anomaly-detection/slot-rebalance-run';
import {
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
  async placementActionStarted(_connectionId: string, action: PlacementAction) {
    return `event-${action.id}`;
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
  placementActionStopped(action: PlacementAction, steps: readonly PlacementStep[]) {
    this.stopped.push({
      state: action.state,
      message: action.message,
      steps: [...steps]
        .sort((a, b) => a.index - b.index)
        .map((step): [string, PlacementStep['state']] => [step.targetNodeId, step.state]),
    });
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
        message: 'Cancelled.',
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
    now += 10 * MINUTE;
    await one.tick();

    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('succeeded');
    expect(port.ended).toEqual(['succeeded']);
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

  it('still ends the action when the report throws, and logs it', async () => {
    port.placementActionStopped = () => {
      throw new Error('dispatcher down');
    };
    const one = runner();
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);

    await one.connectionRemoved('seed');

    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(warnings).toContain(
      'Could not report the end of placement action action-1: dispatcher down',
    );
  });

  it('works with a port that has nothing to report', async () => {
    const bare: Partial<Port> = new Port();
    bare.placementActionStopped = undefined;
    const one = runner(bare as SlotMovePort);
    await one.run('seed-a', 'src', moves(), ACTOR, POLICY);

    await one.connectionRemoved('seed');

    expect((await store.getPlacementAction('action-1'))?.action.state).toBe('failed');
    expect(warnings).toEqual([]);
  });
});
