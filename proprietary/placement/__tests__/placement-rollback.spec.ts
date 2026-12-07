import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementStep,
} from '@betterdb/shared';
import type { RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import { stepsOf } from '../placement-steps';
import {
  PLACEMENT_QUARANTINE_MS,
  PLACEMENT_ROLLBACK_WINDOW_MS,
  quarantinedShardIds,
  rollbackPlanOf,
  rollbackRefusal,
  rollbackStepsOf,
  stepSourceAddrOf,
} from '../placement-rollback';

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const HOUR = 60 * 60_000;

const plan: RebalancePlan = {
  kind: 'plan',
  action: 'spread',
  effect: 'resolves',
  sourceShardId: 'src',
  moves: [
    {
      targetShardId: 't1',
      targetAddr: '10.0.0.2:6379',
      ranges: [
        [0, 9],
        [40, 41],
      ],
      slotCount: 12,
      keyCount: 120,
      cpuUsecPerSecond: 3_000,
      shareOfShard: 0.1,
    },
    {
      targetShardId: 't2',
      targetAddr: '10.0.0.3:6379',
      ranges: [[10, 14]],
      slotCount: 5,
      keyCount: 50,
      cpuUsecPerSecond: 2_000,
      shareOfShard: 0.05,
    },
    {
      targetShardId: 't3',
      targetAddr: '10.0.0.4:6379',
      ranges: [[20, 20]],
      slotCount: 1,
      keyCount: 10,
      cpuUsecPerSecond: 1_000,
      shareOfShard: 0.01,
    },
  ],
  pinnedSlots: [],
  projection: [
    {
      shardId: 'src',
      nodeAddr: '10.0.0.1:6379',
      role: 'source',
      before: { cpuUsecPerSecond: 9_000, share: 0.5, ratio: 2.5 },
      after: { cpuUsecPerSecond: 3_000, share: 0.2, ratio: 1.1 },
    },
  ],
  medianBefore: 3_000,
  medianAfter: 3_500,
  warnings: [],
  plannedAfter: [],
  support: 'valkey_atomic',
};

const action = (overrides: Partial<PlacementAction> = {}): PlacementAction => ({
  id: 'a1',
  connectionId: 'seed',
  clusterNodes: ['src', 't1', 't2', 't3'],
  kind: 'spread',
  state: 'succeeded',
  modeAtCreation: 'approve',
  plan,
  settingsSnapshot: defaultPlacementSettings(),
  policyVersion: 1,
  gateDecisions: [],
  approvedBy: null,
  proposedBy: null,
  loadBefore: null,
  loadProjected: null,
  loadMeasured: null,
  verdict: null,
  sourceShardId: 'src',
  rollbackOf: null,
  rolledBackBy: null,
  createdAt: NOW - 3 * HOUR,
  approvedAt: NOW - 3 * HOUR,
  startedAt: NOW - 3 * HOUR,
  endedAt: NOW - HOUR,
  verifiedAt: NOW - HOUR,
  anomalyEventIds: [],
  message: null,
  ...overrides,
});

const finished = (): PlacementStep[] =>
  stepsOf('a1', plan, () => 1_000).map((step, index) =>
    index < 2
      ? { ...step, state: 'done', sendingAt: NOW - 2 * HOUR, endedAt: NOW - 2 * HOUR + index }
      : { ...step, state: 'cancelled' },
  );

describe('rollbackStepsOf', () => {
  const onTargets = (slot: number) => (slot < 10 || slot >= 40 ? 't1' : 't2');

  it('moves the ranges of each finished step back from its target to the source', () => {
    const steps = rollbackStepsOf('r1', action(), finished(), onTargets);

    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      actionId: 'r1',
      index: 0,
      state: 'planned',
      sourceNodeId: 't1',
      targetNodeId: 'src',
      targetShardId: 'src',
      targetAddr: '10.0.0.1:6379',
      ranges: [
        [0, 9],
        [40, 41],
      ],
      slotsMoved: 12,
      keysMoved: 120,
      bytesEstimated: 1_000,
      slotCpuBefore: 3_000,
      jobsBefore: null,
      job: null,
      sendingAt: null,
      startedAt: null,
      endedAt: null,
    });
    expect(steps[1]).toMatchObject({
      index: 1,
      sourceNodeId: 't2',
      targetNodeId: 'src',
      ranges: [[10, 14]],
    });
  });

  it('copies the ranges, so a rollback step never shares them with the step it undoes', () => {
    const original = finished();
    const [step] = rollbackStepsOf('r1', action(), original, onTargets);

    step.ranges[0][0] = 99;

    expect(original[0].ranges[0][0]).toBe(0);
  });

  it('has nothing to move back when no step finished', () => {
    const none = finished().map((step) => ({ ...step, state: 'failed' as const }));

    expect(rollbackStepsOf('r1', action(), none, onTargets)).toEqual([]);
  });

  it('moves back only the slots still on the target, split into ranges', () => {
    const partly = (slot: number) => (slot <= 4 || slot === 41 ? 'src' : onTargets(slot));

    const [first, second] = rollbackStepsOf('r1', action(), finished(), partly);

    expect(first.ranges).toEqual([
      [5, 9],
      [40, 40],
    ]);
    expect(second.ranges).toEqual([[10, 14]]);
  });

  it('sizes a partly kept step by the share of its slots that move back', () => {
    const partly = (slot: number) => (slot <= 4 || slot === 41 ? 'src' : onTargets(slot));

    const [first, second] = rollbackStepsOf('r1', action(), finished(), partly);

    expect(first).toMatchObject({
      slotsMoved: 6,
      keysMoved: 60,
      bytesEstimated: 500,
      slotCpuBefore: 1_500,
    });
    expect(second).toMatchObject({
      slotsMoved: 5,
      keysMoved: 50,
      bytesEstimated: 1_000,
      slotCpuBefore: 2_000,
    });
  });

  it('leaves out the slots another node owns now', () => {
    const third = (slot: number) =>
      slot === 7 || (slot >= 10 && slot < 40) ? 't3' : onTargets(slot);

    const steps = rollbackStepsOf('r1', action(), finished(), third);

    expect(steps).toHaveLength(1);
    expect(steps[0].ranges).toEqual([
      [0, 6],
      [8, 9],
      [40, 41],
    ]);
  });
});

