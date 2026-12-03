import {
  DEFAULT_PLACEMENT_SETTINGS,
  PLACEMENT_TERMINAL_STATES,
  type PlacementAction,
  type PlacementGateResult,
  type PlacementSettings,
  type PlacementStep,
  type PlacementVerdict,
} from '@betterdb/shared';
import {
  type Clock,
  EmulatedCluster,
  EmulatedPort,
  type PortOptions,
  PlacementWorld,
  type SentCommand,
} from './executor';
import { type LoadModel, evenShards } from './model';
import {
  MemoryAdapter,
  PLACEMENT_BUDGET_WINDOW_MS,
  PLACEMENT_GUARD_PING_MS,
  PlacementRunner,
  REBALANCE_FOLLOW_MS,
  nodeCpuBeforeOf,
  pingBaselineFrom,
} from './product';
import type { Check, ScenarioResult } from './scenarios';
import { simulate } from './simulate';

const MINUTE_MS = 60_000;
const MIB = 1024 ** 2;
export const RUNNER_START = Date.UTC(2026, 10, 29, 12, 0);
const ACTOR = { userId: 'u1', email: 'ops@example.com', via: 'session' as const, tokenId: null };
const CONNECTIONS = { 'conn-a': 'seed', 'conn-b': 'seed' };

const check = (name: string, pass: boolean, detail: string): Check => ({ name, pass, detail });
const result = (id: string, variant: string, checks: Check[]): ScenarioResult => ({
  id,
  variant,
  checks,
  pass: checks.every((each) => each.pass),
});

export const B7_HOT_SHARDS = [0, 2, 4, 6, 8];

export function b7Model(): LoadModel {
  const shards = evenShards(12);
  return {
    shards,
    baseCpuUsecPerSlot: 60,
    baseBytesPerSlot: 400,
    keysPerSlot: 200,
    hotSlots: B7_HOT_SHARDS.flatMap((index) =>
      Array.from({ length: 6 }, (_, each) => ({
        slot: shards[index].slots[0] + 100 + each * 50,
        cpuUsecPerSecond: 60_000,
      })),
    ),
  };
}

interface Bench {
  world: PlacementWorld;
  store: MemoryAdapter;
  clock: Clock;
  live: Array<{ runner: PlacementRunner; port: EmulatedPort }>;
  audits: Array<{ userId: unknown; action: string; statusCode: number }>;
}

async function bench(model: LoadModel, settings: PlacementSettings): Promise<Bench> {
  const clock: Clock = { now: RUNNER_START - 6 * MINUTE_MS };
  const cluster = new EmulatedCluster(model, clock);
  const world = new PlacementWorld(cluster, simulate(model, 10), settings);
  const store = new MemoryAdapter();
  await store.initialize();
  world.store = store;
  const created: Bench = { world, store, clock, live: [], audits: [] };
  while (clock.now < RUNNER_START) {
    world.observeEpochs();
    clock.now += 15_000;
  }
  return created;
}

type HoldStep = (action: PlacementAction, step: PlacementStep) => boolean;

const HELD: PlacementGateResult = {
  allowed: false,
  blockers: [{ kind: 'unknown', scope: 'cluster', detail: 'Held back by the benchmark.' }],
  warnings: [],
};

function addRunner(
  created: Bench,
  options: Omit<PortOptions, 'connections'> & { hold?: HoldStep },
): { runner: PlacementRunner; port: EmulatedPort } {
  const port = new EmulatedPort(created.world, { ...options, connections: CONNECTIONS });
  const runner = new PlacementRunner({
    store: created.store,
    port,
    now: () => created.clock.now,
    clock: () => created.clock.now,
    audit: (input) =>
      created.audits.push({
        userId: input.actor.userId,
        action: input.action,
        statusCode: input.statusCode,
      }),
  });
  runner.setGate(
    async (action, step) =>
      options.hold?.(action, step)
        ? HELD
        : created.world.gate(
            runner,
            step.sourceNodeId,
            [step.targetNodeId],
            1,
            action.id,
            step.bytesEstimated,
            action.kind === 'rollback' ? 'rollback' : 'approve',
            [{ targetShardId: step.targetNodeId, ranges: step.ranges }],
          ),
    async () => ({
      settings: created.world.settings,
      version: 0,
      invalid: null,
      mode: 'approve' as const,
    }),
  );
  port.runner = runner;
  created.world.runners.push(runner);
  const entry = { runner, port };
  created.live.push(entry);
  return entry;
}

function killRunner(created: Bench, runner: PlacementRunner): void {
  created.live = created.live.filter((each) => each.runner !== runner);
  created.world.runners.splice(created.world.runners.indexOf(runner), 1);
}

async function settle(): Promise<void> {
  for (let round = 0; round < 20; round++) await new Promise((resolve) => setImmediate(resolve));
}

async function runFor(
  created: Bench,
  minutes: number,
  each?: (now: number) => Promise<void | boolean>,
): Promise<void> {
  const end = created.clock.now + minutes * MINUTE_MS;
  let polls = 0;
  while (created.clock.now < end) {
    created.clock.now += REBALANCE_FOLLOW_MS;
    created.world.cluster.advance();
    if (++polls % 3 === 0) {
      created.world.observeEpochs();
      created.world.observeNodeCpu();
    }
    await Promise.all(created.live.map(({ port, runner }) => (port.dead ? null : runner.tick())));
    if (each && (await each(created.clock.now)) === true) return;
  }
}

