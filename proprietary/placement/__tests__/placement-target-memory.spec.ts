import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementStep,
} from '@betterdb/shared';
import { InfoParser } from '@app/database/parsers/info.parser';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import type { RunReport } from '../../anomaly-detection/slot-rebalance-run';
import {
  PlacementEpochs,
  memoryOf,
  readPlacementGateFacts,
  type PlacementFactsPort,
  type PlacementNodeFacts,
} from '../placement-facts';
import {
  PLACEMENT_TARGET_MEMORY_SHARE,
  placementGate,
  type PlacementGateFacts,
  type PlacementGateNode,
  type PlacementNodeMemory,
} from '../placement-gate';
import {
  PlacementRunner,
  type SlotMoveCall,
  type SlotMoveNode,
  type SlotMovePort,
} from '../placement-runner';
import { PLACEMENT_STEP_PAUSE_MS } from '../placement-steps';

const NOW = Date.UTC(2026, 11, 2, 12, 0);
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const infoText = (used: number, max: number) =>
  `# Persistence\r\nrdb_bgsave_in_progress:0\r\naof_rewrite_in_progress:0\r\n` +
  `# Replication\r\nrole:master\r\nconnected_slaves:0\r\n` +
  `# Memory\r\nused_memory:${used}\r\nused_memory_human:${Math.round(used / MIB)}M\r\n` +
  `maxmemory:${max}\r\nmaxmemory_policy:allkeys-lru\r\n`;

const parsed = (raw: string) =>
  InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>;

describe('memoryOf', () => {
  it('reads used_memory and maxmemory from the INFO the gate already asks for', () => {
    expect(memoryOf(parsed(infoText(3 * GIB, 4 * GIB)).memory)).toEqual({
      usedBytes: 3 * GIB,
      maxBytes: 4 * GIB,
    });
  });

  it('keeps maxmemory 0, which means the node has no limit', () => {
    expect(memoryOf(parsed(infoText(GIB, 0)).memory)).toEqual({ usedBytes: GIB, maxBytes: 0 });
  });

  it('returns null when the section or a field is missing or not a number', () => {
    expect(memoryOf(undefined)).toBeNull();
    expect(memoryOf({ used_memory: '10' })).toBeNull();
    expect(memoryOf({ used_memory: 'many', maxmemory: '10' })).toBeNull();
  });
});

function gateNode(id: string, shardId: string, port: number): PlacementGateNode {
  return {
    id,
    address: `10.0.0.${port}:7000`,
    role: id === shardId ? 'master' : 'replica',
    state: 'healthy',
    shardId,
    collected: true,
    epochChanged: false,
  };
}

function facts(
  memory: Record<string, PlacementNodeMemory | null> | undefined,
  change: Partial<PlacementGateFacts> = {},
): PlacementGateFacts {
  const nodes = [
    gateNode('s1', 's1', 1),
    gateNode('s2', 's1', 2),
    gateNode('t1', 't1', 3),
    gateNode('t2', 't1', 4),
    gateNode('u1', 'u1', 5),
  ];
  const each = <T>(value: T) => Object.fromEntries(nodes.map((n) => [n.id, value]));
  return {
    nodes,
    clusterStateOk: true,
    migrations: 'none',
    openEvents: [],
    incidents: [],
    incidentHistoryFrom: null,
    persistence: each({ forkRunning: false }),
    replication: { s1: { replicasInSync: true }, t1: { replicasInSync: true } },
    pingP50Ms: each(1),
    ...(memory === undefined ? {} : { memory }),
    budget: { jobsUsed: 0, bytesUsed: 0 },
    paused: false,
    supported: true,
    sourceShardId: 's1',
    targetShardIds: ['t1'],
    moveCount: 1,
    moveBytes: 512 * MIB,
    sourceTriggerFiredAt: NOW - 10 * 60_000,
    quarantinedShardIds: [],
    churnSlots: null,
    actionMoves: [],
    unreadable: [],
    ...change,
  };
}

const gate = (built: PlacementGateFacts, purpose: 'approve' | 'auto' | 'rollback' = 'approve') =>
  placementGate(built, defaultPlacementSettings(), NOW, purpose);

