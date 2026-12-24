import { DEFAULT_PLACEMENT_SETTINGS } from '@betterdb/shared';
import {
  type InstallFacts,
  type PrimaryReply,
  hotShardAdvice,
  readHotShardKeys,
  supportFacts,
} from './glue';
import { type LoadModel, evenShards, ownerOf, slotKeys } from './model';
import {
  type HashTagAdvice,
  type HotKeyRead,
  type HotKeyReader,
  describeHashTags,
  judgePlacementSupport,
} from './product';
import {
  GATE_FIRED_AT,
  GATE_NOW,
  GATE_PLACES,
  type GateWorld,
  type NodeBlockerCase,
  NODE_BLOCKER_CASES,
  describeBlockers,
  judgeGate,
  quietWorld,
} from './gate';
import { simulate } from './simulate';
import { runB9, runB12Disjoint, runRunnerScenarios } from './runner-scenarios';
import { type PeakCase, runPeaks } from './sustain';

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export interface ScenarioResult {
  id: string;
  variant: string;
  checks: Check[];
  pass: boolean;
  firesByDay?: number[];
}

const MODES = ['observe', 'recommend', 'approve', 'auto'] as const;
type Mode = (typeof MODES)[number];

function check(name: string, pass: boolean, detail: string): Check {
  return { name, pass, detail };
}

function result(id: string, variant: string, checks: Check[]): ScenarioResult {
  return { id, variant, checks, pass: checks.every((each) => each.pass) };
}

export const B2_HOT_SLOT = 9189;
export const B2_HOT_SLOT_CPU = 930_000;

export function b2Model(hotSlotCpu = B2_HOT_SLOT_CPU): LoadModel {
  return {
    shards: evenShards(6),
    baseCpuUsecPerSlot: 60,
    baseBytesPerSlot: 400,
    keysPerSlot: 30,
    hotSlots: [{ slot: B2_HOT_SLOT, cpuUsecPerSecond: hotSlotCpu }],
  };
}

export function runB2(): ScenarioResult {
  const model = b2Model();
  const hotShard = ownerOf(model, B2_HOT_SLOT);
  const { hotShardIds, verdicts, balance } = simulate(model, 10);
  const shard = balance?.shards.find((each) => each.shardId === hotShard.nodeId);
  const slotShare = B2_HOT_SLOT_CPU / (shard?.cpuUsecPerSecond ?? Number.NaN);
  const verdict = verdicts[0];
  const plans = verdicts.filter((each) => each.kind === 'plan').length;
  const pinned = verdict?.kind === 'no_plan' ? verdict.pinnedSlots.map((slot) => slot.slot) : [];
  return result('B2', 'single hot key', [
    check(
      'the hot slot carries at least 85% of its shard',
      slotShare >= 0.85,
      `${Math.round(slotShare * 100)}% of ${shard?.address}`,
    ),
    check(
      'the shard is the only hot shard',
      hotShardIds.length === 1 && hotShardIds[0] === hotShard.nodeId,
      `hot: ${hotShardIds.join(', ') || 'none'}`,
    ),
    check(
      'the balance marks it over the trigger',
      shard?.overTrigger === true,
      `ratio ${shard?.ratio?.toFixed(2)} against a trigger of ${balance?.triggerRatio}`,
    ),
    check(
      'no action in any mode',
      plans === 0,
      `${plans} plan${plans === 1 ? '' : 's'} out of ${verdicts.length} verdicts`,
    ),
    check(
      'the explanation is key_level and names the slot',
      verdict?.kind === 'no_plan' &&
        verdict.reason === 'key_level' &&
        pinned.length === 1 &&
        pinned[0] === B2_HOT_SLOT,
      verdict?.kind === 'no_plan'
        ? `${verdict.reason}, pinned slots ${pinned.join(', ') || 'none'}`
        : (verdict?.kind ?? 'no verdict'),
    ),
  ]);
}

export const B2_TAG = '42';
export const B2_TAG_KEYS = 1200;
export const B2_HOT_KEY = `cart:{${B2_TAG}}:item:0`;