async function runGuarded(
  created: Bench,
  seconds: number,
  each?: (now: number) => Promise<void>,
): Promise<void> {
  const end = created.clock.now + seconds * 1000;
  while (created.clock.now < end) {
    created.clock.now += PLACEMENT_GUARD_PING_MS;
    created.world.cluster.advance();
    if (created.clock.now % 15_000 === 0) {
      created.world.observeEpochs();
      created.world.observeNodeCpu();
    }
    const live = created.live.filter(({ port }) => !port.dead);
    if (created.clock.now % REBALANCE_FOLLOW_MS === 0) {
      await Promise.all(live.map(({ runner }) => runner.tick()));
    }
    await Promise.all(live.map(({ runner }) => runner.guard()));
    if (each) await each(created.clock.now);
  }
}

async function warm(created: Bench): Promise<void> {
  await runFor(created, created.world.settings.verifyMinutes + 1);
}

async function actionsOf(
  store: MemoryAdapter,
): Promise<Array<{ action: PlacementAction; steps: PlacementStep[] }>> {
  const page = await store.listPlacementActions('seed', { limit: 100 });
  const read = await Promise.all(page.items.map((action) => store.getPlacementAction(action.id)));
  return read.flatMap((each) => (each ? [each] : []));
}

const migrations = (sent: readonly SentCommand[]) =>
  sent.filter((each) => each.command === 'MIGRATESLOTS');

function peakPerHour(sent: readonly SentCommand[], value: (each: SentCommand) => number): number {
  let peak = 0;
  for (const last of sent) {
    const inside = sent.filter(
      (each) => each.at <= last.at && each.at >= last.at - PLACEMENT_BUDGET_WINDOW_MS,
    );
    peak = Math.max(
      peak,
      inside.reduce((total, each) => total + value(each), 0),
    );
  }
  return peak;
}

function overlapping(cluster: EmulatedCluster): number {
  const jobs = cluster.jobs;
  return jobs.filter((job, index) =>
    jobs.some(
      (other, at) =>
        at < index &&
        other.startedAt < (job.state === 'running' ? Infinity : job.finishAt) &&
        job.startedAt < (other.state === 'running' ? Infinity : other.finishAt),
    ),
  ).length;
}

async function clickRun(
  created: Bench,
  runner: PlacementRunner,
  connectionId: string,
  sourceShardId: string,
  settings: PlacementSettings,
) {
  const plan = await created.world.planFor(runner, sourceShardId);
  if (!plan) return null;
  return runner.run(
    connectionId,
    sourceShardId,
    plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges })),
    ACTOR,
    { mode: 'approve', settings, version: 1 },
  );
}

const verdictOf = (action: PlacementAction | undefined): PlacementVerdict | null =>
  (action?.verdict as PlacementVerdict | null | undefined) ?? null;

const TERMINAL = new Set<string>(PLACEMENT_TERMINAL_STATES);
const ENDED_STEP = new Set(['done', 'failed', 'cancelled']);

export interface B7Case {
  variant: string;
  settings: PlacementSettings;
  hours: number;
  everyStepSent: boolean;
}

const B7_SETTINGS: PlacementSettings = { ...DEFAULT_PLACEMENT_SETTINGS, autoRollback: false };

export const B7_CASES: B7Case[] = [
  {
    variant: '5 hot shards, 4 jobs per hour',
    settings: B7_SETTINGS,
    hours: 4,
    everyStepSent: true,
  },
  {
    variant: '5 hot shards, 250 MiB per hour',
    settings: {
      ...B7_SETTINGS,
      maxMigrationsPerHour: 10,
      maxBytesPerHour: 250 * MIB,
    },
    hours: 6,
    everyStepSent: false,
  },
];

export async function runB7Case(entry: B7Case): Promise<ScenarioResult> {
  const model = b7Model();
  const created = await bench(model, entry.settings);
  const { runner } = addRunner(created, { name: 'a' });
  const hotShardIds = B7_HOT_SHARDS.map((index) => model.shards[index].nodeId);
  const started = new Set<string>();
  const plannedMoves = created.world.simulation.verdicts.reduce(
    (total, verdict) => total + (verdict.kind === 'plan' ? verdict.moves.length : 0),
    0,
  );
  const blockedBy = new Set<string>();
  await runFor(created, entry.hours * 60, async (now) => {
    if (now % MINUTE_MS !== 0) return;
    for (const shardId of hotShardIds) {
      if (started.has(shardId)) continue;
      const answer = await clickRun(created, runner, 'conn-a', shardId, entry.settings);
      if (answer?.status === 'started') started.add(shardId);
      else if (answer?.status === 'blocked') blockedBy.add(answer.blockedBy);
    }
  });
  const sent = migrations(created.world.sent);
  const peakJobs = peakPerHour(sent, () => 1);
  const peakBytes = peakPerHour(sent, (each) => each.bytes ?? 0);
  const overCap = sent.filter((last) => {
    const before = sent.filter(
      (each) => each.at < last.at && each.at >= last.at - PLACEMENT_BUDGET_WINDOW_MS,
    );
    return (
      before.reduce((total, each) => total + (each.bytes ?? 0), last.bytes ?? 0) >
      entry.settings.maxBytesPerHour
    );
  });
  const actions = await actionsOf(created.store);
  const open = actions.filter(({ action }) => !TERMINAL.has(action.state));
  const stepCount = actions.reduce((total, { steps }) => total + steps.length, 0);
  return result('B7', entry.variant, [
    check(
      `no rolling hour holds more than ${entry.settings.maxMigrationsPerHour} slot moves`,
      peakJobs <= entry.settings.maxMigrationsPerHour,
      `peak ${peakJobs} moves in an hour; ${sent.length} sent over ${entry.hours} h`,
    ),
    check(
      'no slot move takes the estimated bytes of the hour over maxBytesPerHour',
      overCap.length === 0,
      `peak ${(peakBytes / MIB).toFixed(0)} MiB in an hour against ${(entry.settings.maxBytesPerHour / MIB).toFixed(0)} MiB; ${overCap.length} sent over it`,
    ),
    check(
      'one slot migration runs at a time',
      overlapping(created.world.cluster) === 0,
      `${overlapping(created.world.cluster)} jobs overlapped another`,
    ),
    check(
      entry.everyStepSent
        ? 'every hot shard gets its turn and every step of its plan is sent'
        : 'every hot shard gets its turn',
      started.size === hotShardIds.length && (!entry.everyStepSent || sent.length === stepCount),
      `${started.size} of ${hotShardIds.length} shards started; ${sent.length} of ${stepCount} steps sent, the first plans held ${plannedMoves} moves before the jobs left capped them; refusals while waiting: ${[...blockedBy].join(', ') || 'none'}`,
    ),
    check(
      'every action ends, and a step it did not send is cancelled',
      open.length === 0 &&
        actions.every(({ steps }) =>
          steps.every((step) =>
            step.sendingAt === null ? step.state === 'cancelled' : ENDED_STEP.has(step.state),
          ),
        ),
      open.length === 0
        ? `${actions.length} actions: ${actions.map(({ action, steps }) => `${action.state} ${steps.map((step) => step.state).join('/')}`).join(', ')}`
        : `${open.length} still ${open.map(({ action }) => action.state).join(', ')}`,
    ),
  ]);
}

