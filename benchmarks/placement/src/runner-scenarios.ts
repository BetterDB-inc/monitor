import {
  DEFAULT_PLACEMENT_SETTINGS,
  type PlacementAction,
  type PlacementSettings,
  type PlacementStep,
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
  PlacementRunner,
  REBALANCE_FOLLOW_MS,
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
}

async function bench(model: LoadModel, settings: PlacementSettings): Promise<Bench> {
  const clock: Clock = { now: RUNNER_START - 6 * MINUTE_MS };
  const cluster = new EmulatedCluster(model, clock);
  const world = new PlacementWorld(cluster, simulate(model, 10), settings);
  const store = new MemoryAdapter();
  await store.initialize();
  const created: Bench = { world, store, clock, live: [] };
  while (clock.now < RUNNER_START) {
    world.observeEpochs();
    clock.now += 15_000;
  }
  return created;
}

function addRunner(
  created: Bench,
  options: Omit<PortOptions, 'connections'>,
): { runner: PlacementRunner; port: EmulatedPort } {
  const port = new EmulatedPort(created.world, { ...options, connections: CONNECTIONS });
  const runner = new PlacementRunner({
    store: created.store,
    port,
    now: () => created.clock.now,
  });
  runner.setGate(
    (action, step) =>
      created.world.gate(
        runner,
        action.sourceShardId,
        [step.targetShardId],
        1,
        action.id,
        step.bytesEstimated,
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
  each?: (now: number) => Promise<void>,
): Promise<void> {
  const end = created.clock.now + minutes * MINUTE_MS;
  let polls = 0;
  while (created.clock.now < end) {
    created.clock.now += REBALANCE_FOLLOW_MS;
    created.world.cluster.advance();
    if (++polls % 3 === 0) created.world.observeEpochs();
    await Promise.all(created.live.map(({ port, runner }) => (port.dead ? null : runner.tick())));
    if (each) await each(created.clock.now);
  }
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

const TERMINAL = new Set(['succeeded', 'failed', 'aborted', 'expired']);
const ENDED_STEP = new Set(['done', 'failed', 'cancelled']);

export interface B7Case {
  variant: string;
  settings: PlacementSettings;
  hours: number;
  everyStepSent: boolean;
}

export const B7_CASES: B7Case[] = [
  {
    variant: '5 hot shards, 4 jobs per hour',
    settings: DEFAULT_PLACEMENT_SETTINGS,
    hours: 4,
    everyStepSent: true,
  },
  {
    variant: '5 hot shards, 250 MiB per hour',
    settings: {
      ...DEFAULT_PLACEMENT_SETTINGS,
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
    ],
  );
}

export async function runB12(): Promise<ScenarioResult> {
  const model = b7Model();
  const created = await bench(model, DEFAULT_PLACEMENT_SETTINGS);
  const a = addRunner(created, { name: 'a' });
  const b = addRunner(created, { name: 'b' });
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

export async function runRunnerScenarios(): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const entry of B7_CASES) results.push(await runB7Case(entry));
  results.push(await runB11('mid_run'), await runB11('send_reply'), await runB12());
  return results;
}
