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
import { SYSTEM_APPROVER } from '../placement-actor';
import { PLACEMENT_STEP_PAUSE_MS, stepsOf } from '../placement-steps';

const NOW = Date.UTC(2026, 11, 2, 12, 0);
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const infoText = (used: number, max: number, policy = 'noeviction', notCounted = 0) =>
  `# Persistence\r\nrdb_bgsave_in_progress:0\r\naof_rewrite_in_progress:0\r\n` +
  `# Replication\r\nrole:master\r\nconnected_slaves:0\r\n` +
  `# Memory\r\nused_memory:${used}\r\nused_memory_human:${Math.round(used / MIB)}M\r\n` +
  `maxmemory:${max}\r\nmaxmemory_policy:${policy}\r\nmem_not_counted_for_evict:${notCounted}\r\n`;

const parsed = (raw: string) =>
  InfoParser.parse(raw) as Record<string, Record<string, string> | undefined>;

describe('memoryOf', () => {
  it('reads used_memory, maxmemory and the policy from the INFO the gate already asks for', () => {
    expect(memoryOf(parsed(infoText(3 * GIB, 4 * GIB)).memory)).toEqual({
      usedBytes: 3 * GIB,
      maxBytes: 4 * GIB,
      policy: 'noeviction',
    });
  });

  it('leaves out what Valkey leaves out of its own maxmemory check', () => {
    // 3.9 GiB used, 0.5 GiB of it replica output and AOF buffers during a full sync.
    expect(
      memoryOf(parsed(infoText(3.9 * GIB, 4 * GIB, 'noeviction', 0.5 * GIB)).memory)?.usedBytes,
    ).toBe(3.4 * GIB);
  });

  it('keeps maxmemory 0, which means the node has no limit', () => {
    expect(memoryOf(parsed(infoText(GIB, 0)).memory)).toMatchObject({
      usedBytes: GIB,
      maxBytes: 0,
    });
  });

  it('reads a reply without maxmemory_policy or mem_not_counted_for_evict', () => {
    expect(memoryOf({ used_memory: '10', maxmemory: '20' })).toEqual({
      usedBytes: 10,
      maxBytes: 20,
      policy: null,
    });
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

// Every node has no memory limit unless a test says otherwise.
const UNLIMITED: PlacementNodeMemory = { usedBytes: 0, maxBytes: 0, policy: 'noeviction' };

function facts(
  memory: Record<string, PlacementNodeMemory | null>,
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
    levelFirings: [],
    incidents: [],
    incidentHistoryFrom: null,
    persistence: each({ forkRunning: false }),
    replication: { s1: { replicasInSync: true }, t1: { replicasInSync: true } },
    pingP50Ms: each(1),
    memory: { ...each(UNLIMITED), ...memory },
    budget: { jobsUsed: 0, bytesUsed: 0 },
    paused: false,
    supported: true,
    sourceShardId: 's1',
    targetShardIds: ['t1'],
    moveCount: 1,
    moveBytes: 512 * MIB,
    incomingBytes: { t1: 512 * MIB },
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

const held = (usedBytes: number, policy?: string | null): PlacementNodeMemory => ({
  usedBytes,
  maxBytes: 4 * GIB,
  ...(policy === undefined ? {} : { policy }),
});

describe('placementGate target memory', () => {
  it('holds a step whose bytes would take the target primary past its maxmemory', () => {
    const result = gate(facts({ t1: held(3.75 * GIB, 'noeviction') }));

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
    const full = facts({ t1: held(3.75 * GIB, 'noeviction') });
    expect(gate(full, 'auto').blockers.map((each) => each.kind)).toEqual(['target_memory']);
  });

  it('holds it under a volatile policy, or one it could not read, which can refuse writes too', () => {
    for (const policy of ['volatile-lru', 'volatile-ttl', null, undefined]) {
      expect(gate(facts({ t1: held(3.75 * GIB, policy) })).blockers).toEqual([
        expect.objectContaining({ kind: 'target_memory', nodeId: 't1' }),
      ]);
    }
  });

  it('only warns under an allkeys policy, where the target makes room by evicting', () => {
    const result = gate(facts({ t1: held(3.9 * GIB, 'allkeys-lru') }));

    expect(result.allowed).toBe(true);
    expect(result.warnings).toEqual([
      {
        kind: 'target_memory',
        scope: 'target',
        nodeId: 't1',
        detail:
          '10.0.0.3:7000 would go past its maxmemory and evict keys under allkeys-lru: 3994 MiB used and about 512 MiB moving in, over 4096 MiB.',
      },
    ]);
  });

  it('says nothing under an allkeys policy while the step fits, as such a target runs near its limit', () => {
    expect(gate(facts({ t1: held(3.4 * GIB, 'allkeys-lfu') }))).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });
  });

  it(`warns, without holding, above the planner's ${PLACEMENT_TARGET_MEMORY_SHARE * 100}% share`, () => {
    const result = gate(facts({ t1: held(3 * GIB, 'noeviction') }));

    expect(result.allowed).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.warnings).toEqual([
      {
        kind: 'target_memory',
        scope: 'target',
        nodeId: 't1',
        detail:
          '10.0.0.3:7000 would be at 87% of its 4096 MiB maxmemory: 3072 MiB used and about 512 MiB moving in.',
      },
    ]);
  });

  it('rounds the share down, so a step that fits never reads as 100%', () => {
    // 99.6% after the move.
    const result = gate(
      facts({ t1: { usedBytes: 9_960 - 512, maxBytes: 10_000 } }, { incomingBytes: { t1: 512 } }),
    );
    expect(result.allowed).toBe(true);
    expect(result.warnings[0].detail).toContain('would be at 99% of');
  });

  it('says nothing while the target stays under the share', () => {
    expect(gate(facts({ t1: held(2 * GIB, 'noeviction') }))).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });
  });

  it('says nothing for a target without a memory limit', () => {
    expect(gate(facts({ t1: { usedBytes: 64 * GIB, maxBytes: 0 } }))).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });
  });

  it('holds the step as unknown when the target primary memory could not be read', () => {
    const missing = facts({}).memory;
    delete missing.t1;
    for (const memory of [facts({ t1: null }).memory, missing]) {
      const result = gate(facts({}, { memory }));
      expect(result.allowed).toBe(false);
      expect(result.blockers).toEqual([
        {
          kind: 'unknown',
          scope: 'target',
          nodeId: 't1',
          detail: 'Could not read INFO memory on 10.0.0.3:7000.',
        },
      ]);
    }
  });

  it('reads the target primary only, not its replica or the source', () => {
    const result = gate(
      facts({
        s1: { usedBytes: 4 * GIB, maxBytes: 4 * GIB },
        s2: null,
        t2: null,
        t1: { usedBytes: GIB, maxBytes: 4 * GIB },
      }),
    );
    expect(result).toEqual({ allowed: true, blockers: [], warnings: [] });
  });

  it('counts no bytes for a whole plan, and adds no warning next to the planner one', () => {
    // A plan sends no incomingBytes. Its moveBytes (a proposal sends one step's
    // estimate there, for the size check) is not added to any target. 3.5 GiB used
    // is past the 80% share, but only the planner warns about it.
    const plan = {
      targetShardIds: ['t1', 'u1'],
      moveCount: 2,
      moveBytes: 512 * MIB,
      incomingBytes: undefined,
    };

    expect(gate(facts({ t1: held(3.5 * GIB, 'noeviction') }, plan))).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });

    const full = gate(facts({ t1: held(4.1 * GIB, 'noeviction') }, plan));
    expect(full.allowed).toBe(false);
    expect(full.blockers).toEqual([
      expect.objectContaining({
        kind: 'target_memory',
        nodeId: 't1',
        detail: '10.0.0.3:7000 would go past its maxmemory: 4198 MiB used, over 4096 MiB.',
      }),
    ]);
  });

  it('warns, without holding, for an allkeys target a whole plan finds already past maxmemory', () => {
    const plan = { targetShardIds: ['t1', 'u1'], moveCount: 2, incomingBytes: undefined };
    const result = gate(facts({ t1: held(4.1 * GIB, 'allkeys-lru') }, plan));

    expect(result.allowed).toBe(true);
    expect(result.warnings).toEqual([
      expect.objectContaining({
        kind: 'target_memory',
        nodeId: 't1',
        detail: expect.stringContaining('evict keys under allkeys-lru'),
      }),
    ]);
  });

  it('counts for each target only the bytes it receives', () => {
    // t1 is at 3.75 GiB; the 512 MiB go to u1, so t1 is under its limit and the 80% share.
    const result = gate(
      facts(
        { t1: held(3.75 * GIB, 'noeviction') },
        { targetShardIds: ['t1', 'u1'], moveCount: 2, incomingBytes: { u1: 512 * MIB } },
      ),
    );
    expect(result.blockers).toEqual([]);
    expect(result.warnings.filter((each) => each.nodeId === 't1')).toEqual([]);
  });

  it('holds the step as unknown, rather than throwing, when no memory map was sent at all', () => {
    const built = facts({});
    delete (built as Partial<PlacementGateFacts>).memory;
    expect(gate(built).blockers).toEqual([
      expect.objectContaining({ kind: 'unknown', scope: 'target', nodeId: 't1' }),
    ]);
  });

  it('leaves a rollback alone, as it does the budget, even when the memory could not be read', () => {
    expect(gate(facts({ t1: held(3.9 * GIB, 'noeviction') }), 'rollback')).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });
    expect(gate(facts({ t1: null }), 'rollback')).toEqual({
      allowed: true,
      blockers: [],
      warnings: [],
    });
  });
});