async function startOne(created: Bench, runner: PlacementRunner, shardIndex = 0) {
  const shardId = created.world.cluster.runNodes()[shardIndex].id;
  const answer = await clickRun(created, runner, 'conn-a', shardId, created.world.settings);
  return { shardId, answer };
}

const stepsSent = (sent: readonly SentCommand[]) => migrations(sent).length;

export async function runB11(when: 'mid_run' | 'send_reply'): Promise<ScenarioResult> {
  const model = b7Model();
  const created = await bench(model, DEFAULT_PLACEMENT_SETTINGS);
  let sends = 0;
  const first = addRunner(created, {
    name: 'before',
    killAfterSend: () => when === 'send_reply' && ++sends === 1,
  });
  await warm(created);
  const run = first.runner
    .run(
      'conn-a',
      model.shards[0].nodeId,
      ((await created.world.planFor(first.runner, model.shards[0].nodeId))?.moves ?? []).map(
        ({ targetShardId, ranges }) => ({ targetShardId, ranges }),
      ),
      ACTOR,
      { mode: 'approve', settings: DEFAULT_PLACEMENT_SETTINGS, version: 1 },
    )
    .then((answer) => answer.status);
  await settle();
  const [stored] = await actionsOf(created.store);
  const jobName = created.world.cluster.jobs[0]?.jobName;
  const stepBefore = stored?.steps[0]?.state;
  if (when === 'mid_run') {
    await run;
    await runFor(created, 0.5);
  }
  first.port.dead = true;
  killRunner(created, first.runner);
  created.clock.now += 10_000;
  const second = addRunner(created, { name: 'after' });
  await second.runner.recover();
  const budgetAfter = await second.runner.budgetOf('seed', created.clock.now);
  await runFor(created, 60);
  const [after] = await actionsOf(created.store);
  const adopted = after?.steps[0]?.job?.jobName;
  const sent = migrations(created.world.sent);
  const perTarget = new Map<string, number>();
  for (const each of sent) {
    perTarget.set(each.targetNodeId ?? '', (perTarget.get(each.targetNodeId ?? '') ?? 0) + 1);
  }
  const steps = after?.steps.length ?? 0;
  return result(
    'B11',
    when === 'mid_run' ? 'monitor restart in the middle of a run' : 'killed between send and reply',
    [
      check(
        when === 'mid_run'
          ? 'the first step was running when the monitor stopped'
          : 'the first step was stored as sending before the reply',
        stepBefore === (when === 'mid_run' ? 'running' : 'sending') && jobName !== undefined,
        `step 0 ${stepBefore ?? 'missing'}, job ${jobName ?? 'none'} on the cluster`,
      ),
      check(
        'the restarted monitor adopts the job as ours',
        adopted === jobName && after?.steps[0]?.state === 'done',
        `step 0 ${after?.steps[0]?.state ?? 'missing'} with job ${adopted ?? 'none'}`,
      ),
      check(
        'the budget counts the job across the restart',
        budgetAfter.jobsUsed >= 1,
        `jobs used right after the restart: ${budgetAfter.jobsUsed}`,
      ),
      check(
        'each step is sent once and the action ends',
        sent.length === steps &&
          [...perTarget.values()].every((count) => count === 1) &&
          after?.action.state === 'succeeded',
        `${sent.length} MIGRATESLOTS for ${steps} steps; action ${after?.action.state ?? 'missing'}`,
      ),
      check(
        'the restarted monitor verifies the move',
        verdictOf(after?.action)?.verdict === 'pass',
        `verdict ${verdictOf(after?.action)?.verdict ?? 'none'} ${verdictOf(after?.action)?.reason ?? ''}`.trim(),
      ),
    ],
  );
}

