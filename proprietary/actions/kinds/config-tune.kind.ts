import type {
  Action,
  ActionBlocker,
  ActionIgnore,
  ActionKindSupport,
  ActionListParams,
  ActionPage,
  ActionResult,
  ActionSupportIssue,
  ConfigTunePayload,
} from '@betterdb/shared';
import { InfoParser } from '@app/database/parsers/info.parser';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import type { CobHeld } from '../../anomaly-detection/anomaly.service';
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
  readNodeConfig,
  runConfigRollout,
  type ConfigClusterPort,
  type ConfigRolloutParameter,
} from './config-rollout';
import { CONFIG_ACTIONS_FLAG } from './config-set.kind';

// The replica output buffer is proposed once its pressure has been held this long.
export const CONFIG_TUNE_HOLD_MS = 10 * 60_000;
// A loop, not a burst: the pressured replica was cut off and came back at least this often.
export const CONFIG_TUNE_MIN_CUT_OFFS = 2;
// After a raise ran, or failed, the same tune waits this long: the buffers settle on the next
// full sync, and the outcome is judged over it.
export const CONFIG_TUNE_SETTLE_MS = 24 * 60 * 60_000;
export const COB_LIMIT_CAP_BYTES = 1024 * 1024 * 1024;

const COB_PARAMETER = 'client-output-buffer-limit';

export interface ConfigTuneFindings {
  cobPressure(connectionId: string): CobHeld[];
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

const sameLimit = (a: ReplicaBufferLimit, b: ReplicaBufferLimit) =>
  a.hard === b.hard && a.soft === b.soft && a.seconds === b.seconds;

const MIB = 1024 * 1024;
const sizeText = (bytes: number) =>
  bytes >= MIB && bytes % MIB === 0 ? `${bytes / MIB} MiB` : `${bytes} bytes`;

const stale = (detail: string): ActionBlocker[] => [{ kind: 'stale', detail }];
const unknown = (detail: string): ActionBlocker[] => [{ kind: 'unknown', detail }];

const numberOf = (fields: Record<string, unknown> | undefined, key: string) => {
  const value = Number(fields?.[key]);
  return Number.isFinite(value) ? value : null;
};

interface PrimaryRoom {
  address: string;
  maxmemory: number;
  used: number;
  replicas: number;
}

// What the cluster looks like for a raise: every node with its replica limit, on one server
// version, with the memory room of each primary.
type TuneRead =
  | {
      ok: true;
      nodes: SlotMoveNode[];
      limit: ReplicaBufferLimit;
      current: string;
      rooms: PrimaryRoom[];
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

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    if (this.heldAt(connectionId, null).length === 0) return [];
    const ignores = await this.deps.storage.listActionIgnores(connectionId, this.kind);
    if (ignores.some((each) => each.key === 'cob_replica')) return [];
    if (await this.settling(connectionId, now)) return [];
    const read = await this.readCluster(connectionId);
    if (!read.ok) return [];
    const held = this.heldAt(connectionId, read.limit);
    if (held.length === 0) return [];
    const raised = raisedReplicaLimit(read.limit);
    if (!raised) return [];
    const short = this.roomShort(read.rooms, read.limit, raised);
    if (short) return [];
    return [
      this.draftOf(read, raised, [
        ...new Set(held.map((each) => canonicalEndpoint(each.nodeAddr) || each.nodeAddr)),
      ]),
    ];
  }

  // A raise that ran or failed in the last day holds the next one back: the buffers settle on
  // the next full sync, and a failure is not tried again straight away.
  private async settling(connectionId: string, now: number): Promise<boolean> {
    const { items } = await this.deps.storage.listActions(connectionId, {
      kinds: [this.kind],
      states: ['succeeded', 'failed'],
      limit: 20,
    });
    return items.some(
      (action) =>
        action.revertOf === null &&
        (action.endedAt ?? action.createdAt) >= now - CONFIG_TUNE_SETTLE_MS,
    );
  }

  private async readCluster(connectionId: string): Promise<TuneRead> {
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
      sorted.map((node) =>
        readNodeConfig(this.deps.cluster, connectionId, node, replicaBufferParameter),
      ),
    );
    const values = new Set<string>();
    for (const [index, read] of reads.entries()) {
      if (read.status === 'failed') {
        return {
          ok: false,
          blocker: unknown(`Could not read ${COB_PARAMETER} on ${sorted[index].address}.`)[0],
        };
      }
      if (read.status === 'absent') {
        return {
          ok: false,
          blocker: stale(`${sorted[index].address} has ${replicaBufferParameter.missing}.`)[0],
        };
      }
      values.add(read.value);
    }
    // Nodes that disagree are left for an admin to set alike: a raise sets them all to one value.
    if (values.size !== 1) {
      return {
        ok: false,
        blocker: stale(`The nodes do not all have the same replica ${COB_PARAMETER}.`)[0],
      };
    }
    const [current] = values;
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
    if (this.deps.findings.cobPressure(action.connectionId).length === 0) {
      return stale('The replica output buffers are no longer held at the limit.');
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
    const read = await this.readCluster(action.connectionId);
    if (!read.ok) return [read.blocker];
    const listed = new Set(read.nodes.map((node) => node.id));
    if (
      payload.nodes.length !== listed.size ||
      payload.nodes.some((entry) => !listed.has(entry.nodeId))
    ) {
      return stale('The nodes of the cluster changed since this was proposed.');
    }
    if (read.current === payload.target) {
      return stale(`Every node already has the raised ${payload.parameter}.`);
    }
    if (payload.nodes.some((entry) => entry.current !== read.current)) {
      return stale(`${payload.parameter} changed since this was proposed.`);
    }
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
          ? readNodeConfig(this.deps.cluster, action.connectionId, node, replicaBufferParameter)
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
    return key === 'cob_replica' ? 'Replica output buffer limit' : key;
  }

  withApproval(action: Action, options: ActionApproveOptions): ConfigTunePayload {
    const payload = action.payload as ConfigTunePayload;
    return options.persist === undefined ? payload : { ...payload, persist: options.persist };
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as ConfigTunePayload;
    return runConfigRollout(
      {
        cluster: this.deps.cluster,
        refused: this.refused,
        onRefused: () => this.supportCache.clear(action.connectionId),
      },
      action.connectionId,
      {
        parameter: replicaBufferParameter,
        nodes: payload.nodes,
        targetOf: (nodeId) => this.targetOf(payload, nodeId),
        mode: payload.targets !== undefined ? 'revert' : 'all',
        // The target doubles the value each node had when proposed: a node changed since
        // stops the run.
        requireCurrent: true,
        persist: payload.persist === true,
        undoneWritten: (nodeId) => payload.undoneWritten?.[nodeId],
      },
      context,
    );
  }

  revert(action: Action): ActionDraft | null {
    const payload = action.payload as ConfigTunePayload;
    return configRevertDraft(action, replicaBufferParameter, (restore, targets, undoneWritten) => ({
      ...payload,
      nodes: restore.map((node) => ({
        nodeId: node.nodeId,
        address: node.address,
        current: node.after ?? this.targetOf(payload, node.nodeId),
      })),
      targets,
      ...(undoneWritten ? { undoneWritten } : {}),
    }));
  }
}