const LFU_OFF =
  'ERR An LFU maxmemory policy is not selected, access frequency not tracked. ' +
  'Please note that when switching between policies at runtime LRU and LFU data ' +
  'will take some time to adjust.';

export function b2TagModel(): LoadModel {
  return {
    ...b2Model(),
    hotSlots: [{ slot: B2_HOT_SLOT, cpuUsecPerSecond: B2_HOT_SLOT_CPU, keyCount: B2_TAG_KEYS }],
  };
}

function slotNames(model: LoadModel, slot: number): string[] {
  const tagged = model.hotSlots.some((each) => each.slot === slot && each.keyCount !== undefined);
  return Array.from({ length: slotKeys(model, slot) }, (_, index) =>
    tagged && index % 10 !== 9 ? `cart:{${B2_TAG}}:item:${index}` : `session:${slot}:${index}`,
  );
}

export interface FakeNode extends HotKeyReader {
  sent: Array<Array<string | number | Buffer>>;
}

function fakeNode(model: LoadModel, lfu: boolean): FakeNode {
  const sent: FakeNode['sent'] = [];
  return {
    sent,
    async callBuffer(...args) {
      sent.push(args);
      const [, , slot, count] = args as [string, string, number, number];
      return slotNames(model, slot)
        .slice(0, count)
        .map((name) => Buffer.from(name));
    },
    pipeline() {
      const names: Buffer[] = [];
      return {
        call(...args) {
          sent.push(args);
          names.push(args[2] as Buffer);
        },
        async exec() {
          return names.map((name): [Error | null, unknown] => {
            if (!lfu) return [new Error(LFU_OFF), null];
            return [null, name.toString() === B2_HOT_KEY ? 255 : 3];
          });
        },
      };
    },
  };
}

export interface B2Advice {
  node: FakeNode;
  keys: HotKeyRead;
  advice: HashTagAdvice;
  message: string;
  hotShardIds: string[];
  verdicts: ReturnType<typeof simulate>['verdicts'];
}

export async function readB2Advice(model: LoadModel, lfu: boolean): Promise<B2Advice> {
  const hotShard = ownerOf(model, B2_HOT_SLOT);
  const { tracker, hotShardIds, verdicts } = simulate(model, 10);
  const node = fakeNode(model, lfu);
  const topSlots = tracker.topSlots(hotShard.nodeId, 3).map((each) => each.slot);
  const read = await readHotShardKeys(node, topSlots);
  const advice = hotShardAdvice(tracker, hotShard.nodeId, read);
  return {
    node,
    keys: read.keys,
    advice,
    message: describeHashTags(advice),
    hotShardIds,
    verdicts,
  };
}

export async function runB2HashTag(lfu: boolean): Promise<ScenarioResult> {
  const { node, keys, advice, message, hotShardIds, verdicts } = await readB2Advice(
    b2TagModel(),
    lfu,
  );
  const verdict = verdicts[0];
  const tag = advice.tags.find((each) => each.slot === B2_HOT_SLOT);
  const listed = node.sent.filter((args) => args[0] === 'CLUSTER').length;
  const outlier = advice.keyCountOutliers.find((each) => each.slot === B2_HOT_SLOT);
  return result('B2', lfu ? 'hash tag, LFU' : 'hash tag, no LFU', [
    check(
      'the shard is hot and the explanation stays key_level',
      hotShardIds.length === 1 && verdict?.kind === 'no_plan' && verdict.reason === 'key_level',
      verdict?.kind === 'no_plan' ? verdict.reason : (verdict?.kind ?? 'no verdict'),
    ),
    check(
      'the hot slot names the shared tag',
      tag?.tag === B2_TAG && tag.share >= 0.5,
      tag ? `{${tag.tag}} on ${Math.round(tag.share * 100)}% of ${tag.keysSampled} names` : 'none',
    ),
    check(
      'the message tells the application to split the tag',
      message.includes(`{${B2_TAG}}`) && message.includes('Splitting that tag'),
      message.trim(),
    ),
    check(
      'the hot slot is named as crowded',
      outlier?.ratio != null && outlier.ratio >= 20,
      outlier ? `${outlier.keyCount} keys, ${Math.round(outlier.ratio ?? 0)}x the median` : 'none',
    ),
    check(
      'each top slot is listed once, for the tags and the hot keys together',
      listed === 3,
      `${listed} CLUSTER GETKEYSINSLOT`,
    ),
    lfu
      ? check(
          'the hot key leads the hot keys',
          keys.keySource === 'lfu' && keys.topKeys[0]?.key === B2_HOT_KEY,
          keys.topKeys[0] ? `${keys.topKeys[0].key} (freq ${keys.topKeys[0].freq})` : 'none',
        )
      : check(
          'the hot keys are unavailable but the tag is still named',
          keys.keySource === 'unavailable' && tag !== undefined,
          keys.keyNote ?? keys.keySource,
        ),
  ]);
}