describe('placementGate target memory', () => {
  it('holds a step whose bytes would take the target primary past its maxmemory', () => {
    const result = gate(facts({ t1: { usedBytes: 3.75 * GIB, maxBytes: 4 * GIB } }));

    expect(result.allowed).toBe(false);
    expect(result.blockers).toEqual([
      {
        kind: 'target_memory',
        scope: 'target',
        nodeId: 't1',
        detail:
          '10.0.0.3:7000 would go past its maxmemory: 3840 MiB used and about 512 MiB moving in, over 4096 MiB.',
      },
    ]);
  });

  it('holds it in Auto as well as in Approve', () => {
    const full = facts({ t1: { usedBytes: 3.75 * GIB, maxBytes: 4 * GIB } });
    expect(gate(full, 'auto').blockers.map((each) => each.kind)).toEqual(['target_memory']);
  });

  it(`warns, without holding, above the planner's ${PLACEMENT_TARGET_MEMORY_SHARE * 100}% share`, () => {
    const result = gate(facts({ t1: { usedBytes: 3 * GIB, maxBytes: 4 * GIB } }));

    expect(result.allowed).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.warnings).toEqual([
      {
        kind: 'target_memory',
        scope: 'target',
        nodeId: 't1',
        detail:
          '10.0.0.3:7000 would be at 88% of its 4096 MiB maxmemory: 3072 MiB used and about 512 MiB moving in.',
      },
    ]);
  });

  it('says nothing while the target stays under the share', () => {
    expect(gate(facts({ t1: { usedBytes: 2 * GIB, maxBytes: 4 * GIB } }))).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });
  });

  it('says nothing for a target without a memory limit, or whose memory was not read', () => {
    const reads: Array<Record<string, PlacementNodeMemory | null> | undefined> = [
      { t1: { usedBytes: 64 * GIB, maxBytes: 0 } },
      { t1: null },
      {},
      undefined,
    ];
    for (const memory of reads) {
      expect(gate(facts(memory))).toEqual({ allowed: true, blockers: [], warnings: [] });
    }
  });

  it('reads the target primary only, not its replica or the source', () => {
    const result = gate(
      facts({
        s1: { usedBytes: 4 * GIB, maxBytes: 4 * GIB },
        t2: { usedBytes: 4 * GIB, maxBytes: 4 * GIB },
        t1: { usedBytes: GIB, maxBytes: 4 * GIB },
      }),
    );
    expect(result).toEqual({ allowed: true, blockers: [], warnings: [] });
  });

  it('counts no bytes for a whole plan, so only a target that is already full holds it', () => {
    // 3 GiB used plus 1.5 GiB would overflow, but a plan's bytes are not split per target.
    const plan = { targetShardIds: ['t1', 'u1'], moveCount: 2, moveBytes: 1.5 * GIB };

    expect(gate(facts({ t1: { usedBytes: 3 * GIB, maxBytes: 4 * GIB }, u1: null }, plan))).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });

    const full = gate(facts({ t1: { usedBytes: 4.1 * GIB, maxBytes: 4 * GIB } }, plan));
    expect(full.allowed).toBe(false);
    expect(full.blockers).toEqual([
      expect.objectContaining({
        kind: 'target_memory',
        nodeId: 't1',
        detail: '10.0.0.3:7000 would go past its maxmemory: 4198 MiB used, over 4096 MiB.',
      }),
    ]);
  });

  it('leaves a rollback alone, as it does the budget', () => {
    const result = gate(facts({ t1: { usedBytes: 3.9 * GIB, maxBytes: 4 * GIB } }), 'rollback');
    expect(result).toEqual({ allowed: true, blockers: [], warnings: [] });
  });
});

