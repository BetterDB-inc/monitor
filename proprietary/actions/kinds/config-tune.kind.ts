import type {
  Action,
  ActionBlocker,
  ActionIgnore,
  ActionKindSupport,
  ActionListParams,
  ActionPage,
  ActionResult,
  ActionSupportIssue,
  ConfigTuneId,
  ConfigTunePayload,
} from '@betterdb/shared';
import { InfoParser } from '@app/database/parsers/info.parser';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import type {
  BacklogHeld,
  ClientRefusalHeld,
  CobHeld,
  FragmentedHeld,
  LargeReplyHeld,
} from '../../anomaly-detection/anomaly.service';
import {
  FRAGMENTED_BYTES_MIN,
  FRAGMENTED_RATIO_MIN,
} from '../../anomaly-detection/anomaly.service';
import { canonicalEndpoint } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type {
  ActionApproveOptions,
  ActionDraft,
  ActionKindHandler,
  ActionRunContext,
} from '../action-kind';
import { judgeActionSupport } from '../action-support';
import type { ActionSupportSource } from './migration-cancel.kind';
import { idsKey, RefusedCommands, SupportCache } from './kind-support';
import { configServerOf, sameServer, type ConfigServer } from './config-drift';
import {
  configCommandText,
  configOrderOf,
  configRevertDraft,
  configValueOf,
  plainConfigParameter,
  readNodeConfig,
  runConfigRollout,
  type ConfigClusterPort,
  type ConfigRolloutParameter,
} from './config-rollout';
import {
  CONFIG_ACTIONS_FLAG,
  MANAGED_TUNE_NOTE,
  withManagedNote,
  type ConfigSetManagedSource,
} from './config-set.kind';

// The replica output buffer is proposed once its pressure has been held this long.
export const CONFIG_TUNE_HOLD_MS = 10 * 60_000;
// A loop, not a burst: the pressured replica was cut off and came back at least this often.
export const CONFIG_TUNE_MIN_CUT_OFFS = 2;
// After a raise ran, or failed, the same tune waits this long: the buffers settle on the next
// full sync, and the outcome is judged over it.
export const CONFIG_TUNE_SETTLE_MS = 24 * 60 * 60_000;
export const COB_LIMIT_CAP_BYTES = 1024 * 1024 * 1024;
export const REPLY_THRESHOLD_CAP_BYTES = 64 * 1024 * 1024;
// maxclients is raised to at most this many times its baseline.
export const MAXCLIENTS_CAP_FACTOR = 2;
// The backlog is raised to hold this many seconds of writes at the highest rate read: past the
// 72 s at which the coverage warning clears.
export const REPL_BACKLOG_COVER_SEC = 75;
export const REPL_BACKLOG_FLOOR_BYTES = 16 * 1024 * 1024;
export const REPL_BACKLOG_CAP_BYTES = 1024 * 1024 * 1024;
// Active defrag is proposed once a node has been fragmented past the thresholds this long.
export const ACTIVE_DEFRAG_HOLD_MS = 30 * 60_000;
// After a node refused activedefrag (a server without Valkey's or Redis's own jemalloc, which
// still reports jemalloc), it is not proposed again on the cluster for this long.
export const ACTIVE_DEFRAG_REFUSED_MS = 30 * 24 * 60 * 60_000;
const ACTIVE_DEFRAG_REFUSAL = /active defragmentation cannot be enabled/i;

const COB_PARAMETER = 'client-output-buffer-limit';
const REPLY_THRESHOLD_PARAMETER = 'commandlog-reply-larger-than';
const MAXCLIENTS_PARAMETER = 'maxclients';
const REPL_BACKLOG_PARAMETER = 'repl-backlog-size';
const ACTIVE_DEFRAG_PARAMETER = 'activedefrag';

const TUNE_IDS: readonly ConfigTuneId[] = [
  'cob_replica',
  'commandlog_reply',
  'maxclients',
  'repl_backlog',
  'activedefrag',
];

const IGNORE_LABELS: Record<ConfigTuneId, string> = {
  cob_replica: 'Replica output buffer limit',
  commandlog_reply: 'Large-reply log threshold',
  maxclients: 'Client limit (maxclients)',
  repl_backlog: 'Replication backlog size',
  activedefrag: 'Active defragmentation',
};

export interface ConfigTuneFindings {
  cobPressure(connectionId: string): CobHeld[];
  largeReplyPressure(connectionId: string): LargeReplyHeld[];
  clientRefusals(connectionId: string): ClientRefusalHeld[];
  backlogPressure(connectionId: string): BacklogHeld[];
  fragmentedNodes(connectionId: string): FragmentedHeld[];
  // A CPU or load check of the cluster is at CRITICAL now.
  cpuCritical(connectionId: string): boolean;
}

export interface ConfigTuneStorage {
  listActions(connectionId: string, params: ActionListParams): Promise<ActionPage>;
  listActionIgnores(connectionId: string, kind?: string): Promise<ActionIgnore[]>;
}

export interface ConfigTuneDeps {
  cluster: ConfigClusterPort;
  findings: ConfigTuneFindings;
  support: ActionSupportSource;
  storage: ConfigTuneStorage;
  managed?: ConfigSetManagedSource;
  now?: () => number;
}

export interface ReplicaBufferLimit {
  hard: number;
  soft: number;
  seconds: number;
}

// The replica class of a CONFIG GET client-output-buffer-limit value, which holds every class
// (`normal 0 0 0 slave 268435456 67108864 60 pubsub ...`). Servers report it in bytes, under
// `slave` or `replica`.
export function replicaLimitOf(value: string): ReplicaBufferLimit | null {
  const tokens = value.trim().split(/\s+/);
  for (let index = 0; index + 3 < tokens.length; index += 1) {
    if (tokens[index] !== 'slave' && tokens[index] !== 'replica') continue;
    const [hard, soft, seconds] = tokens.slice(index + 1, index + 4).map(Number);
    if (![hard, soft, seconds].every((each) => Number.isInteger(each) && each >= 0)) return null;
    return { hard, soft, seconds };
  }
  return null;
}

const limitText = (limit: ReplicaBufferLimit) => `${limit.hard} ${limit.soft} ${limit.seconds}`;