describe('rollbackPlanOf', () => {
  const partly = (slot: number) =>
    slot <= 4 || slot === 41 ? 'src' : slot < 10 || slot >= 40 ? 't1' : 't2';

  it('lists only the slots that move back, under the target they leave', () => {
    const steps = rollbackStepsOf('r1', action(), finished(), partly);

    const rolled = rollbackPlanOf(action(), steps) as RebalancePlan;

    expect(rolled.moves).toEqual([
      {
        targetShardId: 't1',
        targetAddr: '10.0.0.2:6379',
        ranges: [
          [5, 9],
          [40, 40],
        ],
        slotCount: 6,
        keyCount: 60,
        cpuUsecPerSecond: 1_500,
        shareOfShard: 0.05,
      },
      {
        targetShardId: 't2',
        targetAddr: '10.0.0.3:6379',
        ranges: [[10, 14]],
        slotCount: 5,
        keyCount: 50,
        cpuUsecPerSecond: 2_000,
        shareOfShard: 0.05,
      },
    ]);
    expect(rolled.projection).toEqual(plan.projection);
    expect(rolled.sourceShardId).toBe('src');
  });
});

describe('rollbackRefusal', () => {
  const ownedByTargets = (slot: number) => (slot < 10 || slot >= 40 ? 't1' : 't2');

  it('allows a one-click rollback of a recent move whose ranges are still on their targets', () => {
    expect(rollbackRefusal(action(), finished(), ownedByTargets, NOW)).toBeNull();
    expect(
      rollbackRefusal(action({ state: 'ineffective' }), finished(), ownedByTargets, NOW),
    ).toBeNull();
  });

  it('refuses once a range moved off its target', () => {
    const moved = (slot: number) => (slot === 41 ? 't3' : ownedByTargets(slot));

    expect(rollbackRefusal(action(), finished(), moved, NOW)).toBe('ranges_moved');
  });

  it('refuses when the owner of a slot cannot be read', () => {
    const unknown = (slot: number) => (slot === 12 ? undefined : ownedByTargets(slot));

    expect(rollbackRefusal(action(), finished(), unknown, NOW)).toBe('ranges_moved');
  });

  it('refuses a move that ended more than 24 hours ago', () => {
    const old = action({ endedAt: NOW - PLACEMENT_ROLLBACK_WINDOW_MS - 1 });

    expect(rollbackRefusal(old, finished(), ownedByTargets, NOW)).toBe('too_old');
  });

  it('refuses an action that did not succeed or was rolled back already', () => {
    for (const state of ['running', 'verifying', 'aborted', 'rolled_back', 'failed'] as const) {
      expect(rollbackRefusal(action({ state }), finished(), ownedByTargets, NOW)).toBe('state');
    }
    expect(rollbackRefusal(action({ kind: 'rollback' }), finished(), ownedByTargets, NOW)).toBe(
      'state',
    );
    expect(rollbackRefusal(action({ rolledBackBy: 'r0' }), finished(), ownedByTargets, NOW)).toBe(
      'state',
    );
  });

  it('allows another rollback only once the earlier one ended without moving everything back', () => {
    const linked = action({ rolledBackBy: 'r0' });

    for (const state of ['rollback_failed', 'rollback_blocked'] as const) {
      expect(rollbackRefusal(linked, finished(), ownedByTargets, NOW, state)).toBeNull();
    }
    for (const state of ['approved', 'running', 'rolled_back', 'expired'] as const) {
      expect(rollbackRefusal(linked, finished(), ownedByTargets, NOW, state)).toBe('state');
    }
  });

  it('allows a rollback of a move whose automatic rollback failed or was blocked', () => {
    for (const state of ['rollback_failed', 'rollback_blocked'] as const) {
      expect(rollbackRefusal(action({ state }), finished(), ownedByTargets, NOW)).toBeNull();
      expect(
        rollbackRefusal(
          action({ state, rolledBackBy: 'r0' }),
          finished(),
          ownedByTargets,
          NOW,
          state,
        ),
      ).toBeNull();
      expect(
        rollbackRefusal(action({ state, rolledBackBy: 'r0' }), finished(), ownedByTargets, NOW),
      ).toBeNull();
    }
  });

  it('refuses a move whose automatic rollback ended more than 24 hours ago', () => {
    const old = action({
      state: 'rollback_failed',
      endedAt: NOW - PLACEMENT_ROLLBACK_WINDOW_MS - 1,
    });

    expect(rollbackRefusal(old, finished(), ownedByTargets, NOW)).toBe('too_old');
  });

  it('refuses a move whose rollback is still running', () => {
    for (const state of ['rollback_failed', 'succeeded'] as const) {
      const linked = action({ state, rolledBackBy: 'r1' });

      expect(rollbackRefusal(linked, finished(), ownedByTargets, NOW, 'running')).toBe('state');
    }
  });

  it('allows a range already back on its source and refuses when every range is back', () => {
    const firstBack = (slot: number) => (slot < 10 ? 'src' : ownedByTargets(slot));

    expect(rollbackRefusal(action(), finished(), firstBack, NOW)).toBeNull();
    expect(rollbackRefusal(action(), finished(), () => 'src', NOW)).toBe('state');
  });

  it('refuses an action with no finished step', () => {
    const none = finished().map((step) => ({ ...step, state: 'cancelled' as const }));

    expect(rollbackRefusal(action(), none, ownedByTargets, NOW)).toBe('state');
  });
});

