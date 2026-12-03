import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementActionState,
  type PlacementVerdict,
} from '@betterdb/shared';
import { placementOutcomeOf } from '../sources/placement-outcome.mapper';

const NOW = Date.UTC(2026, 11, 1, 12, 0);

const verdict = (overrides: Partial<PlacementVerdict> = {}): PlacementVerdict => ({
  verdict: 'pass',
  projectedDrop: 0.4,
  actualDrop: 0.5,
  nodeRatioBefore: 2.4,
  projectedNodeRatio: 1.3,
  measuredNodeRatio: 1.2,
  worse: [],
  carried: [],
  ...overrides,
});

function action(overrides: Partial<PlacementAction> = {}): PlacementAction {
  return {
    id: 'a1',
    connectionId: 'c1',
    clusterNodes: ['n1', 'n2'],
    kind: 'spread',
    state: 'succeeded',
    modeAtCreation: 'approve',
    plan: {
      kind: 'plan',
      moves: [
        { targetShardId: 't1', slotCount: 12 },
        { targetShardId: 't2', slotCount: 5 },
      ],
    },
    settingsSnapshot: defaultPlacementSettings(),
    policyVersion: 1,
    gateDecisions: [],
    approvedBy: {
      source: 'ui',
      userId: 'u1',
      email: 'ops@example.com',
      via: 'session',
      tokenId: null,
    },
    proposedBy: null,
    loadBefore: null,
    loadProjected: null,
    loadMeasured: null,
    verdict: verdict(),
    sourceShardId: 'abcdef0123456789',
    rollbackOf: null,
    rolledBackBy: null,
    createdAt: NOW - 60_000,
    approvedAt: NOW - 50_000,
    startedAt: NOW - 40_000,
    endedAt: NOW - 10_000,
    verifiedAt: NOW - 5_000,
    anomalyEventIds: [],
    message: null,
    ...overrides,
  };
}