// The replica class compared and set on its own, as `<hard> <soft> <seconds>` in bytes.
export const replicaBufferParameter: ConfigRolloutParameter = {
  name: COB_PARAMETER,
  read: (reply) => {
    const whole = configValueOf(reply, COB_PARAMETER);
    const limit = whole === null ? null : replicaLimitOf(whole);
    return limit ? limitText(limit) : null;
  },
  setArgs: (target) => ['CONFIG', 'SET', COB_PARAMETER, `replica ${target}`],
  missing: `no replica class in ${COB_PARAMETER}`,
};

const PARAMETERS: Record<ConfigTuneId, ConfigRolloutParameter> = {
  cob_replica: replicaBufferParameter,
  commandlog_reply: plainConfigParameter(REPLY_THRESHOLD_PARAMETER),
  maxclients: plainConfigParameter(MAXCLIENTS_PARAMETER),
  repl_backlog: plainConfigParameter(REPL_BACKLOG_PARAMETER),
  activedefrag: plainConfigParameter(ACTIVE_DEFRAG_PARAMETER),
};

// Hard and soft limits doubled, each at most 1 GiB, soft never above hard; the seconds stay.
// Neither is ever lowered: one already over the cap, or a soft limit over the raised hard one,
// stays as it is. Null when the limit is unlimited (hard 0) or nothing would rise.
export function raisedReplicaLimit(current: ReplicaBufferLimit): ReplicaBufferLimit | null {
  if (current.hard === 0) return null;
  const hard = Math.max(current.hard, Math.min(current.hard * 2, COB_LIMIT_CAP_BYTES));
  const soft = Math.max(current.soft, Math.min(current.soft * 2, COB_LIMIT_CAP_BYTES, hard));
  if (hard === current.hard && soft === current.soft) return null;
  return { hard, soft, seconds: current.seconds };
}

// The smallest power of two above the largest reply, at most 64 MiB. Null when that is not
// above the current threshold, or the log is off (-1): turning it on or off is an admin's call.
export function raisedReplyThreshold(current: number, worstBytes: number): number | null {
  if (current < 0) return null;
  let target = 1;
  while (target <= worstBytes && target < REPLY_THRESHOLD_CAP_BYTES) target *= 2;
  return target > current ? target : null;
}

// Half again, rounded up to a hundred, at most twice the baseline: the value maxclients had
// before BetterDB first proposed raising it. Null when nothing would rise.
export function raisedMaxclients(current: number, baseline: number): number | null {
  const target = Math.min(Math.ceil((current * 1.5) / 100) * 100, baseline * MAXCLIENTS_CAP_FACTOR);
  return target > current ? target : null;
}

// Enough to hold REPL_BACKLOG_COVER_SEC of writes at the rate, rounded up to a power of two in
// MiB, at least 16 MiB and at most 1 GiB. Null when that is not above the current size.
export function raisedBacklogSize(current: number, bytesPerSec: number): number | null {
  const needed = Math.max(bytesPerSec * REPL_BACKLOG_COVER_SEC, REPL_BACKLOG_FLOOR_BYTES);
  let target = REPL_BACKLOG_FLOOR_BYTES;
  while (target < needed && target < REPL_BACKLOG_CAP_BYTES) target *= 2;
  return target > current ? target : null;
}

const sameLimit = (a: ReplicaBufferLimit, b: ReplicaBufferLimit) =>
  a.hard === b.hard && a.soft === b.soft && a.seconds === b.seconds;

const KIB = 1024;
const MIB = 1024 * KIB;
const sizeText = (bytes: number) =>
  bytes >= MIB && bytes % MIB === 0
    ? `${bytes / MIB} MiB`
    : bytes >= KIB && bytes % KIB === 0
      ? `${bytes / KIB} KiB`
      : `${bytes} bytes`;

// Free memory is rarely a round number: shown in whole MiB, rounded down.
const freeText = (bytes: number) =>
  bytes >= MIB ? `${Math.floor(bytes / MIB)} MiB` : sizeText(Math.max(bytes, 0));

const rateText = (bytesPerSec: number) =>
  bytesPerSec >= MIB
    ? `${(bytesPerSec / MIB).toFixed(1)} MiB/s`
    : `${Math.ceil(bytesPerSec / KIB)} KiB/s`;

const stale = (detail: string): ActionBlocker[] => [{ kind: 'stale', detail }];
const unknown = (detail: string): ActionBlocker[] => [{ kind: 'unknown', detail }];

const numberOf = (fields: Record<string, unknown> | undefined, key: string) => {
  const value = Number(fields?.[key]);
  return Number.isFinite(value) ? value : null;
};

const addressesOf = (held: readonly { nodeAddr: string }[]) => [
  ...new Set(held.map((each) => canonicalEndpoint(each.nodeAddr) || each.nodeAddr)),
];

interface PrimaryRoom {
  address: string;
  maxmemory: number;
  used: number;
  replicas: number;
}

// The nodes of the cluster, primaries first, on one server version, and the one value of a
// parameter they all hold.
type UniformRead =
  | { ok: true; nodes: SlotMoveNode[]; current: string }
  | { ok: false; blocker: ActionBlocker };

// What the cluster looks like for a replica buffer raise: every node with its replica limit,
// with the memory room of each primary.
type TuneRead =
  | {
      ok: true;
      nodes: SlotMoveNode[];
      limit: ReplicaBufferLimit;
      current: string;
      rooms: PrimaryRoom[];
    }
  | { ok: false; blocker: ActionBlocker };

// A plain-number tune worked out from fresh reads: the target, and what the proposal says.
type PlainTune =
  | {
      ok: true;
      target: number | string;
      evidence: Record<string, number>;
      title: string;
      reason: string;
    }
  | { ok: false; blocker: ActionBlocker };

export class ConfigTuneKind implements ActionKindHandler {
  readonly kind = 'config_tune' as const;
  readonly label = 'Raise a limit a detector names';
  readonly description =
    'Raises a limit a detector found too low, to a value worked out from a fixed formula, on every node of a cluster, one at a time, and reads it back.';
  readonly anonymousApprove = false;
  readonly modeCeiling = 'approve' as const;
  readonly gateChecks = { clusterState: true, allNodesReachable: true };

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;

  constructor(private readonly deps: ConfigTuneDeps) {
    this.now = deps.now ?? Date.now;
    this.refused = new RefusedCommands(this.now);
  }