export async function runB12(): Promise<ScenarioResult> {
  const model = b7Model();
  const created = await bench(model, DEFAULT_PLACEMENT_SETTINGS);
  const a = addRunner(created, { name: 'a' });
  const b = addRunner(created, { name: 'b' });
  await warm(created);
  const shardA = model.shards[0].nodeId;
  const shardB = model.shards[2].nodeId;
  const [answerA, answerB] = await Promise.all([
    clickRun(created, a.runner, 'conn-a', shardA, DEFAULT_PLACEMENT_SETTINGS),
    clickRun(created, b.runner, 'conn-b', shardB, DEFAULT_PLACEMENT_SETTINGS),
  ]);
  const startedOnce =
    [answerA?.status, answerB?.status].filter((status) => status === 'started').length === 1;
  const firstSends = stepsSent(created.world.sent);
  await runFor(created, 1);
  const owner = answerA?.status === 'started' ? a : b;
  const survivor = owner === a ? b : a;
  const [running] = (await actionsOf(created.store)).filter(
    ({ action }) => action.state === 'running',
  );
  const stepRunning = running?.steps[0]?.state === 'running';
  owner.port.dead = true;
  killRunner(created, owner.runner);
  await runFor(created, 45);
  const [after] = (await actionsOf(created.store)).filter(
    ({ action }) => action.id === running?.action.id,
  );
  const sent = migrations(created.world.sent);
  const bySurvivor = sent.filter((each) => each.by === (survivor === a ? 'a' : 'b'));
  const freed = await clickRun(
    created,
    survivor.runner,
    survivor === a ? 'conn-a' : 'conn-b',
    owner === a ? shardB : shardA,
    DEFAULT_PLACEMENT_SETTINGS,
  );
  const steps = after?.steps.length ?? 0;
  return result('B12', 'two seed connections, two runners on one store, one killed mid-step', [
    check(
      'two clicks on the two connections start one action',
      startedOnce && firstSends === 1,
      `answers ${answerA?.status ?? 'none'} and ${answerB?.status ?? 'none'}; ${firstSends} MIGRATESLOTS`,
    ),
    check(
      'the step was running when its runner was killed',
      stepRunning,
      `step 0 ${running?.steps[0]?.state ?? 'missing'}`,
    ),
    check(
      'the surviving runner follows the job, sends the next steps and ends the action',
      after?.action.state === 'succeeded' &&
        after.steps.every((step) => step.state === 'done') &&
        bySurvivor.length === steps - 1,
      `action ${after?.action.state ?? 'missing'}; ${bySurvivor.length} of ${steps - 1} later steps sent by the survivor`,
    ),
    check(
      'each step is sent once',
      sent.length === steps,
      `${sent.length} MIGRATESLOTS for ${steps} steps`,
    ),
    check(
      'the lock is released: an action on another hot shard starts afterwards',
      freed?.status === 'started',
      `answer ${freed?.status ?? 'none'}`,
    ),
  ]);
}

export type B6Variant = 'plain' | 'foreign_job' | 'manual_cancel';

const B6_VARIANTS: Record<B6Variant, string> = {
  plain: 'the target PING goes to 200 ms mid-step',
  foreign_job: 'the same with a slot migration on the source the action did not start',
  manual_cancel: 'a person cancels while that migration runs',
};

const B6_SLOW_MS = 200;

export async function runB6(variant: B6Variant): Promise<ScenarioResult> {
  const model = b7Model();
  const created = await bench(model, DEFAULT_PLACEMENT_SETTINGS);
  const { runner, port } = addRunner(created, { name: 'a' });
  const { cluster } = created.world;
  const source = model.shards[0];
  const plan = await created.world.planFor(runner, source.nodeId);
  const moves = (plan?.moves ?? []).map(({ targetShardId, ranges }) => ({ targetShardId, ranges }));
  const facts = await created.world.factsPort().readPlacementNodeFacts('seed', []);
  await runner.run('conn-a', source.nodeId, moves, ACTOR, {
    mode: 'approve',
    settings: DEFAULT_PLACEMENT_SETTINGS,
    version: 1,
    pingBaseline: pingBaselineFrom(facts, [
      source.nodeId,
      ...moves.map((move) => move.targetShardId),
    ]),
  });
  await settle();
  await runGuarded(created, 2);
  const [started] = await actionsOf(created.store);
  const stepBefore = started?.steps[0]?.state;
  const targetNodeId = started?.steps[0]?.targetShardId ?? '';
  let foreign: string | undefined;
  if (variant !== 'plain') {
    const end = source.slots[1];
    const sent = cluster.migrateSlots(
      source.nodeId,
      model.shards[1].nodeId,
      [[end - 99, end]],
      true,
    );
    foreign = sent.ok ? sent.job.jobName : undefined;
  }
  const slowFrom = created.clock.now;
  cluster.pingMs.set(targetNodeId, B6_SLOW_MS);
  await runGuarded(created, 8);
  const [tripped] = await actionsOf(created.store);
  const manual =
    variant === 'manual_cancel'
      ? await runner.cancelSource('conn-a', source.nodeId, ACTOR)
      : undefined;
  const manualAudit = created.audits.filter(
    (each) => each.userId === ACTOR.userId && each.action === 'placement.action.abort',
  );
  await runGuarded(created, 5 * 60);
  const [after] = await actionsOf(created.store);
  const cancels = created.world.sent.filter((each) => each.command === 'CANCELSLOTMIGRATIONS');
  const sent = migrations(created.world.sent);
  const trips = port.trips.filter((each) => each.actionId === started?.action.id);
  const tripText = `PING to node ${targetNodeId} took over`;
  const ended = `action ${after?.action.state ?? 'missing'} (${after?.action.message ?? 'no message'}); steps ${after?.steps.map((step) => step.state).join('/') ?? 'none'}`;
  const checks = [
    check(
      'the first step was running when the target PING slowed',
      stepBefore === 'running' && targetNodeId !== '',
      `step 0 ${stepBefore ?? 'missing'} towards ${targetNodeId || 'no target'}`,
    ),
    check(
      'one WARNING event names the slow node, and it is resolved when the action ends',
      trips.length === 1 &&
        trips[0].message.startsWith(tripText) &&
        port.resolved.includes(started?.action.id ?? ''),
      `${trips.length} guard events${trips[0] ? `, ${(trips[0].at - slowFrom) / 1000} s after the slowdown: ${trips[0].message}` : ''}; resolved ${port.resolved.length}`,
    ),
    check('no slot move starts after the trip', sent.length === 1, `${sent.length} MIGRATESLOTS`),
  ];
  if (variant === 'plain') {
    checks.push(
      check(
        'one CANCELSLOTMIGRATIONS within 6 s of the slowdown',
        cancels.length === 1 && cancels[0].at - slowFrom <= 6_000,
        `${cancels.length} sent${cancels[0] ? `, the first ${(cancels[0].at - slowFrom) / 1000} s after the slowdown` : ''}`,
      ),
      check(
        'the action ends aborted with the trip as its message',
        after?.action.state === 'aborted' && (after.action.message ?? '').startsWith(tripText),
        ended,
      ),
    );
  } else {
    checks.push(
      check(
        'no cancel is sent while a migration the action did not start runs on the source',
        foreign !== undefined && cancels.length === 0,
        `other job ${foreign ?? 'not started'}; ${cancels.length} CANCELSLOTMIGRATIONS`,
      ),
      check(
        'the action waits in aborted_pending, naming the other job',
        tripped?.action.state === 'aborted_pending' &&
          (tripped.action.message ?? '').includes(`Slot migration ${foreign} was not started`),
        `action ${tripped?.action.state ?? 'missing'}: ${tripped?.action.message ?? 'no message'}`,
      ),
      check(
        'the action ends aborted once its step ends, keeping the message',
        after?.action.state === 'aborted' &&
          after.steps[0]?.state === 'done' &&
          after.steps.slice(1).every((step) => step.state === 'cancelled') &&
          after.action.message === tripped?.action.message,
        ended,
      ),
    );
  }
  if (variant === 'manual_cancel') {
    checks.push(
      check(
        'the Cancel answers 409, naming the other job',
        manual?.status === 'foreign_job' &&
          manual.jobName === foreign &&
          manualAudit.length === 1 &&
          manualAudit[0].statusCode === 409,
        `answer ${manual?.status ?? 'none'}${manual?.status === 'foreign_job' ? ` ${manual.jobName}` : ''}; audit ${manualAudit.map((each) => each.statusCode).join(', ') || 'none'}`,
      ),
    );
  }
  return result('B6', B6_VARIANTS[variant], checks);
}