describe('a slot move whose targets fill up', () => {
  const SETTINGS = defaultPlacementSettings();
  const POLICY = { mode: 'approve' as const, settings: SETTINGS, version: 1 };
  const ACTOR = { userId: 'u1', email: 'ops@example.com', via: 'session' as const, tokenId: null };
  // 100 keys per move at 50 bytes per key: each step copies about 5000 bytes.
  const STEP_BYTES = 5000;
  const TARGETS = ['t1', 't2', 't3'];

  const planOf = (targets: readonly string[]): RebalancePlan => ({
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

  class Port implements SlotMovePort {
    targets: readonly string[] = ['t1', 't2'];
    nodes: SlotMoveNode[] = [
      slotNode('src', [[0, 100]]),
      slotNode('t1', [[200, 300]]),
      slotNode('t2', [[400, 500]]),
      slotNode('t3', [[600, 700]]),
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
        plan: planOf(this.targets),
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
    async placementStartSaved() {
      return false;
    }
    async placementActionOutcome() {}
    slotCpuOf() {
      return null;
    }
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
      const nodes = ['src', ...TARGETS].map((id) => ({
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
        incomingBytes: { [step.targetNodeId]: step.bytesEstimated },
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
      t3: infoText(1000, 100_000),
    };
    runner = new PlacementRunner({ store, port, now: () => now, newId: () => 'action-1' });
    runner.setGate(stepGate);
  });

  const start = (targets: readonly string[], policy = POLICY) => {
    port.targets = targets;
    const moves = planOf(targets).moves.map(({ targetShardId, ranges }) => ({
      targetShardId,
      ranges,
    }));
    return runner.run('seed-a', 'src', moves, ACTOR, policy);
  };

  // The step sent last lands on its target, and the pause after it passes.
  const land = async (target: string) => {
    const index = TARGETS.indexOf(target);
    port.nodes = port.nodes.map((each) =>
      each.id === target ? { ...each, slots: [...each.slots, [index * 10, index * 10 + 9]] } : each,
    );
    now += 10_000;
    await runner.followRuns('seed-a');
    now += PLACEMENT_STEP_PAUSE_MS;
  };

  const stored = async () => (await store.getPlacementAction('action-1'))!;
  const lastDecision = async () => (await stored()).action.gateDecisions.at(-1);
  const stepStates = async () => (await stored()).steps.map((step) => step.state);

  describe('the first step', () => {
    it('is checked against its own bytes, so a one-step plan to a nearly full target is refused', async () => {
      // 79.5% used, and the step copies about 30% more of maxmemory: ~110% after the move.
      info.t1 = infoText(13_200, 16_600);

      const result = await start(['t1']);

      expect(result).toEqual({
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [
          {
            kind: 'target_memory',
            scope: 'target',
            nodeId: 't1',
            detail: `t1:6379 would go past its maxmemory: 13200 bytes used and about ${STEP_BYTES} bytes moving in, over 16600 bytes.`,
          },
        ],
      });
      expect(port.sends).toEqual([]);
      expect(await store.getPlacementAction('action-1')).toBeNull();
    });

    it('is held in Auto too: a launched one-step plan to a nearly full target sends nothing', async () => {
      info.t1 = infoText(13_200, 16_600);
      port.targets = ['t1'];
      const autoPlan = planOf(['t1']);
      const steps = stepsOf('action-1', autoPlan, (each) => each.keyCount * 50);
      const action = await store.createPlacementAction(
        {
          id: 'action-1',
          connectionId: 'seed-a',
          clusterNodes: ['src', 't1'],
          kind: 'spread',
          state: 'approved',
          modeAtCreation: 'auto',
          plan: autoPlan,
          settingsSnapshot: SETTINGS,
          policyVersion: 1,
          gateDecisions: [],
          approvedBy: SYSTEM_APPROVER,
          proposedBy: 'monitor-1',
          loadBefore: null,
          loadProjected: { projectedRatio: 1.2 },
          loadMeasured: null,
          verdict: null,
          sourceShardId: 'src',
          rollbackOf: null,
          rolledBackBy: null,
          createdAt: NOW,
          approvedAt: NOW,
          startedAt: null,
          endedAt: null,
          verifiedAt: null,
          anomalyEventIds: [],
          message: null,
        },
        steps,
      );

      await runner.launchApproved(action, steps);
      await runner.tick();

      expect(port.sends).toEqual([]);
      expect((await lastDecision())?.result.blockers.map((each) => each.kind)).toEqual([
        'target_memory',
      ]);
      expect((await stored()).action.state).toBe('approved');
    });

    it('stores its decision first, so a warning it was sent with is on record', async () => {
      // 9000 + ~5000 of 16 600: 84% after the move.
      info.t1 = infoText(9_000, 16_600);

      expect((await start(['t1'])).status).toBe('started');

      expect(port.sends).toEqual(['t1']);
      expect((await stored()).action.gateDecisions).toEqual([
        {
          at: NOW,
          stepIndex: 0,
          result: {
            allowed: true,
            blockers: [],
            warnings: [
              expect.objectContaining({
                kind: 'target_memory',
                nodeId: 't1',
                detail: expect.stringContaining('would be at 84% of'),
              }),
            ],
          },
        },
      ]);
    });

    it('is sent to an allkeys target past its maxmemory, with a warning that it evicts', async () => {
      info.t1 = infoText(16_000, 16_600, 'allkeys-lru');

      expect((await start(['t1'])).status).toBe('started');

      expect(port.sends).toEqual(['t1']);
      expect((await stored()).action.gateDecisions[0].result.warnings).toEqual([
        expect.objectContaining({
          kind: 'target_memory',
          detail: expect.stringContaining('evict keys under allkeys-lru'),
        }),
      ]);
    });
  });

  describe('a later step', () => {
    it('does not go while its bytes would overflow the target, and goes once there is room', async () => {
      await start(['t1', 't2']);
      await land('t1');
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
      expect(await stepStates()).toEqual(['done', 'planned']);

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

    it('held by a full target lets the next step to a target with room go first', async () => {
      await start(['t1', 't2', 't3']);
      await land('t1');
      info.t2 = infoText(99_000, 100_000);

      await runner.tick();

      expect(port.sends).toEqual(['t1', 't3']);
      expect((await stored()).action.gateDecisions.slice(1)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          result: expect.objectContaining({
            allowed: false,
            blockers: [expect.objectContaining({ kind: 'target_memory', nodeId: 't2' })],
          }),
        }),
        expect.objectContaining({
          stepIndex: 2,
          result: expect.objectContaining({ allowed: true }),
        }),
      ]);
      expect(await stepStates()).toEqual(['done', 'planned', 'running']);

      // Once t3 landed only the step to t2 is left, and it waits for room as before.
      await land('t3');
      await runner.tick();
      expect(port.sends).toEqual(['t1', 't3']);
      expect(await stepStates()).toEqual(['done', 'planned', 'done']);
    });

    it('held by a full target waits when every later target is full too', async () => {
      await start(['t1', 't2', 't3']);
      await land('t1');
      info.t2 = infoText(99_000, 100_000);
      info.t3 = infoText(99_000, 100_000);

      await runner.tick();

      expect(port.sends).toEqual(['t1']);
      expect(await lastDecision()).toMatchObject({ stepIndex: 1, result: { allowed: false } });
      expect(await stepStates()).toEqual(['done', 'planned', 'planned']);
    });

    it('keeps the warnings of a step the budget recount gave back, without restarting its wait', async () => {
      // One step an hour: the step gate passes, the recount at the claim gives step 1 back.
      const tight = { ...POLICY, settings: { ...SETTINGS, maxMigrationsPerHour: 1 } };
      await start(['t1', 't2'], tight);
      await land('t1');

      await runner.tick();
      expect(await lastDecision()).toMatchObject({
        stepIndex: 1,
        givenBack: true,
        result: { allowed: false, blockers: [expect.objectContaining({ kind: 'budget' })] },
      });
      const decisions = (await stored()).action.gateDecisions.length;

      // t2 fills to 84% after the move: the check still allows it, now with a warning.
      info.t2 = infoText(79_000, 100_000);
      now += 60_000;
      await runner.tick();

      expect(port.sends).toEqual(['t1']);
      expect((await stored()).action.gateDecisions).toHaveLength(decisions);
      expect(await lastDecision()).toMatchObject({
        stepIndex: 1,
        givenBack: true,
        result: {
          allowed: false,
          blockers: [expect.objectContaining({ kind: 'budget' })],
          warnings: [expect.objectContaining({ kind: 'target_memory', nodeId: 't2' })],
        },
      });

      // The same warning on the next tick adds nothing.
      now += 60_000;
      await runner.tick();
      expect((await stored()).action.gateDecisions).toHaveLength(decisions);
    });

    it('sends one step at a time when two monitors pick different steps around a full target', async () => {
      await start(['t1', 't2', 't3']);
      await land('t1');
      expect(port.sends).toEqual(['t1']);
      const other = new PlacementRunner({ store, port, now: () => now, newId: () => 'action-9' });
      // The other monitor sees t2 with room and picks step 1, while this one, which saw
      // t2 full, claims step 2 first.
      let claimed = false;
      other.setGate(async (action, step) => {
        const read = await stepGate(action, step);
        if (!claimed) {
          claimed = true;
          await store.claimPlacementStep('action-1', 2, { jobsBefore: [], sendingAt: now });
        }
        return read;
      });

      await other.tick();

      expect(claimed).toBe(true);
      expect(port.sends).toEqual(['t1']);
      expect(await stepStates()).toEqual(['done', 'planned', 'sending']);
      // Sequencing is not a blocker: nothing recorded for step 1 held it back.
      const own = (await stored()).action.gateDecisions.filter((each) => each.stepIndex === 1);
      expect(own.every((each) => each.result.allowed && !each.givenBack)).toBe(true);
    });

    it('keeps the pause after a step ended when a monitor claims another one after that', async () => {
      await start(['t1', 't2', 't3']);
      await land('t1');
      const other = new PlacementRunner({ store, port, now: () => now, newId: () => 'action-9' });
      other.setGate(stepGate);
      // The other monitor decided on step 1 while t2 had room; before its claim lands,
      // this one sends step 2 around the full t2 and that step lands.
      let raced = false;
      const claim = store.claimPlacementStep.bind(store);
      store.claimPlacementStep = async (...args) => {
        if (!raced) {
          raced = true;
          info.t2 = infoText(99_000, 100_000);
          await runner.tick();
          port.nodes = port.nodes.map((each) =>
            each.id === 't3' ? { ...each, slots: [...each.slots, [20, 29]] } : each,
          );
          now += 10_000;
          await runner.followRuns('seed-a');
          info.t2 = infoText(1_000, 100_000);
        }
        return claim(...args);
      };

      await other.tick();

      expect(raced).toBe(true);
      expect(await stepStates()).toEqual(['done', 'planned', 'done']);
      expect(port.sends).toEqual(['t1', 't3']);
      const own = (await stored()).action.gateDecisions.filter((each) => each.stepIndex === 1);
      expect(own.some((each) => each.givenBack)).toBe(false);

      now += PLACEMENT_STEP_PAUSE_MS;
      await other.tick();

      expect(port.sends).toEqual(['t1', 't3', 't2']);
    });

    it('lets only one of two monitors send when both pick the same step at once', async () => {
      await start(['t1', 't2']);
      await land('t1');
      const other = new PlacementRunner({ store, port, now: () => now, newId: () => 'action-9' });
      other.setGate(stepGate);

      await Promise.all([runner.tick(), other.tick()]);

      expect(port.sends).toEqual(['t1', 't2']);
    });

    it('counts the wait of a held step again from the send of the step that went first', async () => {
      await start(['t1', 't2', 't3']);
      await land('t1');
      info.t2 = infoText(99_000, 100_000);
      const startedAt = now;
      // The budget recount gives step 2 back until minute 29, then lets it through.
      const internals = runner as unknown as {
        overBudget: (...args: unknown[]) => Promise<unknown>;
      };
      const real = internals.overBudget.bind(runner);
      internals.overBudget = async (...args) =>
        now < startedAt + 29 * 60_000
          ? { kind: 'budget', scope: 'cluster', detail: 'The budget is taken.' }
          : real(...args);
      const minute = async () => {
        now += 60_000;
        await runner.tick();
      };

      await runner.tick();
      while (port.sends.length < 2) await minute();
      const sentAt = now;
      expect(sentAt - startedAt).toBeGreaterThanOrEqual(29 * 60_000);
      port.nodes = port.nodes.map((each) =>
        each.id === 't3' ? { ...each, slots: [...each.slots, [20, 29]] } : each,
      );
      now += 10_000;
      await runner.followRuns('seed-a');

      // 31 minutes in, 2 after the send: step 1 has not waited 30 minutes since step 2 went.
      while (now < startedAt + 31 * 60_000) await minute();
      expect((await stored()).action.state).toBe('running');
      while (now < sentAt + 28 * 60_000) await minute();
      expect((await stored()).action.state).toBe('running');
      while (now < sentAt + 34 * 60_000) await minute();

      expect(port.sends).toEqual(['t1', 't3']);
      expect((await stored()).action.state).toBe('verifying');
    });

    it('times out a step the budget keeps giving back while another step is held by memory', async () => {
      // One step an hour: the recount gives step 2 back every time, while t2 is full.
      const tight = { ...POLICY, settings: { ...SETTINGS, maxMigrationsPerHour: 1 } };
      await start(['t1', 't2', 't3'], tight);
      await land('t1');
      info.t2 = infoText(99_000, 100_000);

      for (let minute = 0; minute < 28; minute += 1) {
        now += 60_000;
        await runner.tick();
      }
      expect((await stored()).action.state).toBe('running');
      for (let minute = 0; minute < 3; minute += 1) {
        now += 60_000;
        await runner.tick();
      }

      expect(port.sends).toEqual(['t1']);
      expect((await stored()).action.state).toBe('verifying');
      expect((await stored()).action.gateDecisions.length).toBeLessThanOrEqual(6);
    });
  });
});