  support(connectionId: string): Promise<ActionKindSupport> {
    return this.supportCache.read(connectionId, this.now(), async () => {
      const { support } = this.deps;
      const shared = support.shared(connectionId);
      const issues: ActionSupportIssue[] = [];
      if (shared.connected && support.clusterEnabled(connectionId) !== true) {
        issues.push({
          reason: 'not_cluster',
          detail: 'The limits BetterDB raises are raised on every node of a cluster.',
        });
      }
      const refused = this.refused.issueOf(connectionId);
      if (refused) issues.push(refused);
      return judgeActionSupport(shared, {
        anonymousApprove: this.anonymousApprove,
        flag: {
          on: support.flag(CONFIG_ACTIONS_FLAG),
          name: CONFIG_ACTIONS_FLAG,
          detail: `Set ${CONFIG_ACTIONS_FLAG}=true to let BetterDB change config.`,
        },
        issues,
      });
    });
  }

  // The primaries whose pressure has been held for the hold time against this very limit. The
  // detector re-reads the limit only now and then, so pressure it judged against an older one
  // is no reason to raise the current one. The hold time runs to the last poll that saw the
  // pressure, not to now: a hold stays listed for a while after it, and that time is no
  // pressure.
  private heldAt(connectionId: string, limit: ReplicaBufferLimit | null): CobHeld[] {
    return this.deps.findings
      .cobPressure(connectionId)
      .filter(
        (each) =>
          each.lastAt - each.since >= CONFIG_TUNE_HOLD_MS &&
          each.cutOffs >= CONFIG_TUNE_MIN_CUT_OFFS &&
          (limit === null || sameLimit(each.limit, limit)),
      );
  }

  // The primaries whose backlog has covered too few seconds of writes for the hold time, at
  // this very size: a hold judged against an older size is no reason to raise the current one.
  private backlogHeldAt(connectionId: string, size: number | null): BacklogHeld[] {
    return this.deps.findings
      .backlogPressure(connectionId)
      .filter(
        (each) =>
          each.lastAt - each.since >= CONFIG_TUNE_HOLD_MS &&
          (size === null || each.replBacklogSize === size),
      );
  }

  // The nodes fragmented past the thresholds for the hold time, to the last read that saw it.
  private fragmentedHeldLong(connectionId: string): FragmentedHeld[] {
    return this.deps.findings
      .fragmentedNodes(connectionId)
      .filter((each) => each.lastAt - each.since >= ACTIVE_DEFRAG_HOLD_MS);
  }

  // Whether the detector a tune answers holds anything on the cluster now.
  private pressured(tuneId: ConfigTuneId, connectionId: string): boolean {
    const { findings } = this.deps;
    if (tuneId === 'cob_replica') return findings.cobPressure(connectionId).length > 0;
    if (tuneId === 'commandlog_reply') return findings.largeReplyPressure(connectionId).length > 0;
    if (tuneId === 'repl_backlog') return findings.backlogPressure(connectionId).length > 0;
    if (tuneId === 'activedefrag') return findings.fragmentedNodes(connectionId).length > 0;
    return findings.clientRefusals(connectionId).length > 0;
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    const due = TUNE_IDS.filter((tuneId) =>
      tuneId === 'cob_replica'
        ? this.heldAt(connectionId, null).length > 0
        : tuneId === 'repl_backlog'
          ? this.backlogHeldAt(connectionId, null).length > 0
          : tuneId === 'activedefrag'
            ? this.fragmentedHeldLong(connectionId).length > 0
            : this.pressured(tuneId, connectionId),
    );
    if (due.length === 0) return [];
    const ignores = await this.deps.storage.listActionIgnores(connectionId, this.kind);
    const drafts: ActionDraft[] = [];
    for (const tuneId of due) {
      if (ignores.some((each) => each.key === tuneId)) continue;
      if (tuneId !== 'cob_replica' && !(await this.mayRaise(connectionId, tuneId))) continue;
      if (await this.settling(connectionId, tuneId, now)) continue;
      const draft =
        tuneId === 'cob_replica'
          ? await this.discoverReplicaBuffer(connectionId)
          : await this.discoverPlain(connectionId, tuneId);
      if (draft) drafts.push(draft);
    }
    return drafts;
  }

  private async discoverReplicaBuffer(connectionId: string): Promise<ActionDraft | null> {
    const read = await this.readCluster(connectionId);
    if (!read.ok) return null;
    const held = this.heldAt(connectionId, read.limit);
    if (held.length === 0) return null;
    const raised = raisedReplicaLimit(read.limit);
    if (!raised) return null;
    const short = this.roomShort(read.rooms, read.limit, raised);
    if (short) return null;
    return this.draftOf(read, raised, addressesOf(held));
  }

  // Whether the finding's own numbers give a raise at all, before every node is read: a limit
  // already at its cap is not read again on every pass.
  private async mayRaise(
    connectionId: string,
    tuneId: Exclude<ConfigTuneId, 'cob_replica'>,
  ): Promise<boolean> {
    const { findings } = this.deps;
    if (tuneId === 'commandlog_reply') {
      return findings
        .largeReplyPressure(connectionId)
        .some((each) => raisedReplyThreshold(each.thresholdBytes, each.worstBytes) !== null);
    }
    // A setting turned on, not a limit raised: nothing to work out before every node is read.
    if (tuneId === 'activedefrag') return true;
    if (tuneId === 'repl_backlog') {
      return this.backlogHeldAt(connectionId, null).some(
        (each) => raisedBacklogSize(each.replBacklogSize, each.bytesPerSecPeak) !== null,
      );
    }
    for (const each of findings.clientRefusals(connectionId)) {
      const baseline = await this.maxclientsBaseline(connectionId, each.maxClients);
      if (raisedMaxclients(each.maxClients, baseline) !== null) return true;
    }
    return false;
  }

  private async discoverPlain(
    connectionId: string,
    tuneId: Exclude<ConfigTuneId, 'cob_replica'>,
  ): Promise<ActionDraft | null> {
    const read = await this.readUniform(connectionId, PARAMETERS[tuneId]);
    if (!read.ok) return null;
    const tune = await this.plainTune(connectionId, tuneId, read.current, read.nodes);
    if (!tune.ok) return null;
    const target = String(tune.target);
    const parameter = PARAMETERS[tuneId];
    const payload: ConfigTunePayload = {
      tuneId,
      parameter: parameter.name,
      target,
      persist: false,
      nodes: read.nodes.map((node) => ({
        nodeId: node.id,
        address: node.address,
        current: read.current,
      })),
      evidence: tune.evidence,
    };
    return {
      findingKey: `tune:${tuneId}:${idsKey(read.nodes.map((node) => node.id))}:${target}`,
      title: `${tune.title} on ${read.nodes.length} nodes`,
      reason: tune.reason,
      nodeIds: read.nodes.map((node) => node.id),
      commands: read.nodes.map((node) => ({
        nodeId: node.id,
        address: node.address,
        command: configCommandText(parameter.setArgs(target)),
      })),
      payload,
    };
  }