export const B1_OVERHEAD_USEC = 200_000;

export function b1Model(shardCount = 6): LoadModel {
  const shards = evenShards(shardCount);
  return {
    shards,
    baseCpuUsecPerSlot: 50,
    baseBytesPerSlot: 400,
    keysPerSlot: 50,
    hotSlots: Array.from({ length: 200 }, (_, each) => ({
      slot: shards[0].slots[0] + 100 + each,
      cpuUsecPerSecond: 1_415,
    })),
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

async function startB1(overheadUsec: number, hold?: HoldStep, shardCount?: number) {
  const model = b1Model(shardCount);
  const created = await bench(model, DEFAULT_PLACEMENT_SETTINGS);
  created.world.cluster.setCpuOverhead(overheadUsec);
  const entry = addRunner(created, { name: 'a', hold });
  await warm(created);
  const source = model.shards[0].nodeId;
  const plan = await created.world.planFor(entry.runner, source);
  const answer = await clickRun(
    created,
    entry.runner,
    'conn-a',
    source,
    DEFAULT_PLACEMENT_SETTINGS,
  );
  return { created, ...entry, source, plan, answer };
}

const original = (all: Array<{ action: PlacementAction; steps: PlacementStep[] }>) =>
  all.find(({ action }) => action.kind !== 'rollback');

const verdictText = (action: PlacementAction | undefined) => {
  const verdict = verdictOf(action);
  if (!verdict || !action) return `action ${action?.state ?? 'missing'}, no verdict`;
  return `action ${action.state}, verdict ${verdict.verdict}${verdict.reason ? ` (${verdict.reason})` : ''}: ratio ${verdict.nodeRatioBefore.toFixed(2)} before, ${verdict.projectedNodeRatio.toFixed(2)} projected, ${verdict.measuredNodeRatio?.toFixed(2) ?? 'none'} measured`;
};

export type B1Variant = 'plain' | 'overhead';

const B1_VARIANTS: Record<B1Variant, string> = {
  plain: 'one of 6 shards at 3x the median by slot CPU over 200 warm slots',
  overhead: 'the same with 200k us/s of CPU on every node that no slot accounts for',
};

export async function runB1(variant: B1Variant): Promise<ScenarioResult> {
  const { created, source, plan, answer } = await startB1(
    variant === 'overhead' ? B1_OVERHEAD_USEC : 0,
  );
  await runFor(created, 30);
  const all = await actionsOf(created.store);
  const [only] = all;
  const slotCpu = created.world.cluster.slotCpuByNode();
  const ratio = slotCpu[source] / median(Object.values(slotCpu));
  const limit = DEFAULT_PLACEMENT_SETTINGS.resolveRatio;
  return result('B1', B1_VARIANTS[variant], [
    check(
      'one Spread action starts and every step finishes',
      answer?.status === 'started' &&
        all.length === 1 &&
        only.steps.every((step) => step.state === 'done'),
      `answer ${answer?.status ?? 'none'}; ${all.length} actions; ${plan?.moves.length ?? 0} moves, steps ${only?.steps.map((step) => step.state).join('/') ?? 'none'}`,
    ),
    check(
      'the verdict on node CPU is pass',
      verdictOf(only?.action)?.verdict === 'pass' && only.action.state === 'succeeded',
      verdictText(only?.action),
    ),
    check(
      `the shard ends at or under ${limit}x the median by slot CPU`,
      ratio <= limit,
      `${ratio.toFixed(2)}x the median by slot CPU after the move`,
    ),
  ]);
}

const B5_EXTRA_USEC = 600_000;

export type B5Variant = 'worse' | 'ineffective';

export async function runB5(variant: B5Variant): Promise<ScenarioResult> {
  const { created, runner, port, source, plan } = await startB1(B1_OVERHEAD_USEC);
  const { cluster } = created.world;
  const firstTarget = plan?.moves[0]?.targetShardId ?? '';
  if (variant === 'ineffective') {
    for (const move of plan?.moves ?? []) {
      for (const [start, end] of move.ranges) {
        for (let slot = start; slot <= end; slot++) cluster.keepCpuOn(slot, source);
      }
    }
  }
  let verifyingAt: number | null = null;
  await runFor(created, 30, async (now) => {
    if (verifyingAt !== null) return;
    if (original(await actionsOf(created.store))?.action.state !== 'verifying') return;
    verifyingAt = now;
    if (variant === 'worse') cluster.setExtraCpu(firstTarget, B5_EXTRA_USEC);
  });
  const all = await actionsOf(created.store);
  const moved = original(all);
  const rollback = all.find(({ action }) => action.kind === 'rollback');
  const quarantined = await created.world.quarantined();
  const gate = await created.world.gate(runner, source, [firstTarget], 1, undefined, 0, 'auto');
  const before = nodeCpuBeforeOf(moved?.action.loadBefore ?? null);
  const verdict = verdictOf(moved?.action);
  const slotsHome = (moved?.steps ?? []).every((step) => cluster.owns(source, step.ranges));
  const slotsMoved = (moved?.steps ?? []).every((step) =>
    cluster.owns(step.targetNodeId, step.ranges),
  );
  const checks = [
    check(
      'the move finished and was verified',
      verifyingAt !== null && (moved?.steps ?? []).every((step) => step.state === 'done'),
      `steps ${moved?.steps.map((step) => step.state).join('/') ?? 'none'}`,
    ),
  ];
  if (variant === 'worse') {
    const over = verdict?.worse.find((node) => node.nodeId === firstTarget);
    checks.push(
      check(
        'the verdict is worse, naming the target over nodeCpuLimit',
        verdict?.verdict === 'worse' && over?.rule === 'node_cpu_limit',
        `${verdictText(moved?.action)}; ${verdict?.worse.map((node) => `${node.nodeId} ${node.rule} ${Math.round(node.value)} over ${node.limit}`).join(', ') || 'nothing worse'}`,
      ),
      check(
        'a rollback action moves every step back, from the target to the source',
        rollback !== undefined &&
          rollback.action.rollbackOf === moved?.action.id &&
          rollback.action.state === 'rolled_back' &&
          rollback.steps.length === (moved?.steps.length ?? -1) &&
          rollback.steps.every((step) => step.state === 'done' && step.targetNodeId === source),
        rollback
          ? `rollback ${rollback.action.state}, steps ${rollback.steps.map((step) => `${step.state} to ${step.targetNodeId === source ? 'source' : step.targetNodeId}`).join('/')}`
          : 'no rollback action',
      ),
      check(
        'the slots are back on the source and the move ends rolled_back',
        slotsHome && moved?.action.state === 'rolled_back',
        `slots on the source: ${slotsHome}; action ${moved?.action.state ?? 'missing'}`,
      ),
      check(
        'the timeline and activity carry the rollback',
        rollback !== undefined &&
          port.events.some((each) => each.actionId === rollback.action.id) &&
          port.resolved.includes(rollback.action.id) &&
          port.resolved.includes(moved?.action.id ?? ''),
        `${port.events.filter((each) => each.actionId === rollback?.action.id).length} rollback step events; resolved ${port.resolved.length}`,
      ),
    );
  } else {
    checks.push(
      check(
        'the verdict is ineffective and nothing is rolled back',
        verdict?.verdict === 'ineffective' &&
          moved?.action.state === 'ineffective' &&
          rollback === undefined &&
          slotsMoved,
        `${verdictText(moved?.action)}; rollback ${rollback ? rollback.action.state : 'none'}; slots on the targets: ${slotsMoved}`,
      ),
    );
  }
  checks.push(
    check(
      'the action keeps the node CPU before, the projected and the measured load',
      (before[source] ?? 0) > 0 &&
        verdict !== undefined &&
        verdict !== null &&
        verdict.projectedDrop > 0 &&
        verdict.measuredNodeRatio !== null &&
        Number.isFinite(verdict.measuredNodeRatio),
      `source ${Math.round(before[source] ?? 0)} us/s before; projected drop ${verdict?.projectedDrop.toFixed(2) ?? 'none'}, actual ${verdict?.actualDrop?.toFixed(2) ?? 'none'}`,
    ),
    check(
      'the source is quarantined, and Auto may not move it again',
      quarantined.includes(source) && gate.blockers.some((each) => each.kind === 'quarantined'),
      `quarantined ${quarantined.length}; auto gate ${gate.blockers.map((each) => each.kind).join(', ') || 'allowed'}`,
    ),
  );
  return result(
    variant === 'worse' ? 'B5a' : 'B5b',
    variant === 'worse'
      ? 'a target ends over nodeCpuLimit after the move, with fixed overhead'
      : 'the slots move but their CPU stays on the source, with fixed overhead',
    checks,
  );
}

const B10_SHARDS = 8;

export async function runB10(): Promise<ScenarioResult> {
  const hold: HoldStep = (action, step) => action.kind !== 'rollback' && step.index === 2;
  const { created, plan } = await startB1(B1_OVERHEAD_USEC, hold, B10_SHARDS);
  await runFor(created, 50);
  const moved = original(await actionsOf(created.store));
  const carried = verdictOf(moved?.action)?.carried.map((each) => each.stepIndex) ?? [];
  return result('B10', 'the third of four steps stays blocked for 30 min, on 8 shards', [
    check(
      'the plan has four steps; the first two finish and the last two are not sent',
      plan?.moves.length === 4 &&
        moved?.steps.map((step) => step.state).join('/') === 'done/done/cancelled/cancelled',
      `${plan?.moves.length ?? 0} moves; steps ${moved?.steps.map((step) => step.state).join('/') ?? 'none'}`,
    ),
    check(
      'the move is verified on the two finished steps and passes',
      carried.join(',') === '0,1' &&
        verdictOf(moved?.action)?.verdict === 'pass' &&
        moved?.action.state === 'succeeded',
      `${verdictText(moved?.action)}; steps judged ${carried.join(', ') || 'none'}`,
    ),
  ]);
}

export async function runB6Rollback(): Promise<ScenarioResult> {
  const { created, source, plan } = await startB1(B1_OVERHEAD_USEC);
  const { cluster } = created.world;
  const firstTarget = plan?.moves[0]?.targetShardId ?? '';
  let rollingAt: number | null = null;
  await runFor(created, 30, async (now) => {
    const all = await actionsOf(created.store);
    if (original(all)?.action.state === 'verifying' && !cluster.extraCpu.has(firstTarget)) {
      cluster.setExtraCpu(firstTarget, B5_EXTRA_USEC);
    }
    const rollback = all.find(({ action }) => action.kind === 'rollback');
    if (rollback?.steps.some((step) => step.state === 'running')) {
      rollingAt = now;
      return true;
    }
  });
  const cancelsBefore = created.world.sent.filter(
    (each) => each.command === 'CANCELSLOTMIGRATIONS',
  ).length;
  const slowFrom = created.clock.now;
  cluster.pingMs.set(source, B6_SLOW_MS);
  await runGuarded(created, 5 * 60);
  const all = await actionsOf(created.store);
  const moved = original(all);
  const rollback = all.find(({ action }) => action.kind === 'rollback');
  const cancels = created.world.sent.filter((each) => each.command === 'CANCELSLOTMIGRATIONS');
  return result('B6', 'the same trip in a rollback step', [
    check(
      'a rollback step was running when the source PING slowed',
      rollingAt !== null && cancelsBefore === 0,
      rollingAt === null ? 'no rollback step ran' : `rollback ${rollback?.action.id ?? ''} running`,
    ),
    check(
      'one CANCELSLOTMIGRATIONS within 6 s of the slowdown',
      cancels.length === 1 && cancels[0].at - slowFrom <= 6_000,
      `${cancels.length} sent${cancels[0] ? `, the first ${(cancels[0].at - slowFrom) / 1000} s after the slowdown` : ''}`,
    ),
    check(
      'the rollback and the move it rolls back end rollback_failed',
      rollback?.action.state === 'rollback_failed' && moved?.action.state === 'rollback_failed',
      `rollback ${rollback?.action.state ?? 'missing'} (${rollback?.action.message ?? 'no message'}); move ${moved?.action.state ?? 'missing'}`,
    ),
  ]);
}

const B14_SETTINGS: PlacementSettings = {
  ...DEFAULT_PLACEMENT_SETTINGS,
  maxBytesPerHour: 16 * 1024 * MIB,
};
const B14_LIMIT = { hardBytes: 256 * MIB, softBytes: 64 * MIB, softSeconds: 60 };
const B14_RAISED = { hardBytes: 1024 * MIB, softBytes: 1024 * MIB, softSeconds: 60 };
const B14_SNAPSHOT_BYTES_PER_SECOND = 16 * MIB;

/** 200 hot slots of 30 MiB each, taking 200 KiB/s of writes each: a step of 44 slots is 1.2 GiB at 8.6 MiB/s. */
export function b14Model(): LoadModel {
  const shards = evenShards(6);
  return {
    shards,
    baseCpuUsecPerSlot: 50,
    baseBytesPerSlot: 400,
    keysPerSlot: 50,
    hotSlots: Array.from({ length: 200 }, (_, each) => ({
      slot: shards[0].slots[0] + 100 + each,
      cpuUsecPerSecond: 3_000,
      keyCount: 3_750,
      writeBytesPerSecond: 200 * 1024,
    })),
  };
}

export type B14Variant = 'overrun' | 'raised' | 'timed';

const B14_VARIANTS: Record<B14Variant, string> = {
  overrun:
    'a hot shard whose moving slots take 8.6 MiB/s of writes; 256/64/60 limits; no step timed yet',
  raised: 'the same, after the limit is raised to 1 GiB',
  timed: 'a timed rate on the cluster and a step whose forecast passes the hard limit',
};

async function startB14(limit: typeof B14_LIMIT) {
  const model = b14Model();
  const created = await bench(model, B14_SETTINGS);
  created.world.cluster.enableExport({
    limit,
    snapshotBytesPerSecond: B14_SNAPSHOT_BYTES_PER_SECOND,
  });
  const entry = addRunner(created, { name: 'a' });
  await warm(created);
  const source = model.shards[0].nodeId;
  const plan = await created.world.planFor(entry.runner, source);
  const moves = (plan?.moves ?? []).map(({ targetShardId, ranges }) => ({ targetShardId, ranges }));
  return { created, ...entry, source, plan, moves };
}

const exportKinds = (gate: PlacementGateResult) =>
  [...gate.blockers, ...gate.warnings]
    .filter((each) => each.kind.startsWith('export_buffer'))
    .map((each) => each.kind);

export async function runB14(variant: B14Variant): Promise<ScenarioResult> {
  const { created, runner, source, plan, moves } = await startB14(
    variant === 'timed' ? B14_RAISED : B14_LIMIT,
  );
  const { cluster } = created.world;
  const planGate = await created.world.gate(
    runner,
    source,
    moves.map((move) => move.targetShardId),
    moves.length,
    undefined,
    0,
    'approve',
    moves,
  );
  const first = await clickRun(created, runner, 'conn-a', source, B14_SETTINGS);
  const bytes = plan ? cluster.bytesOf(plan.moves[0].ranges) : 0;
  const writes = plan ? cluster.writesOf(plan.moves[0].ranges) : 0;
  const sentBefore = () => migrations(created.world.sent).length;

  if (variant === 'timed') {
    await runFor(created, 30, async () => {
      const [stored] = await actionsOf(created.store);
      return stored?.steps[0]?.state === 'done';
    });
    const [timed] = await actionsOf(created.store);
    cluster.setExportLimit(B14_LIMIT);
    const sentAtLowering = sentBefore();
    await runFor(created, 6);
    const [after] = await actionsOf(created.store);
    const step = after?.steps[0];
    const held = after?.action.gateDecisions.at(-1);
    const heldBlockers = held?.result.blockers ?? [];
    return result('B14', B14_VARIANTS[variant], [
      check(
        'the first step finishes under the raised limit and its snapshot is timed',
        first?.status === 'started' &&
          step?.state === 'done' &&
          (timed?.steps[0]?.job?.snapshotMs ?? 0) >= 10_000,
        `step 0 ${step?.state ?? 'missing'}, snapshot ${step?.job?.snapshotMs ?? 'untimed'} ms for ${(bytes / MIB).toFixed(0)} MiB`,
      ),
      check(
        'the next step is held as export_buffer on the measured rate',
        after?.steps[1]?.state === 'planned' &&
          heldBlockers.some(
            (each) =>
              each.kind === 'export_buffer' && each.detail.includes('(measured on this cluster)'),
          ),
        `step 1 ${after?.steps[1]?.state ?? 'missing'}; blockers ${heldBlockers.map((each) => each.kind).join(', ') || 'none'}`,
      ),
      check(
        'no MIGRATESLOTS is sent once the limit is lowered',
        sentBefore() === sentAtLowering,
        `${sentBefore()} sent in all, ${sentAtLowering} before the limit was lowered`,
      ),
    ]);
  }

  await runFor(created, 4);
  const [failed] = await actionsOf(created.store);
  const step = failed?.steps[0];
  const overrun = step?.job?.exportOverrun;
  const sentAfterFailure = sentBefore();
  await runFor(created, 4);
  const again = await clickRun(created, runner, 'conn-a', source, B14_SETTINGS);
  const heldBy =
    again?.status === 'blocked' && 'blockers' in again && again.blockers ? again.blockers : [];
  const checks: Check[] = [
    check(
      'the plan carries an export_buffer_estimate warning and no export_buffer blocker',
      planGate.warnings.some((each) => each.kind === 'export_buffer_estimate') &&
        !planGate.blockers.some((each) => each.kind === 'export_buffer'),
      `${(bytes / MIB).toFixed(0)} MiB at ${(writes / MIB).toFixed(1)} MiB/s of writes; gate ${exportKinds(planGate).join(', ') || 'silent'}`,
    ),
    check(
      'the first step fails and the action ends failed naming the export buffer from the counter',
      first?.status === 'started' &&
        failed?.action.state === 'failed' &&
        overrun?.evidence === 'counter' &&
        (failed.action.message ?? '').includes('Connection lost to target') &&
        (failed.action.message ?? '').includes('client_output_buffer_limit_disconnections'),
      `action ${failed?.action.state ?? 'missing'}, evidence ${overrun?.evidence ?? 'none'}: ${failed?.action.message ?? 'no message'}`,
    ),
    check(
      'the peak buffer seen is kept on the step and no further step is sent',
      (step?.job?.exportPeakBytes ?? 0) > 0 && sentAfterFailure === 1,
      `peak ${((step?.job?.exportPeakBytes ?? 0) / MIB).toFixed(0)} MiB; ${sentAfterFailure} MIGRATESLOTS sent`,
    ),
    check(
      'the next proposal off that source is held as export_buffer',
      heldBy.some((each) => each.kind === 'export_buffer') && sentBefore() === 1,
      `answer ${again?.status ?? 'none'}; blockers ${heldBy.map((each) => each.kind).join(', ') || 'none'}; ${sentBefore()} sent`,
    ),
  ];
  if (variant === 'raised') {
    cluster.setExportLimit(B14_RAISED);
    const retried = await clickRun(created, runner, 'conn-a', source, B14_SETTINGS);
    await runFor(created, 20);
    const all = await actionsOf(created.store);
    const second = all.find(({ action }) => action.id !== failed?.action.id);
    const timedStep = second?.steps[0];
    cluster.setExportLimit(B14_LIMIT);
    const measured = await created.world.gate(
      runner,
      source,
      moves.map((move) => move.targetShardId),
      moves.length,
      undefined,
      0,
      'approve',
      moves,
    );
    checks.push(
      check(
        'the hold lifts and the move completes',
        retried?.status === 'started' &&
          (second?.steps ?? []).length > 0 &&
          (second?.steps ?? []).every((each) => each.state === 'done'),
        `retry ${retried?.status ?? 'none'}; steps ${(second?.steps ?? []).map((each) => each.state).join(', ') || 'none'}`,
      ),
      check(
        'the snapshot is timed and the next forecast is measured',
        (timedStep?.job?.snapshotMs ?? 0) >= 10_000 &&
          measured.blockers.some(
            (each) =>
              each.kind === 'export_buffer' && each.detail.includes('(measured on this cluster)'),
          ),
        `snapshot ${timedStep?.job?.snapshotMs ?? 'untimed'} ms; blockers ${measured.blockers.map((each) => each.kind).join(', ') || 'none'}`,
      ),
    );
  }
  return result('B14', B14_VARIANTS[variant], checks);
}

export async function runRunnerScenarios(): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const variant of Object.keys(B1_VARIANTS) as B1Variant[]) results.push(await runB1(variant));
  results.push(await runB5('worse'), await runB5('ineffective'));
  for (const variant of Object.keys(B6_VARIANTS) as B6Variant[]) {
    results.push(await runB6(variant));
  }
  results.push(await runB6Rollback());
  for (const entry of B7_CASES) results.push(await runB7Case(entry));
  results.push(await runB10(), await runB11('mid_run'), await runB11('send_reply'), await runB12());
  for (const variant of Object.keys(B14_VARIANTS) as B14Variant[]) {
    results.push(await runB14(variant));
  }
  return results;
}