describe('placementOutcomeOf', () => {
  it.each<[PlacementActionState, unknown, string, string]>([
    ['proposed', null, 'pending', 'In progress.'],
    ['approved', null, 'pending', 'In progress.'],
    ['running', null, 'pending', 'In progress.'],
    ['verifying', null, 'pending', 'In progress.'],
    ['aborted_pending', null, 'pending', 'In progress.'],
    ['rolling_back', verdict({ verdict: 'worse' }), 'pending', 'In progress.'],
    ['succeeded', verdict(), 'improved', 'Node CPU dropped as projected.'],
    ['succeeded', null, 'not_measured', 'The move finished; it was not measured.'],
    [
      'succeeded',
      verdict({ verdict: 'worse' }),
      'worse',
      'Made a target worse and was kept (automatic rollback is off).',
    ],
    [
      'ineffective',
      verdict({ verdict: 'ineffective' }),
      'no_change',
      "Dropped by less than the policy's tolerance of the projection.",
    ],
    [
      'inconclusive',
      verdict({ verdict: 'inconclusive', reason: 'no_samples' }),
      'inconclusive',
      'Not enough node CPU or PING reads to judge.',
    ],
    [
      'inconclusive',
      verdict({ verdict: 'inconclusive', reason: 'cluster_moved' }),
      'inconclusive',
      'The rest of the cluster moved while this was measured.',
    ],
    [
      'inconclusive',
      verdict({ verdict: 'inconclusive', reason: 'node_unlisted' }),
      'inconclusive',
      'A node of this move left the cluster listing.',
    ],
    ['rolled_back', verdict({ verdict: 'worse' }), 'reverted', 'Rolled back.'],
    [
      'rollback_failed',
      verdict({ verdict: 'worse' }),
      'worse',
      'Judged worse; the rollback did not complete.',
    ],
    [
      'rollback_blocked',
      verdict({ verdict: 'worse' }),
      'worse',
      'Judged worse; the rollback did not complete.',
    ],
    ['failed', null, 'failed', 'The move failed.'],
    ['aborted', null, 'failed', 'The move was stopped before it finished.'],
  ])('maps %s with verdict %j to %s', (state, stored, outcome, detail) => {
    const record = placementOutcomeOf(action({ state, verdict: stored }));
    expect(record).toMatchObject({ verdict: outcome, detail });
  });

  it.each<PlacementActionState>(['rejected', 'expired'])('skips a %s action that never started', (state) => {
    expect(placementOutcomeOf(action({ state, startedAt: null }))).toBeNull();
  });

  it('fails a move that started and then expired', () => {
    expect(
      placementOutcomeOf(action({ state: 'expired', message: 'Another placement action used the hourly migration budget first.' })),
    ).toMatchObject({
      verdict: 'failed',
      detail: 'Another placement action used the hourly migration budget first.',
    });
  });

  it('has no measured ratio for an inconclusive verdict, which stores 0 in its place', () => {
    const stored = verdict({
      verdict: 'inconclusive',
      reason: 'no_samples',
      actualDrop: 0,
      measuredNodeRatio: 0,
    });
    expect(placementOutcomeOf(action({ state: 'inconclusive', verdict: stored }))?.metric).toMatchObject({
      before: 2.4,
      projected: 1.3,
      measured: null,
    });
  });

  it.each(['cluster_moved', 'no_samples'] as const)(
    'keeps the measured ratio of an inconclusive verdict that has one (%s)',
    (reason) => {
      const stored = verdict({
        verdict: 'inconclusive',
        reason,
        actualDrop: 0.9,
        measuredNodeRatio: 1.5,
      });
      expect(
        placementOutcomeOf(action({ state: 'inconclusive', verdict: stored }))?.metric?.measured,
      ).toBe(1.5);
    },
  );

  it.each(['inconclusive', 'worse'] as const)(
    'keeps the before and projected ratios when a %s verdict stores no measured ratio',
    (kind) => {
      const stored = verdict({ verdict: kind, actualDrop: null, measuredNodeRatio: null });
      expect(placementOutcomeOf(action({ state: 'inconclusive', verdict: stored }))?.metric).toMatchObject({
        before: 2.4,
        projected: 1.3,
        measured: null,
      });
    },
  );

  it('has no measured ratio for a move judged worse on PING alone', () => {
    const stored = verdict({ verdict: 'worse', actualDrop: 0, measuredNodeRatio: 0 });
    expect(placementOutcomeOf(action({ state: 'rolled_back', verdict: stored }))?.metric?.measured).toBeNull();
  });

  it('keeps the measured ratio of a move judged worse on node CPU', () => {
    const stored = verdict({ verdict: 'worse', actualDrop: 0.1, measuredNodeRatio: 2.3 });
    expect(placementOutcomeOf(action({ state: 'succeeded', verdict: stored }))?.metric?.measured).toBe(2.3);
  });

  it('uses the stored message as the detail', () => {
    expect(
      placementOutcomeOf(action({ state: 'failed', message: 'Target went away.' }))?.detail,
    ).toBe('Target went away.');
  });

  it('maps every field of a finished move', () => {
    expect(placementOutcomeOf(action())).toEqual({
      id: 'placement:a1',
      source: 'placement',
      sourceId: 'a1',
      connectionId: 'c1',
      kind: 'slot_move',
      title: 'Moved 17 slots off shard abcdef01 to 2 shards',
      detail: 'Node CPU dropped as projected.',
      trigger: 'approved',
      actor: { userId: 'u1', email: 'ops@example.com', via: 'session' },
      startedAt: NOW - 40_000,
      endedAt: NOW - 10_000,
      verifiedAt: NOW - 5_000,
      verdict: 'improved',
      metric: {
        label: 'Hot shard node CPU, times the median',
        unit: 'x median',
        before: 2.4,
        projected: 1.3,
        measured: 1.2,
        lowerIsBetter: true,
      },
      revertedBySourceId: null,
      link: '/cluster',
    });
  });

  it('skips rollback actions', () => {
    expect(placementOutcomeOf(action({ kind: 'rollback', rollbackOf: 'a0' }))).toBeNull();
  });

  it('skips actions that never started', () => {
    expect(placementOutcomeOf(action({ state: 'approved', startedAt: null }))).toBeNull();
  });

  it.each([
    ['a string', 'pass'],
    ['an array', ['pass']],
    ['an unknown verdict', { verdict: 'great' }],
    ['a missing ratio', { verdict: 'pass', nodeRatioBefore: 2 }],
    ['a non-finite ratio', { ...verdict(), nodeRatioBefore: Number.POSITIVE_INFINITY }],
    ['a string ratio', { ...verdict(), projectedNodeRatio: '1.3' }],
  ])('gives no metric for %s', (_name, stored) => {
    expect(placementOutcomeOf(action({ verdict: stored }))?.metric).toBeNull();
  });

  it('is automatic for a move created in auto mode', () => {
    const record = placementOutcomeOf(
      action({
        modeAtCreation: 'auto',
        approvedBy: {
          source: 'system',
          userId: 'system:placement',
          email: 'placement-autopilot',
          via: 'system',
          tokenId: null,
        },
      }),
    );
    expect(record).toMatchObject({
      trigger: 'automatic',
      actor: { userId: 'system:placement', via: 'system' },
    });
  });

  it('has no actor when nobody approved it', () => {
    expect(placementOutcomeOf(action({ approvedBy: null }))?.actor).toBeNull();
  });

  it.each([
    ['no plan', null],
    ['a plan without moves', { kind: 'plan' }],
    ['a move without a target', { moves: [{ slotCount: 3 }] }],
    ['a move with a broken slot count', { moves: [{ targetShardId: 't1', slotCount: 'many' }] }],
    ['empty moves', { moves: [] }],
  ])('falls back to the short title for %s', (_name, plan) => {
    expect(placementOutcomeOf(action({ plan }))?.title).toBe('Moved slots off shard abcdef01');
  });

  it('says one slot and one shard in the singular', () => {
    expect(
      placementOutcomeOf(action({ plan: { moves: [{ targetShardId: 't1', slotCount: 1 }] } }))
        ?.title,
    ).toBe('Moved 1 slot off shard abcdef01 to 1 shard');
  });

  describe('rolled back automatically', () => {
    it('names the rollback of a reverted move', () => {
      expect(
        placementOutcomeOf(
          action({ state: 'rolled_back', verdict: verdict({ verdict: 'worse' }), rolledBackBy: 'r1' }),
        ),
      ).toMatchObject({ verdict: 'reverted', revertedBySourceId: 'r1' });
    });

    it('names no rollback when every slot was back already', () => {
      expect(
        placementOutcomeOf(
          action({
            state: 'rolled_back',
            rolledBackBy: null,
            message: 'Every slot was back on its source already.',
          }),
        ),
      ).toMatchObject({
        verdict: 'reverted',
        revertedBySourceId: null,
        detail: 'Every slot was back on its source already.',
      });
    });

    it('keeps worse with the message when the rollback could not start', () => {
      expect(
        placementOutcomeOf(
          action({
            state: 'rollback_failed',
            verdict: verdict({ verdict: 'worse' }),
            message: 'The rollback could not be started within 30 minutes.',
          }),
        ),
      ).toMatchObject({
        verdict: 'worse',
        detail: 'The rollback could not be started within 30 minutes.',
        revertedBySourceId: null,
      });
    });
  });

  describe('rolled back by hand', () => {
    const original = (state: PlacementActionState) =>
      action({ state, rolledBackBy: 'r1', verdict: verdict() });

    it.each<PlacementActionState>(['succeeded', 'ineffective'])(
      'is reverted once the rollback of a %s move is done',
      (state) => {
        expect(placementOutcomeOf(original(state), { id: 'r1', state: 'rolled_back' })).toMatchObject(
          { verdict: 'reverted', detail: 'Rolled back.', revertedBySourceId: 'r1' },
        );
      },
    );

    it('is pending while the rollback runs', () => {
      expect(
        placementOutcomeOf(original('succeeded'), { id: 'r1', state: 'running' }),
      ).toMatchObject({ verdict: 'pending', detail: 'Being rolled back.', revertedBySourceId: null });
    });

    it.each<PlacementActionState>(['rollback_failed', 'rollback_blocked'])(
      'is worse, and says why, when a rollback by hand ended %s',
      (state) => {
        expect(placementOutcomeOf(original('succeeded'), { id: 'r1', state })).toMatchObject({
          verdict: 'worse',
          detail: 'A rollback by hand did not complete; some slots may have moved back.',
          revertedBySourceId: null,
        });
        expect(placementOutcomeOf(original('ineffective'), { id: 'r1', state })?.verdict).toBe('worse');
      },
    );

    it.each<PlacementActionState>(['rollback_failed', 'rollback_blocked'])(
      'is pending while a retry of a %s rollback runs',
      (state) => {
        const retried = action({ state, rolledBackBy: 'r2', verdict: verdict({ verdict: 'worse' }) });
        expect(placementOutcomeOf(retried, { id: 'r2', state: 'running' })).toMatchObject({
          verdict: 'pending',
          detail: 'Being rolled back.',
          revertedBySourceId: null,
        });
        expect(placementOutcomeOf(retried, { id: 'r2', state: state })?.verdict).toBe('worse');
        expect(placementOutcomeOf(retried)?.verdict).toBe('worse');
      },
    );

    it('keeps an automatic rollback in progress pending by its own state', () => {
      const rolling = action({ state: 'rolling_back', rolledBackBy: 'r1' });
      expect(placementOutcomeOf(rolling, { id: 'r1', state: 'running' })?.verdict).toBe('pending');
    });

    it('is reverted once the rollback is done, even if the original was left rollback_failed', () => {
      const lagging = action({
        state: 'rollback_failed',
        rolledBackBy: 'r2',
        verdict: verdict({ verdict: 'worse' }),
      });
      expect(placementOutcomeOf(lagging, { id: 'r2', state: 'rolled_back' })).toMatchObject({
        verdict: 'reverted',
        revertedBySourceId: 'r2',
      });
    });

    it('does not title a failed or running move as moved', () => {
      expect(placementOutcomeOf(action({ state: 'failed' }))?.title).toBe(
        'Slot move off shard abcdef01',
      );
      expect(placementOutcomeOf(action({ state: 'running' }))?.title).toBe(
        'Slot move off shard abcdef01',
      );
    });

    it('keeps its own verdict when the rollback was not read', () => {
      expect(placementOutcomeOf(original('ineffective'))).toMatchObject({
        verdict: 'no_change',
        revertedBySourceId: null,
      });
    });

    it('ignores a rollback that is not the one it names', () => {
      expect(
        placementOutcomeOf(original('succeeded'), { id: 'r2', state: 'rolled_back' })?.verdict,
      ).toBe('improved');
    });

    it('follows the original state once a retried rollback ended it', () => {
      expect(
        placementOutcomeOf(
          action({ state: 'rolled_back', rolledBackBy: 'r2', verdict: verdict({ verdict: 'worse' }) }),
          { id: 'r2', state: 'rolled_back' },
        ),
      ).toMatchObject({ verdict: 'reverted', revertedBySourceId: 'r2' });
    });
  });
});