  // The raise for the large-reply log threshold or maxclients, from the detector's finding
  // judged against the value every node holds now.
  private async plainTune(
    connectionId: string,
    tuneId: Exclude<ConfigTuneId, 'cob_replica'>,
    currentText: string,
    nodes: readonly SlotMoveNode[],
  ): Promise<PlainTune> {
    if (tuneId === 'activedefrag') return this.defragTune(connectionId, currentText, nodes);
    const current = Number(currentText);
    if (tuneId === 'repl_backlog') return this.backlogTune(connectionId, current, nodes);
    if (tuneId === 'commandlog_reply') {
      // Replies judged against an older threshold are no reason to raise this one.
      const held = this.deps.findings
        .largeReplyPressure(connectionId)
        .filter((each) => each.thresholdBytes === current);
      if (held.length === 0) {
        return {
          ok: false,
          blocker: unknown(
            `No command has been seen crossing the current ${REPLY_THRESHOLD_PARAMETER} yet.`,
          )[0],
        };
      }
      const worst = Math.max(...held.map((each) => each.worstBytes));
      const target = raisedReplyThreshold(current, worst);
      if (target === null) {
        return {
          ok: false,
          blocker: stale(`${REPLY_THRESHOLD_PARAMETER} is already at or above the raise.`)[0],
        };
      }
      const commands = [...new Set(held.flatMap((each) => each.commands))];
      return {
        ok: true,
        target,
        evidence: { threshold: current, worstReply: worst, raised: target },
        title: `Raise ${REPLY_THRESHOLD_PARAMETER} to ${sizeText(target)}`,
        reason: [
          `${commands.join(', ')} keep${commands.length === 1 ? 's' : ''} returning replies over ${REPLY_THRESHOLD_PARAMETER} (${sizeText(current)}) on ${addressesOf(held).join(', ')}, the largest ${sizeText(worst)}. Each one takes the large-reply logging path, which costs throughput on a hot command (valkey#2926).`,
          `This raises the threshold on every node to ${sizeText(target)}, the smallest power of two above the largest reply, at most 64 MiB.`,
          'Replies under the new threshold are no longer logged.',
        ].join(' '),
      };
    }
    const held = this.deps.findings
      .clientRefusals(connectionId)
      .filter((each) => each.maxClients === current);
    if (held.length === 0) {
      return {
        ok: false,
        blocker: unknown(
          `No connection has been refused at the current ${MAXCLIENTS_PARAMETER} yet.`,
        )[0],
      };
    }
    let baseline: number;
    try {
      baseline = await this.maxclientsBaseline(connectionId, current);
    } catch {
      return {
        ok: false,
        blocker: unknown(`Could not read the earlier ${MAXCLIENTS_PARAMETER} raises.`)[0],
      };
    }
    const target = raisedMaxclients(current, baseline);
    if (target === null) {
      return {
        ok: false,
        blocker: stale(
          `${MAXCLIENTS_PARAMETER} is already at or above ${MAXCLIENTS_CAP_FACTOR} times ${baseline}, the most BetterDB raises it to.`,
        )[0],
      };
    }
    const refused = held.reduce((sum, each) => sum + each.refused, 0);
    const cap =
      baseline === current
        ? `at most twice the current value`
        : `at most twice ${baseline}, the value before BetterDB first raised it`;
    return {
      ok: true,
      target,
      evidence: { maxclients: current, baseline, raised: target, refused },
      title: `Raise ${MAXCLIENTS_PARAMETER} to ${target}`,
      reason: [
        `${addressesOf(held).join(', ')} refused ${refused} connection${refused === 1 ? '' : 's'} at ${MAXCLIENTS_PARAMETER} ${current} in the last hour, which can lock out admin sessions too.`,
        `This raises ${MAXCLIENTS_PARAMETER} on every node to ${target}: half again, rounded up to a hundred, ${cap}.`,
        `A node whose open file limit (ulimit -n) is too low refuses the new value, and the run stops there. Each client also uses memory on the node.`,
      ].join(' '),
    };
  }

  // The backlog size for the highest write rate read on the held primaries, with room for it on
  // every node: a replica keeps its own backlog, for after a failover.
  private async backlogTune(
    connectionId: string,
    current: number,
    nodes: readonly SlotMoveNode[],
  ): Promise<PlainTune> {
    const held = this.backlogHeldAt(connectionId, current);
    if (held.length === 0) {
      return {
        ok: false,
        blocker: unknown(
          `No primary's backlog has covered too few seconds of writes at the current ${REPL_BACKLOG_PARAMETER} for 10 minutes yet.`,
        )[0],
      };
    }
    const peak = Math.max(...held.map((each) => each.bytesPerSecPeak));
    const target = raisedBacklogSize(current, peak);
    if (target === null) {
      return {
        ok: false,
        blocker: stale(`${REPL_BACKLOG_PARAMETER} is already at or above the raise.`)[0],
      };
    }
    const room = await this.backlogRoom(connectionId, nodes, target - current);
    if (!room.ok) return room;
    const shortest = held.reduce((least, each) =>
      each.coverageSec < least.coverageSec ? each : least,
    );
    const covers = Math.floor(target / peak);
    const capped = target === REPL_BACKLOG_CAP_BYTES && peak * REPL_BACKLOG_COVER_SEC > target;
    return {
      ok: true,
      target,
      evidence: {
        backlog: current,
        raised: target,
        peakBytesPerSec: Math.round(peak),
        coverageSec: Math.round(shortest.coverageSec * 10) / 10,
        leastFree: room.leastFree,
      },
      title: `Raise ${REPL_BACKLOG_PARAMETER} to ${sizeText(target)}`,
      reason: [
        `The replication backlog of ${addressesOf(held).join(', ')} has covered less than a minute of writes for at least 10 minutes: ${sizeText(current)} at up to ${rateText(peak)}, ${shortest.coverageSec.toFixed(1)} s on ${canonicalEndpoint(shortest.nodeAddr) || shortest.nodeAddr}. A replica cut off for longer than that needs a full resync instead of a partial one.`,
        capped
          ? `This raises it on every node to ${sizeText(target)}, the most BetterDB sets, which covers ${covers} s at that rate.`
          : `This raises it on every node to ${sizeText(target)}, which covers ${covers} s at that rate: enough for ${REPL_BACKLOG_COVER_SEC} s, rounded up to a power of two.`,
        `The backlog fills as writes arrive, up to that size on each node, primaries and replicas: a replica keeps its own backlog for after a failover. The node with the least room has ${freeText(room.leastFree)} free under maxmemory.`,
      ].join(' '),
    };
  }