describe('a running slot move whose next target fills up', () => {
  const SETTINGS = defaultPlacementSettings();
  const POLICY = { mode: 'approve' as const, settings: SETTINGS, version: 1 };
  const ACTOR = { userId: 'u1', email: 'ops@example.com', via: 'session' as const, tokenId: null };
  // 100 keys per move at 50 bytes per key: each step copies about 5000 bytes.
  const STEP_BYTES = 5000;

  const plan: RebalancePlan = {
    kind: 'plan',
    action: 'spread',
    effect: 'resolves',
    sourceShardId: 'src',
    moves: ['t1', 't2'].map((target, index) => ({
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
  };

  const slotNode = (id: string, slots: number[][]): SlotMoveNode => ({
    id,
    address: `${id}:6379`,
    role: 'master',
    state: 'healthy',
    slots,
  });

  class Port implements SlotMovePort {
    nodes: SlotMoveNode[] = [
      slotNode('src', [[0, 100]]),
      slotNode('t1', [[200, 300]]),
      slotNode('t2', [[400, 500]]),
    ];
    report: RunReport = { jobViews: [], finishedJobs: [], failed: [] };
    sends: string[] = [];
    seedOf(connectionId: string) {
      return connectionId.startsWith('seed') ? 'seed' : connectionId;
    }
    knows() {
      return true;
    }
    async prepareSlotMove() {
      return {
        status: 'ready' as const,
        plan,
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
      return { status: 'sent' };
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
    async placementActionEnded() {}
    // Answer the move guard's calls too (a steady 1 ms PING), so a runner that
    // guards each step against latency runs these tests unchanged.
    async pingNode(): Promise<number | null | 'unlisted'> {
      return 1;
    }
    keepPingClients() {}
    async placementGuardTripped() {}
  }

  // The INFO each node answers, as the anomaly service reads it for the gate.
  let info: Record<string, string>;
  const factsPort: PlacementFactsPort = {
    placementOpenEvents: async () => [],
    placementIncidents: async () => ({ incidents: [], historyFrom: null }),
    readPlacementNodeFacts: async (_seedId, shardIds): Promise<PlacementNodeFacts> => {
      const nodes = ['src', 't1', 't2'].map((id) => ({
        id,
        address: `${id}:6379`,
        role: 'master' as const,
        state: 'healthy' as const,
        shardId: id,
        collected: true,
        configEpoch: 1,
      }));
      const read = nodes.filter((node) => shardIds.includes(node.shardId));
      const of = <T>(value: (id: string) => T) =>
        Object.fromEntries(read.map((node) => [node.id, value(node.id)]));
      return {
        nodes,
        clusterStateOk: true,
        migrations: 'none',
        persistence: of(() => ({ forkRunning: false })),
        replication: of(() => ({ replicasInSync: true })),
        pingP50Ms: of(() => 1),
        memory: of((id) => memoryOf(parsed(info[id]).memory)),
      };
    },
  };

  let now: number;
  let store: MemoryAdapter;
  let port: Port;
  let runner: PlacementRunner;
  const epochs = new PlacementEpochs();
  // Mirrors PlacementService's step gate: one move, this step's target and bytes.
  const stepGate = async (action: PlacementAction, step: PlacementStep) => {
    const read = await readPlacementGateFacts(
      factsPort,
      epochs,
      action.connectionId,
      {
        budget: { jobsUsed: 0, bytesUsed: 0 },
        paused: false,
        supported: true,
        sourceShardId: step.sourceNodeId,
        targetShardIds: [step.targetNodeId],
        moveCount: 1,
        moveBytes: step.bytesEstimated,
        sourceTriggerFiredAt: null,
        quarantinedShardIds: [],
        churnSlots: null,
        actionMoves: [],
      },
      now,
    );
    return placementGate(read, SETTINGS, now, 'approve');
  };

  beforeEach(async () => {
    store = new MemoryAdapter();
    await store.initialize();
    now = NOW;
    port = new Port();
    info = {
      src: infoText(1000, 0),
      t1: infoText(1000, 100_000),
      t2: infoText(1000, 100_000),
    };
    runner = new PlacementRunner({ store, port, now: () => now, newId: () => 'action-1' });
    runner.setGate(stepGate);
    const moves = plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges }));
    await runner.run('seed-a', 'src', moves, ACTOR, POLICY);
    // Step 1 lands on t1.
    port.nodes = port.nodes.map((each) =>
      each.id === 't1' ? { ...each, slots: [...each.slots, [0, 9]] } : each,
    );
    now += 10_000;
    await runner.followRuns('seed-a');
    now += PLACEMENT_STEP_PAUSE_MS;
  });

  const lastDecision = async () =>
    (await store.getPlacementAction('action-1'))?.action.gateDecisions.at(-1);

  it('does not send the next step while its bytes would overflow the target, and sends it once there is room', async () => {
    expect(port.sends).toEqual(['t1']);
    // t2 filled up since the plan was made: 96 000 of 100 000 bytes, and the step copies ~5000.
    info.t2 = infoText(96_000, 100_000);

    await runner.tick();

    expect(port.sends).toEqual(['t1']);
    expect(await lastDecision()).toMatchObject({
      stepIndex: 1,
      result: {
        allowed: false,
        blockers: [
          {
            kind: 'target_memory',
            scope: 'target',
            nodeId: 't2',
            detail: `t2:6379 would go past its maxmemory: 96000 bytes used and about ${STEP_BYTES} bytes moving in, over 100000 bytes.`,
          },
        ],
      },
    });
    expect((await store.getPlacementAction('action-1'))?.steps.map((step) => step.state)).toEqual([
      'done',
      'planned',
    ]);

    // Memory freed: 90 000 + 5000 is under maxmemory, above 80%, so it warns and sends.
    info.t2 = infoText(90_000, 100_000);
    now += 60_000;
    await runner.tick();

    expect(port.sends).toEqual(['t1', 't2']);
    expect(await lastDecision()).toMatchObject({
      stepIndex: 1,
      result: {
        allowed: true,
        warnings: [expect.objectContaining({ kind: 'target_memory', nodeId: 't2' })],
      },
    });
  });
});