describe('quarantinedShardIds', () => {
  it('quarantines the source of a move rolled back or found ineffective in the last 24 hours', () => {
    const actions = [
      action({ id: 'a1', sourceShardId: 's1', state: 'ineffective', verifiedAt: NOW - HOUR }),
      action({ id: 'a2', sourceShardId: 's2', state: 'rolled_back', verifiedAt: NOW - HOUR }),
      action({ id: 'a3', sourceShardId: 's3', state: 'rolling_back', verifiedAt: NOW - HOUR }),
      action({ id: 'a4', sourceShardId: 's4', state: 'rollback_failed', verifiedAt: NOW - HOUR }),
      action({ id: 'a5', sourceShardId: 's5', state: 'succeeded', verifiedAt: NOW - HOUR }),
      action({
        id: 'a6',
        sourceShardId: 's6',
        state: 'ineffective',
        verifiedAt: NOW - PLACEMENT_QUARANTINE_MS - 1,
      }),
      action({
        id: 'a7',
        sourceShardId: 's7',
        state: 'succeeded',
        verdict: { verdict: 'worse' },
        verifiedAt: NOW - HOUR,
      }),
    ];

    expect(quarantinedShardIds(actions, NOW).sort()).toEqual(['s1', 's2', 's3', 's4', 's7']);
  });

  it('quarantines the source of a move an admin rolled back with one click, from the rollback', () => {
    const actions = [
      action({
        id: 'a1',
        sourceShardId: 's1',
        rolledBackBy: 'r1',
        verifiedAt: NOW - 2 * 24 * HOUR,
      }),
      action({
        id: 'r1',
        kind: 'rollback',
        rollbackOf: 'a1',
        sourceShardId: 's1',
        createdAt: NOW - HOUR,
      }),
      action({
        id: 'r2',
        kind: 'rollback',
        rollbackOf: 'a2',
        sourceShardId: 's2',
        createdAt: NOW - 2 * 24 * HOUR,
      }),
    ];

    expect(quarantinedShardIds(actions, NOW)).toEqual(['s1']);
  });
});

describe('stepSourceAddrOf', () => {
  const step = (sourceNodeId: string) => ({ ...stepsOf('a1', plan, () => 1)[0], sourceNodeId });

  it('names the source of the plan by its projection', () => {
    expect(stepSourceAddrOf(action(), step('src'))).toBe('10.0.0.1:6379');
  });

  it('names the target a rollback step exports from, not the action source', () => {
    const rollback = action({ kind: 'rollback', sourceShardId: 'src' });
    expect(stepSourceAddrOf(rollback, step('t2'))).toBe('10.0.0.3:6379');
  });

  it('falls back to the node id', () => {
    expect(stepSourceAddrOf(action(), step('elsewhere'))).toBe('elsewhere');
  });
});