  // Active defrag on every node, for a node whose allocator has held much more than its live
  // data for the hold time. Only when it is off everywhere: on and still fragmented means it
  // cannot keep up, which its CPU bounds decide and a person should look at.
  private async defragTune(
    connectionId: string,
    current: string,
    nodes: readonly SlotMoveNode[],
  ): Promise<PlainTune> {
    const held = this.fragmentedHeldLong(connectionId);
    if (held.length === 0) {
      return {
        ok: false,
        blocker: unknown(
          `No node has been fragmented past ratio ${FRAGMENTED_RATIO_MIN} and ${sizeText(FRAGMENTED_BYTES_MIN)} for 30 minutes yet.`,
        )[0],
      };
    }
    if (current !== 'no') {
      return {
        ok: false,
        blocker: stale(
          current === 'yes'
            ? `${ACTIVE_DEFRAG_PARAMETER} is already on: it cannot keep up with the fragmentation, which its CPU bounds (active-defrag-cycle-max) decide.`
            : `${ACTIVE_DEFRAG_PARAMETER} reads ${current}.`,
        )[0],
      };
    }
    const refusedAt = await this.defragRefusedAt(connectionId);
    if (refusedAt !== null) {
      return {
        ok: false,
        blocker: stale(
          `A node refused ${ACTIVE_DEFRAG_PARAMETER} on ${new Date(refusedAt).toISOString()}: its server is not built with the jemalloc active defrag needs, although it reports jemalloc. BetterDB does not propose it again for 30 days.`,
        )[0],
      };
    }
    if (this.deps.findings.cpuCritical(connectionId)) {
      return {
        ok: false,
        blocker: unknown(
          'A CPU or load check of the cluster is at CRITICAL: active defrag would add to it.',
        )[0],
      };
    }
    // The server refuses activedefrag without Valkey's own jemalloc.
    for (const node of nodes) {
      const call = await this.deps.cluster.callNode(connectionId, node, ['INFO', 'memory']);
      const info =
        call.status === 'replied' && typeof call.reply === 'string'
          ? (InfoParser.parse(call.reply) as Record<string, Record<string, unknown>>)
          : null;
      const allocator = info?.memory?.mem_allocator;
      if (typeof allocator !== 'string') {
        return { ok: false, blocker: unknown(`Could not read the memory of ${node.address}.`)[0] };
      }
      if (!allocator.startsWith('jemalloc')) {
        return {
          ok: false,
          blocker: stale(
            `${node.address} runs the ${allocator} allocator; active defrag needs the jemalloc Valkey is built with.`,
          )[0],
        };
      }
    }
    const worst = held.reduce((most, each) => (each.fragBytes > most.fragBytes ? each : most));
    const mib = (bytes: number) => `${Math.round(bytes / MIB)} MiB`;
    const where = canonicalEndpoint(worst.nodeAddr) || worst.nodeAddr;
    return {
      ok: true,
      target: 'yes',
      evidence: {
        ratio: Math.round(worst.ratio * 100) / 100,
        fragBytes: worst.fragBytes,
        usedMemory: worst.usedMemory,
        rss: worst.rss,
        nodesFragmented: held.length,
      },
      title: 'Turn on active defragmentation',
      reason: [
        `${where} holds ${mib(worst.usedMemory)} of data in ${mib(worst.rss)} of memory: its allocator has ${mib(worst.fragBytes)} it cannot use (ratio ${worst.ratio.toFixed(2)}), for at least 30 minutes${held.length > 1 ? `, as do ${held.length - 1} other node${held.length === 2 ? '' : 's'} (${addressesOf(held.filter((each) => each !== worst)).join(', ')})` : ''}.`,
        'Active defrag moves live data into fewer pages and gives the rest back to the system. While it runs it uses up to a quarter of a CPU on the node (active-defrag-cycle-max), and stops by itself once less than 100 MB is fragmented; nodes that are not fragmented do nothing.',
        `This sets ${ACTIVE_DEFRAG_PARAMETER} yes on every node, so the cluster stays uniform. Turning it off again does not undo what it gave back.`,
      ].join(' '),
    };
  }

  // When a run of this tune was last refused by a server that cannot defrag, within the time it
  // holds proposals back; null when none was.
  private async defragRefusedAt(connectionId: string): Promise<number | null> {
    const { items } = await this.deps.storage.listActions(connectionId, {
      kinds: [this.kind],
      states: ['failed'],
      createdFrom: this.now() - ACTIVE_DEFRAG_REFUSED_MS,
      limit: 50,
    });
    const ends = items
      .filter(
        (action) =>
          action.revertOf === null &&
          (action.payload as ConfigTunePayload).tuneId === 'activedefrag' &&
          (action.result?.nodes ?? []).some((node) =>
            ACTIVE_DEFRAG_REFUSAL.test(node.message ?? ''),
          ),
      )
      .map((action) => action.endedAt ?? action.createdAt)
      .filter((endedAt) => endedAt >= this.now() - ACTIVE_DEFRAG_REFUSED_MS);
    return ends.length > 0 ? Math.max(...ends) : null;
  }