function valkeyPrimary(index: number, version = '9.0.0', os = 'Linux 6.8.0 x86_64'): PrimaryReply {
  return {
    address: `10.0.0.${index}:6379`,
    info: { server: { valkey_version: version, redis_version: '7.2.4', os } },
    commandInfo: [['cluster|migrateslots', -4, ['admin'], 0, 0, 0]],
    modules: `# Modules\r\n${LUA_MODULE}\r\n`,
  };
}

const LUA_MODULE =
  'module:name=lua,ver=1,api=1,filters=0,usedby=[],using=[],options=[handle-repl-async-load|handle-atomic-slot-migration]';

function install(overrides: Partial<InstallFacts> = {}): InstallFacts {
  return {
    host: '10.0.0.1',
    clusterEnabled: true,
    perNodeConnections: false,
    dialsDataNodes: true,
    slotStatsTopN: 100,
    slotStatsCommand: true,
    primaries: [1, 2, 3].map((index) => valkeyPrimary(index)),
    rebalanceRefusal: null,
    env: { BETTERDB_SLOT_MIGRATION: 'true', BETTERDB_PLACEMENT_AUTO: 'true', STORAGE_TYPE: 'postgres' },
    signIn: true,
    enterprise: true,
    ...overrides,
  };
}

interface SupportCase {
  variant: string;
  install: InstallFacts;
  providerOverride?: string;
  reasons: string[];
  available: Mode[];
}

