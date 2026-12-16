import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementGateDecision,
  type PlacementGateResult,
  type PlacementStep,
} from '@betterdb/shared';
import type { RebalancePlan } from '../../anomaly-detection/rebalance-planner';
import {
  cancelledFailure,
  REBALANCE_JOB_LISTING_GRACE_MS,
  type RunNode,
  type RunReport,
} from '../../anomaly-detection/slot-rebalance-run';
import {
  actionRunView,
  budgetUse,
  cooldownSlots,
  followStep,
  nextMove,
  PLACEMENT_APPROVED_BLOCKED_MS,
  PLACEMENT_STEP_BLOCKED_MS,
  PLACEMENT_STEP_PAUSE_MS,
  recoverStep,
  stepAsRun,
  stepsOf,
} from '../placement-steps';

const NOW = Date.UTC(2026, 10, 29, 12, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const move = (targetShardId: string, ranges: Array<[number, number]>, port: number) => ({
  targetShardId,
  targetAddr: `10.0.0.${port}:6379`,
  ranges,
  slotCount: ranges.reduce((total, [start, end]) => total + end - start + 1, 0),
  keyCount: 100 * port,
  cpuUsecPerSecond: 1000,
  shareOfShard: 0.1,
});

const plan = (): RebalancePlan => ({
  kind: 'plan',
  action: 'spread',
  effect: 'resolves',
  sourceShardId: 'src',
  moves: [move('t1', [[0, 9]], 2), move('t2', [[10, 14]], 3), move('t3', [[20, 20]], 4)],
  pinnedSlots: [],
  projection: [
    {
      shardId: 'src',
      nodeAddr: '10.0.0.1:6379',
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

const action = (overrides: Partial<PlacementAction> = {}): PlacementAction => ({
  id: 'a1',
  connectionId: 'seed',
  clusterNodes: ['src', 't1', 't2', 't3'],
  kind: 'spread',
  state: 'running',
  modeAtCreation: 'approve',
  plan: plan(),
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
  verdict: null,
  sourceShardId: 'src',
  rollbackOf: null,
  rolledBackBy: null,
  createdAt: NOW - 10 * MINUTE,
  approvedAt: NOW - 10 * MINUTE,
  startedAt: NOW - 10 * MINUTE,
  endedAt: null,
  verifiedAt: null,
  anomalyEventIds: [],
  message: null,
  ...overrides,
});

const steps = () => stepsOf('a1', plan(), (each) => each.keyCount * 10);

const step = (overrides: Partial<PlacementStep> = {}): PlacementStep => ({
  ...steps()[0],
  ...overrides,
});

const allowed: PlacementGateResult = { allowed: true, blockers: [], warnings: [] };
const blocked: PlacementGateResult = {
  allowed: false,
  blockers: [{ kind: 'budget', scope: 'cluster', message: 'Budget used.' } as never],
  warnings: [],
};

const node = (id: string, slots: number[][]): RunNode => ({
  id,
  role: 'master',
  state: 'healthy',
  slots,
});

const before = (): RunNode[] => [
  node('src', [[0, 100]]),
  node('t1', [[200, 300]]),
  node('t2', [[400, 500]]),
  node('t3', [[600, 700]]),
];

const report = (overrides: Partial<RunReport> = {}): RunReport => ({
  jobViews: [],
  finishedJobs: [],
  failed: [],
  ...overrides,
});

describe('stepsOf', () => {
  it('makes one planned step per target of the plan', () => {
    const made = steps();

    expect(made.map((each) => [each.index, each.targetShardId, each.state])).toEqual([
      [0, 't1', 'planned'],
      [1, 't2', 'planned'],
      [2, 't3', 'planned'],
    ]);
    expect(made[0]).toMatchObject({
      actionId: 'a1',
      sourceNodeId: 'src',
      targetNodeId: 't1',
      targetAddr: '10.0.0.2:6379',
      ranges: [[0, 9]],
      slotsMoved: 10,
      keysMoved: 200,
      bytesEstimated: 2000,
      slotCpuBefore: 1000,
      jobsBefore: null,
      job: null,
      sendingAt: null,
      claimOrder: null,
    });
  });
});

describe('budgetUse', () => {
  it('counts sent steps of the last hour, a step still sending included', () => {
    const used = budgetUse(
      [
        step({ state: 'sending', sendingAt: NOW - MINUTE, bytesEstimated: 10 }),
        step({ state: 'done', sendingAt: NOW - 30 * MINUTE, bytesEstimated: 20 }),
        step({ state: 'failed', sendingAt: NOW - 59 * MINUTE, bytesEstimated: 40 }),
        step({ state: 'done', sendingAt: NOW - 61 * MINUTE, bytesEstimated: 80 }),
        step({ state: 'planned', bytesEstimated: 160 }),
        step({ state: 'cancelled', bytesEstimated: 320 }),
      ],
      NOW,
    );

    expect(used).toEqual({ jobsUsed: 3, bytesUsed: 70 });
  });
});

describe('cooldownSlots', () => {
  const settings = { ...defaultPlacementSettings(), slotCooldownDays: 7, noReturnDays: 3 };

  it('puts the slots of done steps inside the cooldown, a rollback step included', () => {
    const rollback = step({
      actionId: 'rollback-1',
      sourceNodeId: 't1',
      targetNodeId: 'src',
      targetShardId: 'src',
      ranges: [[30, 31]],
      state: 'done',
      endedAt: NOW - DAY,
    });
    const { cooldown, noReturn } = cooldownSlots(
      [
        step({ state: 'done', endedAt: NOW - 6 * DAY, ranges: [[0, 1]] }),
        step({ state: 'done', endedAt: NOW - 8 * DAY, ranges: [[5, 5]] }),
        step({ state: 'failed', endedAt: NOW - DAY, ranges: [[7, 7]] }),
        rollback,
      ],
      settings,
      NOW,
    );

    expect([...cooldown].sort((a, b) => a - b)).toEqual([0, 1, 30, 31]);
    expect(noReturn.get(30)).toEqual(new Set(['t1']));
    expect(noReturn.has(0)).toBe(false);
  });
});

describe('nextMove', () => {
  const nodes = before();

  it('sends the first planned step when the gate allows it', () => {
    const result = nextMove(action({ state: 'approved' }), steps(), {
      gate: allowed,
      nodes,
      now: NOW,
    });

    expect(result).toEqual({ kind: 'send', step: steps()[0] });
  });

  it('waits while a step is sending or running', () => {
    const [first, ...rest] = steps();

    expect(
      nextMove(action(), [{ ...first, state: 'running' }, ...rest], {
        gate: allowed,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'wait', reason: 'running' });
  });

  it('pauses 120 s after the last step ended', () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - PLACEMENT_STEP_PAUSE_MS + 1 };

    expect(nextMove(action(), [done, ...rest], { gate: allowed, nodes, now: NOW })).toEqual({
      kind: 'wait',
      reason: 'pause',
    });
    expect(
      nextMove(action(), [{ ...done, endedAt: NOW - PLACEMENT_STEP_PAUSE_MS }, ...rest], {
        gate: allowed,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'send', step: rest[0] });
  });

  it('waits on the gate, then verifies after 30 minutes blocked', () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 40 * MINUTE };
    const since = (at: number) =>
      action({ gateDecisions: [{ at, stepIndex: 1, result: blocked }] });

    expect(
      nextMove(since(NOW - PLACEMENT_STEP_BLOCKED_MS + 1), [done, ...rest], {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'wait', reason: 'gate' });
    expect(
      nextMove(since(NOW - PLACEMENT_STEP_BLOCKED_MS), [done, ...rest], {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'verify' });
  });

  it('sends the planned step the runner checked, when it went past one held by its own target', () => {
    const [first, second, third] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 10 * MINUTE };

    expect(
      nextMove(action(), [done, second, third], { gate: allowed, nodes, now: NOW, stepIndex: 2 }),
    ).toEqual({ kind: 'send', step: third });
    // A step that is no longer planned falls back to the first planned one.
    expect(
      nextMove(action(), [done, second, { ...third, state: 'done' as const }], {
        gate: allowed,
        nodes,
        now: NOW,
        stepIndex: 2,
      }),
    ).toEqual({ kind: 'send', step: second });
  });

  it('counts the blocked time from the first of the latest blocked decisions', () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 50 * MINUTE };
    const decisions = [
      { at: NOW - 45 * MINUTE, stepIndex: 1, result: blocked },
      { at: NOW - 40 * MINUTE, stepIndex: 1, result: allowed },
      { at: NOW - 20 * MINUTE, stepIndex: 1, result: blocked },
    ];

    expect(
      nextMove(action({ gateDecisions: decisions }), [done, ...rest], {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'wait', reason: 'gate' });
  });

  it("counts a step's blocked time from its own decisions when other steps' decisions come between", () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 50 * MINUTE };
    const givenBack = { allowed: false, blockers: blocked.blockers, warnings: [] };
    // Step 1 is held by its target's memory; step 2 goes ahead and the budget recount keeps giving it back.
    const decisions = [31, 30, 29, 28].flatMap((minutes): PlacementGateDecision[] => [
      { at: NOW - minutes * MINUTE, stepIndex: 1, result: blocked },
      { at: NOW - minutes * MINUTE, stepIndex: 2, result: givenBack, givenBack: true },
    ]);

    expect(
      nextMove(action({ gateDecisions: decisions }), [done, ...rest], {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'verify' });
  });

  it('starts the wait of a held step over once another step was let go ahead', () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 50 * MINUTE };
    const decisions = [
      { at: NOW - 45 * MINUTE, stepIndex: 1, result: blocked },
      { at: NOW - 40 * MINUTE, stepIndex: 2, result: allowed },
      { at: NOW - 20 * MINUTE, stepIndex: 1, result: blocked },
    ];

    expect(
      nextMove(action({ gateDecisions: decisions }), [done, ...rest], {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'wait', reason: 'gate' });
  });

  it('expires an approved action blocked for 15 minutes', () => {
    const approved = (at: number) =>
      action({ state: 'approved', gateDecisions: [{ at, stepIndex: 0, result: blocked }] });

    expect(
      nextMove(approved(NOW - PLACEMENT_APPROVED_BLOCKED_MS + 1), steps(), {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'wait', reason: 'gate' });
    expect(
      nextMove(approved(NOW - PLACEMENT_APPROVED_BLOCKED_MS), steps(), {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({
      kind: 'expire',
      message: 'The gate stayed closed for 15 minutes after approval.',
    });
  });

  it('expires a running action blocked for 30 minutes before any step moved slots', () => {
    const blockedSince = action({
      gateDecisions: [{ at: NOW - PLACEMENT_STEP_BLOCKED_MS, stepIndex: 0, result: blocked }],
    });

    expect(nextMove(blockedSince, steps(), { gate: blocked, nodes, now: NOW })).toEqual({
      kind: 'expire',
      message: 'The gate stayed closed for 30 minutes before any step moved slots.',
    });
  });

  it('counts the blocked time only from decisions on the step it is about to send', () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 10 * MINUTE };
    const decisions = [
      { at: NOW - 50 * MINUTE, stepIndex: 0, result: blocked },
      { at: NOW - 5 * MINUTE, stepIndex: 1, result: blocked },
    ];

    expect(
      nextMove(action({ gateDecisions: decisions }), [done, ...rest], {
        gate: blocked,
        nodes,
        now: NOW,
      }),
    ).toEqual({ kind: 'wait', reason: 'gate' });
  });

  it('waits out the pause before it reads where the slots are', () => {
    const [first, ...rest] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - MINUTE };

    expect(nextMove(action(), [done, ...rest], { gate: allowed, nodes: [], now: NOW })).toEqual({
      kind: 'wait',
      reason: 'pause',
    });
  });

  it('drops a planned step whose slots left the source', () => {
    const [first, second, third] = steps();
    const done = { ...first, state: 'done' as const, endedAt: NOW - 10 * MINUTE };
    const moved = [
      node('src', [
        [0, 9],
        [20, 100],
      ]),
      ...before().slice(1),
    ];

    expect(
      nextMove(action(), [done, second, third], { gate: allowed, nodes: moved, now: NOW }),
    ).toEqual({
      kind: 'drop',
      step: second,
      message: 'Slots 10-14 left the source before this step was sent.',
    });
  });

  it('verifies once no step is left and one moved slots', () => {
    const [first, second, third] = steps();

    expect(
      nextMove(
        action(),
        [
          { ...first, state: 'done', endedAt: NOW - 10 * MINUTE },
          { ...second, state: 'cancelled', endedAt: NOW - 9 * MINUTE },
          { ...third, state: 'done', endedAt: NOW - 8 * MINUTE },
        ],
        { gate: blocked, nodes, now: NOW },
      ),
    ).toEqual({ kind: 'verify' });
  });

  it('fails when a step failed or nothing moved', () => {
    const [first, second, third] = steps();

    expect(
      nextMove(
        action(),
        [
          { ...first, state: 'failed', job: { state: 'failed', message: 'target busy' } },
          second,
          third,
        ],
        { gate: allowed, nodes, now: NOW },
      ),
    ).toEqual({ kind: 'fail', message: 'target busy' });
    expect(
      nextMove(
        action(),
        [first, second, third].map((each) => ({ ...each, state: 'cancelled' as const })),
        { gate: allowed, nodes, now: NOW },
      ),
    ).toEqual({ kind: 'fail', message: 'No step moved any slots.' });
  });
});

describe('followStep', () => {
  const sent = step({
    state: 'running',
    jobsBefore: ['old'],
    sendingAt: NOW - 20_000,
    startedAt: NOW - 19_000,
    job: { state: 'starting' },
  });

  it('records the listed job, then ends done once the target owns the slots', () => {
    const listed = followStep(
      sent,
      report({
        jobViews: [
          {
            jobName: 'j1',
            sourceNodeId: 'src',
            targetNodeId: 't1',
            slotRange: '0-9',
            phase: 'syncing',
          },
        ],
      }),
      before(),
      NOW,
    );

    expect(listed).toMatchObject({
      state: 'running',
      job: { jobName: 'j1', state: 'running', phase: 'syncing' },
      endedAt: null,
    });

    const moved = [node('src', [[10, 100]]), node('t1', [[0, 9]]), ...before().slice(2)];
    const done = followStep(listed, report(), moved, NOW + 5000);

    expect(done).toMatchObject({ state: 'done', job: { jobName: 'j1', state: 'succeeded' } });
    expect(done.endedAt).toBe(NOW + 5000);
  });

  it('ends failed with the message the server gave', () => {
    const failed = followStep(
      { ...sent, job: { jobName: 'j1', state: 'running' } },
      report({ failed: [{ jobName: 'j1', message: 'target is full' }] }),
      before(),
      NOW,
    );

    expect(failed).toMatchObject({
      state: 'failed',
      job: { jobName: 'j1', state: 'failed', message: 'target is full' },
      endedAt: NOW,
    });
  });
});

describe('stepAsRun', () => {
  it('reports an ended step with its end time and outcome', () => {
    const failed = step({
      state: 'failed',
      sendingAt: NOW - 2 * DAY,
      endedAt: NOW - DAY,
      job: { state: 'failed', message: 'target refused' },
    });

    expect(stepAsRun(failed)).toMatchObject({
      state: 'failed',
      endedAt: NOW - DAY,
      jobs: [{ state: 'failed' }],
    });
  });

  it('holds the failure of a step whose cancel has not answered yet', () => {
    const failed = step({
      state: 'failed',
      sendingAt: NOW - 2 * MINUTE,
      endedAt: NOW - MINUTE,
      cancelRequestedAt: NOW - 2 * MINUTE,
      job: { jobName: 'job-1', state: 'failed', message: 'target refused' },
    });

    expect(
      cancelledFailure(
        stepAsRun(failed),
        { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slots: '0-9' },
        NOW,
      ),
    ).toBe('cancel_pending');
  });

  it('reads the failure of a step whose guard cancel may have been sent as cancelled', () => {
    const running = step({
      state: 'running',
      sendingAt: NOW - 2 * MINUTE,
      cancelRequestedAt: NOW - 2_000,
      cancelMaybeSentAt: NOW - 2_000,
      failedBeforeCancel: [],
      job: { jobName: 'job-1', state: 'running' },
    });
    const failure = { jobName: 'job-1', message: 'Import cancelled by the source.' };

    expect(
      cancelledFailure(
        stepAsRun(running),
        { jobName: 'job-1', sourceNodeId: 'src', targetNodeId: 't1', slots: '0-9' },
        NOW,
      ),
    ).toBe('cancelled');
    expect(followStep(running, report({ failed: [failure] }), before(), NOW)).toMatchObject({
      state: 'cancelled',
      job: { jobName: 'job-1', state: 'cancelled' },
    });
  });

  it('lets a later failure of the same move through once the cancelled step ended', () => {
    const cancelled = step({
      state: 'cancelled',
      sendingAt: NOW - 2 * DAY,
      endedAt: NOW - DAY,
      cancelRequestedAt: NOW - 2 * DAY,
      cancelAcceptedAt: NOW - 2 * DAY,
      job: { state: 'cancelled' },
    });

    expect(
      cancelledFailure(
        stepAsRun(cancelled),
        { sourceNodeId: 'src', targetNodeId: 't1', slots: '0-9' },
        NOW,
      ),
    ).toBeUndefined();
  });
});

describe('recoverStep', () => {
  const sending = step({ state: 'sending', jobsBefore: ['old'], sendingAt: NOW - 90_000 });

  it('adopts the listed job that matches the step', () => {
    const recovered = recoverStep(
      sending,
      report({
        jobViews: [{ jobName: 'j7', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
      }),
      before(),
      NOW,
    );

    expect(recovered).toMatchObject({ state: 'running', job: { jobName: 'j7', state: 'running' } });
    expect(recovered.startedAt).toBe(NOW);
  });

  it('ignores a job listed before the step was sent', () => {
    const recovered = recoverStep(
      sending,
      report({
        jobViews: [{ jobName: 'old', sourceNodeId: 'src', targetNodeId: 't1', slotRange: '0-9' }],
      }),
      before(),
      NOW,
    );

    expect(recovered).toMatchObject({
      state: 'failed',
      job: { state: 'failed', message: 'No job found after a restart.' },
    });
  });

  it('marks the step done when the slots are on the target', () => {
    const moved = [node('src', [[10, 100]]), node('t1', [[0, 9]]), ...before().slice(2)];

    expect(recoverStep(sending, report(), moved, NOW)).toMatchObject({
      state: 'done',
      job: { state: 'succeeded' },
      endedAt: NOW,
    });
  });

  it('marks the step failed when no job is found and the source still owns the slots', () => {
    expect(recoverStep(sending, report(), before(), NOW)).toMatchObject({
      state: 'failed',
      job: { state: 'failed', message: 'No job found after a restart.' },
      endedAt: NOW,
    });
  });

  it('leaves the step for later when the migrations on its source could not be read', () => {
    const unread = report({ complete: false, jobsReadNodeIds: ['t1'] });

    expect(recoverStep(sending, unread, before(), NOW)).toEqual({
      ...sending,
      job: { state: 'starting', unreadSince: NOW },
    });
  });

  it('starts the unread grace at this send, not at a try that never reached the server', () => {
    const unread = report({ complete: false, jobsReadNodeIds: ['t1'] });
    const retried = {
      ...sending,
      job: { state: 'planned', message: 'Could not connect.', unreadSince: NOW - 10 * 60_000 },
    } as PlacementStep;

    expect(recoverStep(retried, unread, before(), NOW)).toMatchObject({
      state: 'sending',
      job: { unreadSince: NOW },
    });
  });

  it('leaves the step for later when the migrations on its target could not be read', () => {
    const unread = report({ complete: false, jobsReadNodeIds: ['src'] });

    expect(recoverStep(sending, unread, before(), NOW)).toMatchObject({
      state: 'sending',
      job: { unreadSince: NOW },
    });
  });

  it('gives up on a step whose source stayed unread past the listing grace', () => {
    const unread = report({ complete: false, jobsReadNodeIds: ['t1'] });
    const waiting = (since: number) =>
      ({ ...sending, job: { state: 'starting', unreadSince: since } }) as PlacementStep;

    expect(
      recoverStep(waiting(NOW - REBALANCE_JOB_LISTING_GRACE_MS + 1), unread, before(), NOW),
    ).toMatchObject({ state: 'sending' });
    expect(
      recoverStep(waiting(NOW - REBALANCE_JOB_LISTING_GRACE_MS), unread, before(), NOW),
    ).toMatchObject({
      state: 'failed',
      job: { state: 'unknown', message: "The cluster could not be read to find this step's job." },
      endedAt: NOW,
    });
  });

  it('still fails a step whose source and target were both read on a partial report', () => {
    const partial = report({ complete: false, jobsReadNodeIds: ['src', 't1'] });

    expect(recoverStep(sending, partial, before(), NOW)).toMatchObject({ state: 'failed' });
  });

  it('leaves a running step with no job name alone while it is inside the listing grace', () => {
    const running = step({
      state: 'running',
      sendingAt: NOW - 10_000,
      startedAt: NOW - 9_000,
      job: { state: 'starting' },
    });

    // Still waiting for the job, but a restart has lost sight of when its snapshot starts.
    expect(recoverStep(running, report(), before(), NOW)).toEqual({
      ...running,
      job: { state: 'starting', snapshotUntimed: true },
    });
    expect(recoverStep(running, report(), before(), NOW + 50_000)).toMatchObject({
      state: 'failed',
      job: { message: 'No job found after a restart.' },
    });
  });
});

describe('actionRunView', () => {
  it('shows the action as a run with one job per step', () => {
    const [first, second, third] = steps();
    const view = actionRunView(action({ startedAt: NOW - 5 * MINUTE }), [
      {
        ...first,
        state: 'done',
        job: { jobName: 'j1', state: 'succeeded' },
        endedAt: NOW - MINUTE,
      },
      { ...second, state: 'running', job: { jobName: 'j2', state: 'running', phase: 'syncing' } },
      third,
    ]);

    expect(view).toEqual({
      actionId: 'a1',
      sourceShardId: 'src',
      sourceAddr: '10.0.0.1:6379',
      startedBy: { userId: 'u1', email: 'ops@example.com' },
      startedAt: NOW - 5 * MINUTE,
      projectedRatio: 1.2,
      jobs: [
        {
          targetShardId: 't1',
          targetAddr: '10.0.0.2:6379',
          ranges: [[0, 9]],
          state: 'succeeded',
          jobName: 'j1',
        },
        {
          targetShardId: 't2',
          targetAddr: '10.0.0.3:6379',
          ranges: [[10, 14]],
          state: 'running',
          jobName: 'j2',
          phase: 'syncing',
        },
        { targetShardId: 't3', targetAddr: '10.0.0.4:6379', ranges: [[20, 20]], state: 'planned' },
      ],
      state: 'running',
    });
  });

  it('hides anonymous and system actors and carries the measured outcome', () => {
    const outcome = { projectedRatio: 1.2, actualRatio: 1.3, measuredAt: NOW };
    const view = actionRunView(
      action({
        state: 'succeeded',
        endedAt: NOW - MINUTE,
        approvedBy: {
          source: 'system',
          userId: 'system:placement',
          email: 'placement-autopilot',
          via: 'system',
          tokenId: null,
        },
        verdict: { outcome },
      }),
      steps().map((each) => ({ ...each, state: 'done' as const, job: { state: 'succeeded' } })),
    );

    expect(view).toMatchObject({
      startedBy: { userId: null, email: null },
      state: 'succeeded',
      endedAt: NOW - MINUTE,
      outcome,
    });
  });
  it('shows a node CPU verdict as the measured outcome of the run', () => {
    const verdict = {
      verdict: 'pass',
      projectedDrop: 1,
      actualDrop: 1,
      nodeRatioBefore: 2.5,
      projectedNodeRatio: 1.3,
      measuredNodeRatio: 1.4,
      worse: [],
      carried: [],
    };
    const done = steps().map((each) => ({ ...each, state: 'done' as const }));

    expect(
      actionRunView(action({ state: 'succeeded', verdict, verifiedAt: NOW }), done),
    ).toMatchObject({
      outcome: { projectedRatio: 1.3, actualRatio: 1.4, measuredAt: NOW },
    });
    const unread = actionRunView(
      action({
        state: 'inconclusive',
        verdict: { ...verdict, verdict: 'inconclusive', reason: 'no_samples' },
        verifiedAt: NOW,
      }),
      done,
    );
    expect(unread.outcome).toBeUndefined();
    expect(unread.outcomeUnavailable).toBe(true);
  });

  it.each(['node_unlisted', 'cluster_moved'] as const)(
    'shows a move that could not be judged (%s) as unjudged, with why',
    (reason) => {
      const view = actionRunView(
        action({
          state: 'inconclusive',
          verdict: {
            verdict: 'inconclusive',
            reason,
            projectedNodeRatio: 1.3,
            measuredNodeRatio: 2.4,
            windowMinutes: 59,
          },
          verifiedAt: NOW,
        }),
        steps().map((each) => ({ ...each, state: 'done' as const })),
      );

      expect(view.outcome).toBeUndefined();
      expect(view).toMatchObject({
        outcomeUnavailable: true,
        verdict: 'inconclusive',
        verdictReason: reason,
      });
    },
  );

  it('shows a worse move that was kept as worse, without the measured ratio', () => {
    const view = actionRunView(
      action({
        state: 'succeeded',
        verdict: {
          verdict: 'worse',
          projectedNodeRatio: 1.3,
          measuredNodeRatio: 0,
          worse: [{ nodeId: 't1', rule: 'ping', value: 80, limit: 50 }],
          windowMinutes: 59,
        },
        verifiedAt: NOW,
      }),
      steps().map((each) => ({ ...each, state: 'done' as const })),
    );

    expect(view.outcome).toBeUndefined();
    expect(view.outcomeUnavailable).toBeUndefined();
    expect(view.verdict).toBe('worse');
  });

  it('says a rollback was requested of a worse move once one was', () => {
    const worse = {
      state: 'succeeded' as const,
      verdict: { verdict: 'worse', projectedNodeRatio: 1.3, measuredNodeRatio: 0, worse: [] },
      verifiedAt: NOW,
    };
    const done = steps().map((each) => ({ ...each, state: 'done' as const }));

    expect(actionRunView(action({ ...worse, rolledBackBy: 'r1' }), done)).toMatchObject({
      verdict: 'worse',
      rollbackRequested: true,
    });
    expect(actionRunView(action(worse), done).rollbackRequested).toBeUndefined();
  });

  it.each([
    ['rolling_back', 'rolling_back', 'running'],
    ['rolled_back', 'cancelled', 'done'],
    ['rollback_failed', 'failed', 'failed'],
    ['rollback_blocked', 'failed', 'blocked'],
  ] as const)('shows a %s move as a %s run whose rollback is %s', (state, run, rollback) => {
    const done = steps().map((each) => ({ ...each, state: 'done' as const }));
    const view = actionRunView(
      action({
        state,
        verdict: { verdict: 'worse', worse: [] },
        verifiedAt: NOW,
        rolledBackBy: 'r1',
      }),
      done,
    );

    expect(view).toMatchObject({ state: run, rollback, verdict: 'worse' });
  });

  it('shows the rollback of a blocked move as done once its linked rollback moved it back', () => {
    const done = steps().map((each) => ({ ...each, state: 'done' as const }));
    const view = actionRunView(
      action({
        state: 'rollback_blocked',
        verdict: { verdict: 'worse', worse: [] },
        verifiedAt: NOW,
        rolledBackBy: 'r2',
      }),
      done,
      'rolled_back',
    );

    expect(view).toMatchObject({ state: 'cancelled', rollback: 'done' });
  });

  it.each([
    ['rolled_back', 'cancelled', 'done'],
    ['rollback_failed', 'failed', 'failed'],
    ['rollback_blocked', 'failed', 'blocked'],
    ['expired', 'failed', 'blocked'],
    ['aborted', 'failed', 'failed'],
    ['failed', 'failed', 'failed'],
  ] as const)(
    'shows a rolling_back move whose linked rollback ended %s as a %s run',
    (linked, run, rollback) => {
      const done = steps().map((each) => ({ ...each, state: 'done' as const }));
      const view = actionRunView(
        action({
          state: 'rolling_back',
          verdict: { verdict: 'worse', worse: [] },
          verifiedAt: NOW,
          rolledBackBy: 'r1',
        }),
        done,
        linked,
      );

      expect(view).toMatchObject({ state: run, rollback, verdict: 'worse' });
    },
  );

  it('keeps the state of a move that passed once its rollback by hand ended', () => {
    const done = steps().map((each) => ({ ...each, state: 'done' as const }));
    const view = actionRunView(
      action({
        state: 'succeeded',
        verdict: { verdict: 'pass', worse: [] },
        verifiedAt: NOW,
        rolledBackBy: 'r1',
      }),
      done,
      'rolled_back',
    );

    expect(view).toMatchObject({ state: 'succeeded', rollback: 'done' });
  });

  it('leaves out the rollback of a move that was not rolled back', () => {
    expect(actionRunView(action({ state: 'succeeded' }), steps()).rollback).toBeUndefined();
  });

  it('says a move did not help as projected next to its ratios', () => {
    const view = actionRunView(
      action({
        state: 'ineffective',
        verdict: { verdict: 'ineffective', projectedNodeRatio: 1.3, measuredNodeRatio: 2.4 },
        verifiedAt: NOW,
      }),
      steps().map((each) => ({ ...each, state: 'done' as const })),
    );

    expect(view).toMatchObject({
      outcome: { projectedRatio: 1.3, actualRatio: 2.4, measuredAt: NOW },
      verdict: 'ineffective',
    });
  });
});

describe('export buffer fields', () => {
  const exportFields = {
    exportPeakBytes: 50_000_000,
    exportDisconnectsBefore: 3,
    snapshotEndedAt: NOW - 1_000,
    snapshotMs: 40_000,
    exportOverrun: { evidence: 'counter' as const, hardBytes: 268_435_456, peakBytes: 1 },
  };
  const running = (job: PlacementStep['job']) =>
    step({
      state: 'running',
      jobsBefore: [],
      sendingAt: NOW - 60_000,
      startedAt: NOW - 59_000,
      job,
    });
  const view = (phase: string, remainingReplBytes?: number) => ({
    jobName: 'j1',
    sourceNodeId: 'src',
    targetNodeId: 't1',
    slotRange: '0-9',
    phase,
    ...(remainingReplBytes === undefined ? {} : { remainingReplBytes }),
  });

  it('followStep keeps every export field across a follow that rebuilds the job', () => {
    const followed = followStep(
      running({ jobName: 'j1', state: 'running', phase: 'replicating', ...exportFields }),
      report({ jobViews: [view('replicating')] }),
      before(),
      NOW,
    );

    expect(followed.state).toBe('running');
    expect(followed.job).toMatchObject(exportFields);
  });

  it('followStep keeps the export fields when the step ends', () => {
    const failed = followStep(
      running({ jobName: 'j1', state: 'running', ...exportFields }),
      report({ failed: [{ jobName: 'j1', message: 'Connection lost to target.' }] }),
      before(),
      NOW,
    );

    expect(failed).toMatchObject({ state: 'failed', job: exportFields });
  });

  it('followStep takes the larger of the stored peak and the listed remaining bytes', () => {
    const job = { jobName: 'j1', state: 'running', phase: 'snapshotting', exportPeakBytes: 100 };
    const higher = followStep(
      running(job),
      report({ jobViews: [view('snapshotting', 900)] }),
      before(),
      NOW,
    );
    const lower = followStep(
      running(job),
      report({ jobViews: [view('snapshotting', 50)] }),
      before(),
      NOW,
    );

    expect(higher.job?.exportPeakBytes).toBe(900);
    expect(lower.job?.exportPeakBytes).toBe(100);
  });

  it('followStep times the snapshot from the last read before it, past a wait to start', () => {
    const follow = (from: PlacementStep, phase: string, at: number) =>
      followStep(from, report({ jobViews: [view(phase)] }), before(), at);
    const waiting = follow(
      running({ jobName: 'j1', state: 'running' }),
      'waiting-to-snapshot',
      NOW,
    );
    const waited = follow(waiting, 'waiting-to-snapshot', NOW + 55_000);
    const started = follow(waited, 'snapshotting', NOW + 60_000);
    const still = follow(started, 'snapshotting', NOW + 65_000);
    const left = follow(still, 'replicating', NOW + 80_000);

    expect(still.job?.snapshotStartedAt).toBe(NOW + 55_000);
    expect(left.job).toMatchObject({ snapshotEndedAt: NOW + 80_000, snapshotMs: 25_000 });
  });

  const exporting = (phase: string) => ({ ...view(phase), state: 'migrating' as const });
  const importing = (phase: string) => ({
    ...view(phase, 900),
    state: 'importing' as const,
  });

  it.each(['export first', 'import first'])(
    'followStep times the snapshot from the source view, listed %s',
    (order) => {
      const follow = (from: PlacementStep, source: string, target: string, at: number) => {
        const views = [exporting(source), importing(target)];
        if (order === 'import first') views.reverse();
        return followStep(from, report({ jobViews: views }), before(), at);
      };
      const started = follow(
        running({ jobName: 'j1', state: 'running', snapshotStartAfter: NOW - 5_000 }),
        'snapshotting',
        'receiving-snapshot',
        NOW,
      );
      const still = follow(started, 'snapshotting', 'receiving-snapshot', NOW + 30_000);
      const left = follow(still, 'replicating', 'receiving-snapshot', NOW + 40_000);

      expect(still.job?.snapshotMs).toBeUndefined();
      expect(left.job).toMatchObject({ snapshotStartedAt: NOW - 5_000, snapshotMs: 45_000 });
      expect(left.job?.exportPeakBytes).toBeUndefined();
    },
  );

  it('followStep keeps a buffer read as empty', () => {
    const followed = followStep(
      running({ jobName: 'j1', state: 'running' }),
      report({ jobViews: [view('snapshotting', 0)] }),
      before(),
      NOW,
    );

    expect(followed.job?.exportPeakBytes).toBe(0);
  });

  const adopting = () =>
    step({
      state: 'sending',
      jobsBefore: ['old'],
      sendingAt: NOW - 90_000,
      job: { state: 'starting' },
    });
  const recovered = (from: PlacementStep, phase: string) =>
    recoverStep(from, report({ jobViews: [view(phase)] }), before(), NOW);

  it('recoverStep never times a job it first sees snapshotting', () => {
    const adopted = recovered(adopting(), 'snapshotting');
    const left = followStep(
      adopted,
      report({ jobViews: [view('replicating')] }),
      before(),
      NOW + 30_000,
    );

    expect(adopted.job?.snapshotUntimed).toBe(true);
    expect(left.job?.snapshotUntimed).toBe(true);
    expect(left.job?.snapshotStartedAt).toBeUndefined();
    expect(left.job?.snapshotMs).toBeUndefined();
  });

  it('recoverStep times a job it adopts while it still waits to snapshot', () => {
    expect(recovered(adopting(), 'waiting-to-snapshot').job?.snapshotUntimed).toBeUndefined();
  });

  it('recoverStep marks a running job untimed when a restart missed the start of its snapshot', () => {
    const missed = recovered(running({ jobName: 'j1', state: 'running' }), 'snapshotting');
    const seen = running({ jobName: 'j1', state: 'running', snapshotStartedAt: NOW - 20_000 });

    expect(missed.job?.snapshotUntimed).toBe(true);
    expect(recovered(seen, 'snapshotting')).toBe(seen);
  });

  it('followStep starts the clock when the read of a waiting view was started', () => {
    const follow = (from: PlacementStep, phase: string, at: number, readFrom: number) =>
      followStep(from, report({ jobViews: [view(phase)] }), before(), at, readFrom);
    const sent = running({ jobName: 'j1', state: 'running', snapshotStartAfter: NOW - 5_000 });
    // Read at 0 s and handled at 4 s; the snapshot runs from 1 s to 21 s.
    const waiting = follow(sent, 'waiting-to-snapshot', NOW + 4_000, NOW);
    const started = follow(waiting, 'snapshotting', NOW + 6_000, NOW + 5_000);
    const left = follow(started, 'replicating', NOW + 22_000, NOW + 21_000);

    expect(left.job?.snapshotMs).toBe(22_000);
  });

  it('never moves the start back for a read older than the send', () => {
    const sent = running({ jobName: 'j1', state: 'running', snapshotStartAfter: NOW - 1_000 });
    const stale = report({ jobViews: [view('waiting-to-snapshot')] });

    expect(followStep(sent, stale, before(), NOW, NOW - 9_000).job?.snapshotStartAfter).toBe(
      NOW - 1_000,
    );
    expect(recoverStep(sent, stale, before(), NOW, NOW - 9_000).job?.snapshotStartAfter).toBe(
      NOW - 1_000,
    );
  });

  it('recoverStep keeps the clock of a running step it finds by its slots, still waiting', () => {
    const unnamed = running({ state: 'starting', snapshotStartAfter: NOW - 60_000 });
    const adopted = recoverStep(
      unnamed,
      report({ jobViews: [exporting('waiting-to-snapshot')] }),
      before(),
      NOW,
      NOW - 2_000,
    );
    const follow = (from: PlacementStep, phase: string, at: number) =>
      followStep(from, report({ jobViews: [exporting(phase)] }), before(), at);
    const left = follow(follow(adopted, 'snapshotting', NOW + 5_000), 'replicating', NOW + 30_000);

    expect(adopted.job).toMatchObject({ jobName: 'j1', snapshotStartAfter: NOW - 2_000 });
    expect(left.job?.snapshotMs).toBe(32_000);
  });

  it.each([
    ['already snapshotting', [exporting('snapshotting')]],
    ['listed only by its target', [importing('waiting-to-snapshot')]],
    ['not listed', []],
  ])('recoverStep leaves an unnamed running step untimed when its job is %s', (_, jobViews) => {
    const unnamed = running({ state: 'starting', snapshotStartAfter: NOW - 60_000 });

    expect(recoverStep(unnamed, report({ jobViews }), before(), NOW).job?.snapshotUntimed).toBe(
      true,
    );
  });

  it('recoverStep never times a running job it finds no view of', () => {
    const lost = recoverStep(
      running({ jobName: 'j1', state: 'running', snapshotStartAfter: NOW - 60_000 }),
      report(),
      before(),
      NOW,
    );
    const later = followStep(
      lost,
      report({ jobViews: [view('snapshotting')] }),
      before(),
      NOW + 30_000,
    );

    expect(lost.job?.snapshotUntimed).toBe(true);
    expect(later.job?.snapshotStartedAt).toBeUndefined();
  });

  it('recoverStep keeps them too', () => {
    const adopting = step({
      state: 'sending',
      jobsBefore: ['old'],
      sendingAt: NOW - 90_000,
      job: { state: 'starting', ...exportFields },
    });
    const adopted = recoverStep(
      adopting,
      report({ jobViews: [view('snapshotting')] }),
      before(),
      NOW,
    );
    const failed = recoverStep(
      adopting,
      report({
        failed: [
          {
            jobName: 'j9',
            message: 'x',
            sourceNodeId: 'src',
            targetNodeId: 't1',
            slotRange: '0-9',
          },
        ],
      }),
      before(),
      NOW,
    );
    const lost = recoverStep(adopting, report(), before(), NOW);

    expect(adopted).toMatchObject({ state: 'running', job: exportFields });
    expect(failed).toMatchObject({ state: 'failed', job: exportFields });
    expect(lost).toMatchObject({ state: 'failed', job: exportFields });
  });
});