  // Whether every node has room under maxmemory for the backlog to grow by the given bytes.
  // Without a maxmemory the room cannot be judged, so nothing is proposed.
  private async backlogRoom(
    connectionId: string,
    nodes: readonly SlotMoveNode[],
    growth: number,
  ): Promise<{ ok: true; leastFree: number } | { ok: false; blocker: ActionBlocker }> {
    let leastFree = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      const call = await this.deps.cluster.callNode(connectionId, node, ['INFO', 'memory']);
      const info =
        call.status === 'replied' && typeof call.reply === 'string'
          ? (InfoParser.parse(call.reply) as Record<string, Record<string, unknown>>)
          : null;
      const maxmemory = numberOf(info?.memory, 'maxmemory');
      const used = numberOf(info?.memory, 'used_memory');
      if (maxmemory === null || used === null) {
        return { ok: false, blocker: unknown(`Could not read the memory of ${node.address}.`)[0] };
      }
      if (maxmemory === 0) {
        return {
          ok: false,
          blocker: stale(
            `${node.address} has no maxmemory, so its room for the backlog cannot be judged.`,
          )[0],
        };
      }
      const free = maxmemory - used;
      if (free < growth) {
        return {
          ok: false,
          blocker: stale(
            `${node.address} has ${freeText(free)} free under maxmemory, less than the ${sizeText(growth)} the larger backlog could take.`,
          )[0],
        };
      }
      leastFree = Math.min(leastFree, free);
    }
    return { ok: true, leastFree };
  }

  // The value maxclients had before BetterDB first raised it: each raise that ran carries the
  // baseline it was worked out from, so the latest one that ran and was not reverted holds it,
  // also after older ones are pruned. The current value when none did. Proposals that were
  // rejected or expired change nothing and set no baseline. A raise that failed counts too: it
  // may have changed every node before it ended, and its baseline is never above the value its
  // nodes started from.
  private async maxclientsBaseline(connectionId: string, current: number): Promise<number> {
    const { items } = await this.deps.storage.listActions(connectionId, {
      kinds: [this.kind],
      states: ['succeeded', 'failed'],
      limit: 50,
    });
    const raised = items
      .filter(
        (action) =>
          action.revertOf === null &&
          action.revertedBy === null &&
          (action.payload as ConfigTunePayload).tuneId === 'maxclients',
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const payload = raised?.payload as ConfigTunePayload | undefined;
    const baseline = Number(payload?.evidence.baseline ?? payload?.nodes[0]?.current);
    return Number.isInteger(baseline) && baseline > 0 ? baseline : current;
  }

  // A raise that ran or failed in the last day holds the next one of the same limit back: the
  // buffers settle on the next full sync, and a failure is not tried again straight away.
  private async settling(
    connectionId: string,
    tuneId: ConfigTuneId,
    now: number,
  ): Promise<boolean> {
    const { items } = await this.deps.storage.listActions(connectionId, {
      kinds: [this.kind],
      states: ['succeeded', 'failed'],
      limit: 50,
    });
    return items.some(
      (action) =>
        action.revertOf === null &&
        (action.payload as ConfigTunePayload).tuneId === tuneId &&
        (action.endedAt ?? action.createdAt) >= now - CONFIG_TUNE_SETTLE_MS,
    );
  }

  // Every node of the cluster, primaries first, holding one value of the parameter on one
  // server version.
  private async readUniform(
    connectionId: string,
    parameter: ConfigRolloutParameter,
  ): Promise<UniformRead> {
    let nodes: SlotMoveNode[];
    try {
      nodes = (await this.deps.cluster.readSlotMoves(connectionId)).nodes;
    } catch {
      return { ok: false, blocker: unknown('Could not list the cluster nodes.')[0] };
    }
    if (nodes.length < 3) {
      return { ok: false, blocker: stale('The cluster has fewer than three nodes.')[0] };
    }
    const order = configOrderOf(nodes);
    const sorted = [...nodes].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const servers = await Promise.all(sorted.map((node) => this.serverOf(connectionId, node)));
    if (servers.some((server) => server === null)) {
      return { ok: false, blocker: unknown('Could not read the server version of every node.')[0] };
    }
    if (!sameServer(servers)) {
      return {
        ok: false,
        blocker: stale('The nodes of the cluster run different server versions.')[0],
      };
    }
    const reads = await Promise.all(
      sorted.map((node) => readNodeConfig(this.deps.cluster, connectionId, node, parameter)),
    );
    const values = new Set<string>();
    for (const [index, read] of reads.entries()) {
      if (read.status === 'failed') {
        return {
          ok: false,
          blocker: unknown(`Could not read ${parameter.name} on ${sorted[index].address}.`)[0],
        };
      }
      if (read.status === 'absent') {
        return {
          ok: false,
          blocker: stale(
            `${sorted[index].address} has ${parameter.missing ?? `no ${parameter.name}`}.`,
          )[0],
        };
      }
      values.add(read.value);
    }
    // Nodes that disagree are left for an admin to set alike: a raise sets them all to one value.
    if (values.size !== 1) {
      const what =
        parameter === replicaBufferParameter ? `replica ${COB_PARAMETER}` : parameter.name;
      return {
        ok: false,
        blocker: stale(`The nodes do not all have the same ${what}.`)[0],
      };
    }
    const [current] = values;
    return { ok: true, nodes: sorted, current };
  }

  private async readCluster(connectionId: string): Promise<TuneRead> {
    const uniform = await this.readUniform(connectionId, replicaBufferParameter);
    if (!uniform.ok) return uniform;
    const { nodes: sorted, current } = uniform;
    const limit = replicaLimitOf(`replica ${current}`) as ReplicaBufferLimit;
    const listed = await this.replicasListed(connectionId, sorted[0]);
    // A replica cut off in the loop is not connected while it syncs again: without the list
    // the room cannot be judged.
    if (listed === null) {
      return {
        ok: false,
        blocker: unknown(
          `Could not read the replicas of each primary from ${sorted[0].address}.`,
        )[0],
      };
    }
    const rooms: PrimaryRoom[] = [];
    for (const node of sorted.filter((each) => each.role === 'master')) {
      const call = await this.deps.cluster.callNode(connectionId, node, ['INFO']);
      if (call.status !== 'replied' || typeof call.reply !== 'string') {
        return {
          ok: false,
          blocker: unknown(`Could not read the memory of ${node.address}.`)[0],
        };
      }
      const info = InfoParser.parse(call.reply) as Record<string, Record<string, unknown>>;
      const maxmemory = numberOf(info.memory, 'maxmemory');
      const used = numberOf(info.memory, 'used_memory');
      const connected = numberOf(info.replication, 'connected_slaves');
      // A replica cut off in the loop this raise is for is not connected while it syncs again,
      // so the replicas the cluster lists for the primary count too.
      const replicas = connected === null ? null : Math.max(connected, listed.get(node.id) ?? 0);
      if (maxmemory === null || used === null || replicas === null) {
        return {
          ok: false,
          blocker: unknown(`Could not read the memory of ${node.address}.`)[0],
        };
      }
      rooms.push({ address: node.address, maxmemory, used, replicas });
    }
    return { ok: true, nodes: sorted, limit, current, rooms };
  }

  // How many replicas the cluster lists for each primary, from one node's CLUSTER NODES. Null
  // when it cannot be read.
  private async replicasListed(
    connectionId: string,
    node: SlotMoveNode,
  ): Promise<Map<string, number> | null> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['CLUSTER', 'NODES']);
    if (call.status !== 'replied' || typeof call.reply !== 'string') return null;
    const counts = new Map<string, number>();
    for (const line of MetricsParser.parseClusterNodes(call.reply)) {
      if (!line.flags.includes('slave') && !line.flags.includes('replica')) continue;
      if (line.flags.includes('fail')) continue;
      counts.set(line.master, (counts.get(line.master) ?? 0) + 1);
    }
    return counts;
  }

  private async serverOf(connectionId: string, node: SlotMoveNode): Promise<ConfigServer | null> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['INFO', 'server']);
    return call.status === 'replied' && typeof call.reply === 'string'
      ? configServerOf(call.reply)
      : null;
  }

  // Why a primary has no room for the raised limit on each of its replicas, or null. Without a
  // maxmemory the room cannot be judged, so nothing is proposed. A buffer can reach the hard
  // limit; when only the soft limit rises, the hard one already bounded it, and what is new is
  // a buffer held at the raised soft limit, so that is the room each replica needs.
  private roomShort(
    rooms: readonly PrimaryRoom[],
    current: ReplicaBufferLimit,
    raised: ReplicaBufferLimit,
  ): string | null {
    const perReplica = raised.hard > current.hard ? raised.hard : raised.soft;
    for (const room of rooms) {
      if (room.maxmemory === 0) {
        return `${room.address} has no maxmemory, so its room for the buffers cannot be judged.`;
      }
      const needed = perReplica * room.replicas;
      if (room.maxmemory - room.used < needed) {
        return `${room.address} has ${sizeText(room.maxmemory - room.used)} free under maxmemory, less than the ${sizeText(needed)} its ${room.replicas} replica buffer${room.replicas === 1 ? '' : 's'} could reach.`;
      }
    }
    return null;
  }

  private draftOf(
    read: Extract<TuneRead, { ok: true }>,
    raised: ReplicaBufferLimit,
    pressured: readonly string[],
  ): ActionDraft {
    const target = limitText(raised);
    const tightest = read.rooms.reduce<PrimaryRoom | null>(
      (least, room) =>
        least === null || room.maxmemory - room.used < least.maxmemory - least.used ? room : least,
      null,
    );
    const payload: ConfigTunePayload = {
      tuneId: 'cob_replica',
      parameter: COB_PARAMETER,
      target,
      persist: false,
      nodes: read.nodes.map((node) => ({
        nodeId: node.id,
        address: node.address,
        current: read.current,
      })),
      evidence: {
        hard: read.limit.hard,
        soft: read.limit.soft,
        seconds: read.limit.seconds,
        raisedHard: raised.hard,
        raisedSoft: raised.soft,
        ...(tightest ? { leastFree: tightest.maxmemory - tightest.used } : {}),
      },
    };
    const hardRises = raised.hard > read.limit.hard;
    const softRises = raised.soft > read.limit.soft;
    const raisedText =
      hardRises && softRises
        ? `this raises it to ${sizeText(raised.hard)} hard and ${sizeText(raised.soft)} soft, each at most 1 GiB.`
        : hardRises
          ? `this raises the hard limit to ${sizeText(raised.hard)}, at most 1 GiB; the soft limit stays.`
          : `this raises the soft limit to ${sizeText(raised.soft)}, at most 1 GiB and never above the hard one; the hard limit stays.`;
    const reason = [
      `A replica of ${pressured.join(', ')} has been cut off at the output buffer limit and synced again, over and over, for at least 10 minutes: a full-sync loop.`,
      `The replica limit is ${sizeText(read.limit.hard)} hard and ${sizeText(read.limit.soft)} soft for ${read.limit.seconds} s on every node; ${raisedText}`,
      tightest
        ? `The primary with the least room, ${tightest.address}, has ${sizeText(tightest.maxmemory - tightest.used)} free under maxmemory for ${tightest.replicas} replica buffer${tightest.replicas === 1 ? '' : 's'}.`
        : null,
      "Replica output buffers count against the primary's memory, not against maxmemory eviction.",
    ]
      .filter(Boolean)
      .join(' ');
    return {
      findingKey: `tune:cob_replica:${idsKey(read.nodes.map((node) => node.id))}:${target}`,
      title: hardRises
        ? `Raise the replica output buffer limit to ${sizeText(raised.hard)} on ${read.nodes.length} nodes`
        : `Raise the replica soft output buffer limit to ${sizeText(raised.soft)} on ${read.nodes.length} nodes`,
      reason,
      nodeIds: read.nodes.map((node) => node.id),
      commands: read.nodes.map((node) => ({
        nodeId: node.id,
        address: node.address,
        command: configCommandText(replicaBufferParameter.setArgs(target)),
      })),
      payload,
    };
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    if (action.revertOf !== null) return [];
    const payload = action.payload as ConfigTunePayload;
    if (!this.pressured(payload.tuneId, action.connectionId)) {
      return stale(
        payload.tuneId === 'cob_replica'
          ? 'The replica output buffers are no longer held at the limit.'
          : payload.tuneId === 'commandlog_reply'
            ? `No command keeps crossing ${REPLY_THRESHOLD_PARAMETER} any more.`
            : payload.tuneId === 'repl_backlog'
              ? 'No primary of the cluster has a backlog that covers too few seconds of writes any more.'
              : payload.tuneId === 'activedefrag'
                ? 'No node of the cluster is fragmented past the thresholds any more.'
                : `No connection has been refused at ${MAXCLIENTS_PARAMETER} in the last hour.`,
      );
    }
    let ignores: ActionIgnore[];
    try {
      ignores = await this.deps.storage.listActionIgnores(action.connectionId, this.kind);
    } catch {
      return unknown('Could not read the limits switched off on this cluster.');
    }
    if (ignores.some((each) => each.key === payload.tuneId)) {
      return stale('Proposals for this limit are switched off on this cluster.');
    }
    const drift = await this.openDriftFix(action.connectionId, payload.parameter);
    if (drift === null) return unknown('Could not read the open config actions.');
    if (drift) return stale(`A config drift fix for ${payload.parameter} is open on this cluster.`);
    const { tuneId } = payload;
    if (tuneId !== 'cob_replica') return this.validatePlain(action, payload, tuneId);
    const read = await this.readCluster(action.connectionId);
    if (!read.ok) return [read.blocker];
    const changed = this.changedSince(payload, read.nodes, read.current);
    if (changed) return changed;
    // Pressure that cleared and came back, or was judged against another limit, has not been
    // held long enough yet: wait.
    if (this.heldAt(action.connectionId, read.limit).length === 0) {
      return unknown(
        'The replicas have not been in a full-sync loop at this limit for 10 minutes since it came back.',
      );
    }
    const raised = raisedReplicaLimit(read.limit);
    const short = raised ? this.roomShort(read.rooms, read.limit, raised) : null;
    if (short) return stale(short);
    return [];
  }

  private async validatePlain(
    action: Action,
    payload: ConfigTunePayload,
    tuneId: Exclude<ConfigTuneId, 'cob_replica'>,
  ): Promise<ActionBlocker[]> {
    const read = await this.readUniform(action.connectionId, PARAMETERS[tuneId]);
    if (!read.ok) return [read.blocker];
    const changed = this.changedSince(payload, read.nodes, read.current);
    if (changed) return changed;
    const tune = await this.plainTune(action.connectionId, tuneId, read.current, read.nodes);
    if (!tune.ok) return [tune.blocker];
    // Larger replies since, or another baseline: a new proposal replaces this one.
    if (String(tune.target) !== payload.target) {
      return stale(
        `The formula now gives ${tune.target} for ${payload.parameter}, not ${payload.target}.`,
      );
    }
    return [];
  }

  // Why the cluster is no longer the one the proposal was worked out from, or null.
  private changedSince(
    payload: ConfigTunePayload,
    nodes: readonly SlotMoveNode[],
    current: string,
  ): ActionBlocker[] | null {
    const listed = new Set(nodes.map((node) => node.id));
    if (
      payload.nodes.length !== listed.size ||
      payload.nodes.some((entry) => !listed.has(entry.nodeId))
    ) {
      return stale('The nodes of the cluster changed since this was proposed.');
    }
    if (current === payload.target) {
      return stale(`Every node already has the raised ${payload.parameter}.`);
    }
    if (payload.nodes.some((entry) => entry.current !== current)) {
      return stale(`${payload.parameter} changed since this was proposed.`);
    }
    return null;
  }

  // Whether a config_set action for the parameter is open: the two would set it to different
  // values. Null when it cannot be read.
  private async openDriftFix(connectionId: string, parameter: string): Promise<boolean | null> {
    try {
      const { items } = await this.deps.storage.listActions(connectionId, {
        kinds: ['config_set'],
        states: ['proposed', 'approved', 'running'],
        limit: 50,
      });
      return items.some(
        (action) => (action.payload as { parameter?: string }).parameter === parameter,
      );
    } catch {
      return null;
    }
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as ConfigTunePayload;
    const parameter = PARAMETERS[payload.tuneId];
    let nodes: SlotMoveNode[];
    try {
      nodes = (await this.deps.cluster.readSlotMoves(action.connectionId)).nodes;
    } catch {
      return null;
    }
    const reads = await Promise.all(
      payload.nodes.map(async (entry) => {
        const node = nodes.find((each) => each.id === entry.nodeId);
        return node
          ? readNodeConfig(this.deps.cluster, action.connectionId, node, parameter)
          : null;
      }),
    );
    if (reads.some((read) => read === null || read.status !== 'value')) return null;
    return reads.every(
      (read, index) =>
        read?.status === 'value' &&
        read.value === this.targetOf(payload, payload.nodes[index].nodeId),
    );
  }

  private targetOf(payload: ConfigTunePayload, nodeId: string): string {
    return payload.targets?.[nodeId] ?? payload.target;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    if (existing.revertOf !== null || existing.findingKey === draft.findingKey) return false;
    return (
      (existing.payload as ConfigTunePayload).tuneId === (draft.payload as ConfigTunePayload).tuneId
    );
  }

  ignoreKeyOf(action: Action): string | null {
    return action.revertOf === null ? (action.payload as ConfigTunePayload).tuneId : null;
  }

  ignoreLabelOf(key: string): string {
    return IGNORE_LABELS[key as ConfigTuneId] ?? key;
  }

  withApproval(action: Action, options: ActionApproveOptions): ConfigTunePayload {
    const payload = action.payload as ConfigTunePayload;
    // CONFIG REWRITE is never run where an operator owns valkey.conf.
    if (this.deps.managed?.managedBy(action.connectionId)) return { ...payload, persist: false };
    return options.persist === undefined ? payload : { ...payload, persist: options.persist };
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as ConfigTunePayload;
    const managed = this.deps.managed?.managedBy(action.connectionId) != null;
    const result = await runConfigRollout(
      {
        cluster: this.deps.cluster,
        refused: this.refused,
        onRefused: () => this.supportCache.clear(action.connectionId),
      },
      action.connectionId,
      {
        parameter: PARAMETERS[payload.tuneId],
        nodes: payload.nodes,
        targetOf: (nodeId) => this.targetOf(payload, nodeId),
        mode: payload.targets !== undefined ? 'revert' : 'all',
        // The target is worked out from the value each node had when proposed: a node changed
        // since stops the run.
        requireCurrent: true,
        persist: payload.persist === true && !managed,
        undoneWritten: (nodeId) => payload.undoneWritten?.[nodeId],
      },
      context,
    );
    return managed ? withManagedNote(result, MANAGED_TUNE_NOTE) : result;
  }

  revert(action: Action): ActionDraft | null {
    const payload = action.payload as ConfigTunePayload;
    return configRevertDraft(
      action,
      PARAMETERS[payload.tuneId],
      (restore, targets, undoneWritten) => ({
        ...payload,
        nodes: restore.map((node) => ({
          nodeId: node.nodeId,
          address: node.address,
          current: node.after ?? this.targetOf(payload, node.nodeId),
        })),
        targets,
        ...(undoneWritten ? { undoneWritten } : {}),
      }),
    );
  }
}