export const B8_CASES: SupportCase[] = [
  {
    variant: 'self-hosted control',
    install: install(),
    reasons: [],
    available: ['observe', 'recommend', 'approve', 'auto'],
  },
  {
    variant: 'ElastiCache host name',
    install: install({ host: 'clustercfg.placement.ab12cd.use1.cache.amazonaws.com' }),
    reasons: ['provider_managed'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'provider override',
    install: install(),
    providerOverride: 'elasticache',
    reasons: ['provider_managed'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'self-hosted EC2 with Amazon Linux',
    install: install({
      host: 'ec2-3-80-12-34.compute-1.amazonaws.com',
      primaries: [1, 2, 3].map((index) =>
        valkeyPrimary(index, '9.0.0', 'Linux 6.1.0-amzn2023 Amazon Linux x86_64'),
      ),
    }),
    reasons: [],
    available: ['observe', 'recommend', 'approve', 'auto'],
  },
  {
    variant: 'NOPERM on a slot move',
    install: install({
      rebalanceRefusal:
        "NOPERM User monitor has no permissions to run the 'cluster|migrateslots' command",
    }),
    reasons: ['acl'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'a module without atomic slot migration support',
    install: install({
      primaries: [
        valkeyPrimary(1),
        {
          ...valkeyPrimary(2),
          modules: `# Modules\r\nmodule:name=ldap,ver=16843007,api=1,filters=0,usedby=[],using=[],options=[]\r\n${LUA_MODULE}\r\n`,
        },
        valkeyPrimary(3),
      ],
    }),
    reasons: ['module_unsupported'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'a slot move refused for a module',
    install: install({
      primaries: [1, 2, 3].map((index) => ({ ...valkeyPrimary(index), modules: null })),
      rebalanceRefusal:
        'ERR The module ldap does not support atomic slot migrations. Please ensure all modules have declared support for atomic slot migration and try again',
    }),
    reasons: ['module_unsupported'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'renamed command',
    install: install({
      primaries: [valkeyPrimary(1), { ...valkeyPrimary(2), commandInfo: [null] }, valkeyPrimary(3)],
    }),
    reasons: ['command_unavailable'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'Valkey 8.1',
    install: install({ primaries: [1, 2, 3].map((index) => valkeyPrimary(index, '8.1.4')) }),
    reasons: ['server_version'],
    available: ['observe', 'recommend'],
  },
  {
    variant: 'METRICS_SLOT_STATS_TOP_N=0',
    install: install({ slotStatsTopN: 0 }),
    reasons: ['slot_stats_off'],
    available: ['observe'],
  },
  {
    variant: 'STORAGE_TYPE=memory',
    install: install({
      env: { BETTERDB_SLOT_MIGRATION: 'true', BETTERDB_PLACEMENT_AUTO: 'true', STORAGE_TYPE: 'memory' },
    }),
    reasons: ['memory_storage'],
    available: ['observe', 'recommend'],
  },
];

function withOverride<T>(value: string | undefined, run: () => T): T {
  const before = process.env.MONITOR_PROVIDER_OVERRIDE;
  if (value === undefined) delete process.env.MONITOR_PROVIDER_OVERRIDE;
  else process.env.MONITOR_PROVIDER_OVERRIDE = value;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.MONITOR_PROVIDER_OVERRIDE;
    else process.env.MONITOR_PROVIDER_OVERRIDE = before;
  }
}

export function runB8Case(entry: SupportCase): ScenarioResult {
  const support = withOverride(entry.providerOverride, () =>
    judgePlacementSupport(supportFacts(entry.install)),
  );
  const reasons = support.issues.map((issue) => issue.reason);
  const available = MODES.filter((mode) => support.modes[mode].available);
  const refused = entry.reasons.length > 0;
  return result('B8', entry.variant, [
    check(
      'the verdict names the right reason',
      reasons.join(',') === entry.reasons.join(','),
      reasons.length > 0 ? support.issues.map((issue) => issue.detail).join(' ') : 'supported',
    ),
    check(
      'the right modes are available',
      available.join(',') === entry.available.join(','),
      available.join(', '),
    ),
    check(
      refused ? 'Approve and Auto are refused' : 'Approve and Auto are open',
      support.modes.approve.available === !refused && support.modes.auto.available === !refused,
      `approve ${support.modes.approve.blockedBy ?? 'open'}, auto ${support.modes.auto.blockedBy ?? 'open'}`,
    ),
  ]);
}

export interface B3Case extends PeakCase {
  variant: string;
  maxFiresPerDay: number;
}

export const B3_CASES: B3Case[] = [
  {
    variant: 'daily 20-min peak at 3x, 5 s poll',
    peakMinutes: 20,
    peakFactor: 3,
    pollSeconds: 5,
    days: 7,
    maxFiresPerDay: 0,
  },
  {
    variant: 'daily 20-min peak at 3x, 15 s poll',
    peakMinutes: 20,
    peakFactor: 3,
    pollSeconds: 15,
    days: 7,
    maxFiresPerDay: 0,
  },
  {
    variant: 'daily 2-h peak at 3x, 15 s poll',
    peakMinutes: 120,
    peakFactor: 3,
    pollSeconds: 15,
    days: 7,
    maxFiresPerDay: 1,
  },
  {
    variant: 'daily 20-min peak at 3x, no samples from minute 7 to 35 of it, 15 s poll',
    peakMinutes: 20,
    peakFactor: 3,
    pollSeconds: 15,
    days: 3,
    gap: { fromMinute: 7, toMinute: 35 },
    maxFiresPerDay: 0,
  },
  {
    variant: 'daily 2-h peak at 3x, no samples from minute 15 to 108 of it, 15 s poll',
    peakMinutes: 120,
    peakFactor: 3,
    pollSeconds: 15,
    days: 3,
    gap: { fromMinute: 15, toMinute: 108 },
    maxFiresPerDay: 0,
  },
  {
    variant: 'daily 5-min spike at 10x, 15 s poll',
    peakMinutes: 5,
    peakFactor: 10,
    pollSeconds: 15,
    days: 3,
    maxFiresPerDay: 0,
  },
  {
    variant: 'daily 2 h of 1-min bursts at 6x every 3 min, 15 s poll',
    peakMinutes: 120,
    peakFactor: 6,
    pollSeconds: 15,
    days: 3,
    bursts: { onMinutes: 1, everyMinutes: 3 },
    maxFiresPerDay: 1,
  },
];

export function runB3Case(entry: B3Case): ScenarioResult {
  const run = runPeaks(entry);
  const total = run.firesByDay.reduce((sum, fires) => sum + fires, 0);
  const worstDay = Math.max(...run.firesByDay);
  const checks = [
    check(
      entry.maxFiresPerDay === 0
        ? 'the trigger never fires'
        : 'the trigger fires at most once a day',
      worstDay <= entry.maxFiresPerDay,
      `fires per day ${run.firesByDay.join(', ')} over ${run.samples} samples (40 min before to 40 min after each peak, the rest of each day skipped); highest over share ${run.peakOverShare.toFixed(2)}`,
    ),
    check(
      'no other shard fires',
      run.otherShardFires === 0,
      `${run.otherShardFires} fires elsewhere`,
    ),
  ];
  if (entry.maxFiresPerDay > 0) {
    checks.push(
      check(
        'the long peak fires every day',
        run.firesByDay.every((fires) => fires === 1),
        `${total} fires in ${entry.days} days`,
      ),
    );
  }
  return { ...result('B3', entry.variant, checks), firesByDay: run.firesByDay };
}

const blocks = (
  blockers: { kind: string; scope: string; nodeId?: string }[],
  kind: string,
  scope: string,
  nodeId?: string,
) =>
  blockers.some(
    (each) =>
      each.kind === kind &&
      each.scope === scope &&
      (nodeId === undefined || each.nodeId === nodeId),
  );

const consistent = (gate: { allowed: boolean; blockers: unknown[] }) =>
  gate.allowed === (gate.blockers.length === 0);

const worldWith = (change: (world: GateWorld) => void): GateWorld => {
  const world = quietWorld();
  change(world);
  return world;
};

export async function runB4NodeCase(entry: NodeBlockerCase): Promise<ScenarioResult> {
  const checks: Check[] = [];
  for (const place of entry.places) {
    const nodeId = GATE_PLACES[place];
    const gate = await judgeGate(worldWith((world) => entry.raise(world, nodeId)));
    const detail = `blockers ${describeBlockers(gate.blockers)}`;
    if (place === 'unrelated primary') {
      checks.push(check('a node outside the plan does not block', gate.allowed, detail));
    } else {
      const scope = place.startsWith('source') ? 'source' : 'target';
      checks.push(
        check(
          `blocks as ${entry.kind} on the ${place}`,
          !gate.allowed && blocks(gate.blockers, entry.kind, scope, nodeId),
          detail,
        ),
      );
    }
  }
  const cleared = await judgeGate(quietWorld());
  checks.push(
    check(
      'the plan runs once it clears',
      cleared.allowed,
      `blockers ${describeBlockers(cleared.blockers)}`,
    ),
  );
  return result('B4', entry.variant, checks);
}

async function gateChecks(
  cases: [
    string,
    (world: GateWorld) => void,
    (gate: Awaited<ReturnType<typeof judgeGate>>) => boolean,
    ('approve' | 'auto' | 'rollback')?,
  ][],
): Promise<Check[]> {
  const checks: Check[] = [];
  for (const [name, change, expect, purpose] of cases) {
    const gate = await judgeGate(worldWith(change), purpose);
    checks.push(
      check(
        name,
        consistent(gate) && expect(gate),
        `blockers ${describeBlockers(gate.blockers)}; warnings ${describeBlockers(gate.warnings)}`,
      ),
    );
  }
  return checks;
}

export async function runB4ClusterWide(): Promise<ScenarioResult> {
  return result(
    'B4',
    'cluster-wide blockers',
    await gateChecks([
      [
        'a failed node outside the plan blocks',
        (world) => world.failed.add('u2'),
        (gate) => blocks(gate.blockers, 'unhealthy_node', 'cluster', 'u2'),
      ],
      [
        'a running slot migration blocks',
        (world) => (world.migrations = 'running'),
        (gate) => blocks(gate.blockers, 'migration_running', 'cluster'),
      ],
      [
        'a cluster state that is not ok blocks',
        (world) => (world.clusterStateOk = false),
        (gate) => blocks(gate.blockers, 'cluster_state', 'cluster'),
      ],
      [
        'an open topology_divergence event blocks',
        (world) =>
          world.events.push({
            metricType: 'topology_divergence',
            nodeId: 'u1',
            openedAt: GATE_NOW,
          }),
        (gate) => blocks(gate.blockers, 'topology_divergence', 'cluster'),
      ],
      [
        'a failover event that names no node blocks',
        (world) =>
          world.events.push({ metricType: 'failover_churn', nodeId: null, openedAt: GATE_NOW }),
        (gate) => blocks(gate.blockers, 'failover', 'cluster'),
      ],
      [
        '4 slot jobs in the last hour use the budget up',
        (world) => (world.jobsUsed = 4),
        (gate) => blocks(gate.blockers, 'budget', 'cluster'),
      ],
      [
        '3 slot jobs in the last hour leave room',
        (world) => (world.jobsUsed = 3),
        (gate) => gate.allowed,
      ],
    ]),
  );
}

export async function runB4Unknown(): Promise<ScenarioResult> {
  const unknown =
    (scope: string, nodeId?: string) => (gate: Awaited<ReturnType<typeof judgeGate>>) =>
      !gate.allowed && blocks(gate.blockers, 'unknown', scope, nodeId);
  return result(
    'B4',
    'reads that fail',
    await gateChecks([
      [
        'the open events cannot be read',
        (world) => world.unreadable.add('placementOpenEvents'),
        unknown('cluster'),
      ],
      [
        'the incidents cannot be read',
        (world) => world.unreadable.add('placementIncidents'),
        unknown('cluster'),
      ],
      [
        'the cluster nodes cannot be read',
        (world) => world.unreadable.add('readPlacementNodeFacts'),
        unknown('cluster'),
      ],
      [
        'CLUSTER INFO does not answer',
        (world) => (world.clusterStateOk = null),
        unknown('cluster'),
      ],
      [
        'the slot migration read does not answer',
        (world) => (world.migrations = 'unknown'),
        unknown('cluster'),
      ],
      [
        'PING on the target replica times out',
        (world) => world.pings.set('t2', null),
        unknown('target', 't2'),
      ],
      [
        'PING on an unrelated node is not read',
        (world) => world.pings.set('u1', null),
        (gate) => gate.allowed,
      ],
      [
        'an open incident with an entry that names no node',
        (world) =>
          world.incidents.push({
            recovery: 'active',
            patterns: [],
            signals: [{ metricType: 'memory_used', nodeId: null, openedAt: GATE_NOW }],
          }),
        unknown('cluster'),
      ],
      [
        'a rollback is held back when the cluster nodes cannot be read',
        (world) => world.unreadable.add('readPlacementNodeFacts'),
        unknown('cluster'),
        'rollback',
      ],
    ]),
  );
}

export async function runB4NotCollected(): Promise<ScenarioResult> {
  const off = (world: GateWorld) => world.uncollected.add('t2');
  return result(
    'B4',
    'a target replica the monitor does not connect to',
    await gateChecks([
      [
        'its quiet state runs with a coverage warning',
        off,
        (gate) => gate.allowed && blocks(gate.warnings, 'coverage', 'target', 't1'),
      ],
      [
        'Auto waits for coverage',
        off,
        (gate) => blocks(gate.blockers, 'coverage', 'target', 't1'),
        'auto',
      ],
      [
        'an event stored for it is not trusted',
        (world) => {
          off(world);
          world.events.push({ metricType: 'failover_churn', nodeId: 't2', openedAt: GATE_NOW });
        },
        (gate) => gate.allowed,
      ],
      [
        'a raised config epoch blocks as failover',
        (world) => {
          off(world);
          world.epochs.set('t2', 2);
        },
        (gate) => blocks(gate.blockers, 'failover', 'target', 't2'),
      ],
      [
        'a replica out of sync in INFO replication of its primary blocks',
        (world) => {
          off(world);
          world.outOfSync.add('t2');
        },
        (gate) => blocks(gate.blockers, 'replication_divergence', 'target', 't1'),
      ],
      [
        'a fork on it still blocks',
        (world) => {
          off(world);
          world.forks.add('t2');
        },
        (gate) => blocks(gate.blockers, 'fork', 'target', 't2'),
      ],
    ]),
  );
}

export async function runB4TargetMemory(): Promise<ScenarioResult> {
  const used =
    (nodeId: string, usedBytes: number, maxBytes = 1000, moveBytes = 0, policy = 'noeviction') =>
    (world: GateWorld) => {
      world.memory.set(nodeId, { usedBytes, maxBytes, policy });
      world.moveBytes = moveBytes;
    };
  const warns = (gate: Awaited<ReturnType<typeof judgeGate>>) =>
    gate.warnings.some((each) => each.kind === 'target_memory' && each.nodeId === 't1');
  return result(
    'B4',
    'target memory',
    await gateChecks([
      [
        'a step whose bytes take the target primary past maxmemory blocks',
        used('t1', 950, 1000, 100),
        (gate) => blocks(gate.blockers, 'target_memory', 'target', 't1'),
      ],
      [
        'it blocks in Auto as well',
        used('t1', 950, 1000, 100),
        (gate) => blocks(gate.blockers, 'target_memory', 'target', 't1'),
        'auto',
      ],
      [
        'a target primary already past maxmemory blocks with no bytes counted',
        used('t1', 1001),
        (gate) => blocks(gate.blockers, 'target_memory', 'target', 't1'),
      ],
      [
        'over 80% of maxmemory, still under it, only warns',
        used('t1', 850, 1000, 50),
        (gate) => gate.allowed && warns(gate),
      ],
      [
        'a volatile-lru target past maxmemory blocks, as it can refuse writes',
        used('t1', 950, 1000, 100, 'volatile-lru'),
        (gate) => blocks(gate.blockers, 'target_memory', 'target', 't1'),
      ],
      [
        'an allkeys-lru target past maxmemory only warns, as it evicts to make room',
        used('t1', 950, 1000, 100, 'allkeys-lru'),
        (gate) => gate.allowed && warns(gate),
      ],
      [
        'a whole plan near maxmemory gets no gate warning next to the planner one',
        used('t1', 900),
        (gate) => gate.allowed && !warns(gate),
      ],
      [
        'a whole plan adds no step bytes to a target, as a proposal shows it',
        (world) => {
          used('t1', 950, 1000, 100)(world);
          world.wholePlan = true;
        },
        (gate) => gate.allowed && !warns(gate),
      ],
      [
        'a target primary whose memory could not be read holds the move as unknown',
        (world) => world.memory.set('t1', null),
        (gate) => blocks(gate.blockers, 'unknown', 'target', 't1'),
      ],
      ['a full source primary does not block', used('s1', 2000), (gate) => gate.allowed],
      ['a full target replica does not block', used('t2', 2000), (gate) => gate.allowed],
      [
        'a target with no maxmemory does not block',
        used('t1', 10 ** 12, 0, 100),
        (gate) => gate.allowed && gate.warnings.length === 0,
      ],
      ['a rollback does not check it', used('t1', 2000), (gate) => gate.allowed, 'rollback'],
      [
        'a rollback does not check unreadable memory either',
        (world) => world.memory.set('t1', null),
        (gate) => gate.allowed,
        'rollback',
      ],
    ]),
  );
}

export async function runB4SourceSymptom(): Promise<ScenarioResult> {
  const before = GATE_FIRED_AT - 5 * 60_000;
  const after = GATE_FIRED_AT + 5 * 60_000;
  const p99 = (nodeId: string, openedAt: number) => (world: GateWorld) =>
    world.events.push({ metricType: 'command_p99', nodeId, openedAt });
  const inIncident = (nodeId: string, metricType: string, openedAt: number) => (world: GateWorld) =>
    world.incidents.push({
      recovery: 'active',
      patterns: [],
      signals: [{ metricType, nodeId, openedAt }],
    });
  return result(
    'B4',
    "the hot shard's own symptoms",
    await gateChecks([
      [
        'command_p99 on the hot shard after the trigger fired does not block',
        p99('s1', after),
        (gate) => gate.allowed,
      ],
      [
        'command_p99 on the hot shard before the trigger fired blocks',
        p99('s1', before),
        (gate) => blocks(gate.blockers, 'latency', 'source', 's1'),
      ],
      [
        'command_p99 on the hot shard blocks while the trigger has not fired',
        (world) => {
          p99('s1', after)(world);
          world.firedAt = null;
        },
        (gate) => blocks(gate.blockers, 'latency', 'source', 's1'),
      ],
      [
        'command_p99 on the target after the trigger fired blocks',
        p99('t1', after),
        (gate) => blocks(gate.blockers, 'latency', 'target', 't1'),
      ],
      [
        'an incident of load_saturation on the hot shard after the trigger does not block',
        inIncident('s1', 'load_saturation', after),
        (gate) => gate.allowed,
      ],
      [
        'an incident of cpu_utilization on the hot shard before the trigger does not block',
        inIncident('s1', 'cpu_utilization', before),
        (gate) => gate.allowed,
      ],
      [
        'an incident of cpu_utilization on the hot shard blocks while the trigger has not fired',
        (world) => {
          inIncident('s1', 'cpu_utilization', GATE_NOW)(world);
          world.firedAt = null;
        },
        (gate) => blocks(gate.blockers, 'incident', 'source', 's1'),
      ],
      [
        'an incident of memory_used on the target stops blocking after sustainMinutes without another',
        inIncident(
          't1',
          'memory_used',
          GATE_NOW - DEFAULT_PLACEMENT_SETTINGS.sustainMinutes * 60_000,
        ),
        (gate) => gate.allowed,
      ],
      [
        'an incident of load_saturation on the target blocks',
        inIncident('t1', 'load_saturation', after),
        (gate) => blocks(gate.blockers, 'incident', 'target', 't1'),
      ],
      [
        'an incident entry of the hot shard itself does not block',
        inIncident('s1', 'hot_shard', before),
        (gate) => gate.allowed,
      ],
    ]),
  );
}

export async function runB4(): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const entry of NODE_BLOCKER_CASES) results.push(await runB4NodeCase(entry));
  results.push(
    await runB4ClusterWide(),
    await runB4Unknown(),
    await runB4NotCollected(),
    await runB4SourceSymptom(),
    await runB4TargetMemory(),
  );
  return results;
}

export async function runAll(): Promise<ScenarioResult[]> {
  return [
    runB2(),
    await runB2HashTag(false),
    await runB2HashTag(true),
    ...B3_CASES.map(runB3Case),
    ...(await runB4()),
    ...(await runRunnerScenarios('approve')),
    ...(await runRunnerScenarios('auto')),
    await runB9(),
    await runB12Disjoint(),
    ...B8_CASES.map(runB8Case),
  ];
}
