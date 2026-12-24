import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import { ACTION_PROPOSAL_TTL_MS, OPERATOR_REFRESH_DEFAULT_SECONDS } from '@betterdb/shared';
import type {
  Action,
  ActionBlocker,
  ActionIgnore,
  ActionKindSupport,
  ActionListParams,
  ActionPage,
  ActionPatch,
  ActionResult,
  ActionState,
  ActionSupportIssue,
  ConfigHazardFinding,
  ConfigSetPayload,
  ConnectionManagedBy,
} from '@betterdb/shared';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type {
  ActionApproveOptions,
  ActionDraft,
  ActionKindHandler,
  ActionRunContext,
} from '../action-kind';
import { judgeActionSupport } from '../action-support';
import { listAllActions } from '../list-all-actions';
import type { ActionSupportSource } from './migration-cancel.kind';
import { RefusedCommands, SupportCache } from './kind-support';
import {
  configCommandText,
  configOrderOf,
  configRevertDraft,
  configValueOf,
  plainConfigParameter,
  readNodeConfig,
  runConfigRollout,
  type ConfigClusterPort,
  type ConfigRead,
} from './config-rollout';
import {
  configArg,
  configServerOf,
  driftLabelOf,
  driftMajorityOf,
  driftNameFor,
  driftParameterAppliesTo,
  driftParameterOf,
  driftParametersFor,
  ENCODING_THRESHOLD_NOTE,
  sameServer,
  type ConfigServer,
  type DriftGroup,
} from './config-drift';

export { configValueOf };

export const CONFIG_ACTIONS_FLAG = 'BETTERDB_CONFIG_ACTIONS';
export const CONFIG_DRIFT_WAIT_MS = 30 * 60_000;
export const CONFIG_DRIFT_READ_EVERY_MS = 10 * 60_000;
export const CONFIG_DRIFT_HISTORY_MS = 30 * 24 * 60 * 60_000;
// A drift fix that failed is not proposed again for this long, unless the picture changes.
export const CONFIG_DRIFT_FAILED_MS = 24 * 60 * 60_000;

export interface ConfigFix {
  hazardId: string;
  parameter: string;
  target: string;
  scope: 'every_node';
  title: string;
  reason: string;
}

// cluster-crc-enabled is not shipped: no released Valkey has that config, and the open
// valkey#4201 makes the check always on with no config, so there is nothing to set.
export const CONFIG_FIXES: readonly ConfigFix[] = [];

export type ConfigSetClusterPort = ConfigClusterPort;

export interface ConfigHazardSource {
  getHazards(connectionId: string): Promise<ConfigHazardFinding[]>;
}

export interface ConfigSetStorage {
  listActions(connectionId: string, params: ActionListParams): Promise<ActionPage>;
  listActionIgnores(connectionId: string, kind?: string): Promise<ActionIgnore[]>;
  transitionAction?(
    id: string,
    from: readonly ActionState[],
    patch: ActionPatch,
  ): Promise<Action | null>;
}

// The Kubernetes operator a connection is run by, when one is.
export interface ConfigSetManagedSource {
  managedBy(connectionId: string): ConnectionManagedBy | null;
}

export const MANAGED_FIX_NOTE =
  "A Kubernetes operator runs this Valkey. It may set this back or report it as drift, and a pod it restarts starts with its own value. BetterDB checks the value again after the operator's next drift check.";
export const MANAGED_RECHECK_PREFIX = "Checked again after the operator's drift check:";

// config_tune has no check after the operator's: its note does not promise one.
export const MANAGED_TUNE_NOTE =
  'A Kubernetes operator runs this Valkey. It may set this back or report it as drift, and a pod it restarts starts with its own value: add the new value to the Valkey resource to keep it.';

// The operator owns valkey.conf, so on a run that changed a node the note on the config file
// gives way to one on the operator.
export function withManagedNote(result: ActionResult, note = MANAGED_FIX_NOTE): ActionResult {
  if (!result.verified || !result.nodes.some((each) => each.status === 'done')) return result;
  const warnings = result.warnings.filter(
    (each) => !each.startsWith('Not written to the config file.'),
  );
  return { ...result, warnings: [...warnings, note] };
}

export interface ConfigSetDeps {
  cluster: ConfigSetClusterPort;
  hazards: ConfigHazardSource;
  support: ActionSupportSource;
  storage: ConfigSetStorage;
  fixes?: readonly ConfigFix[];
  managed?: ConfigSetManagedSource;
  now?: () => number;
  driftWaitMs?: number;
  driftReadEveryMs?: number;
}

interface DriftCandidate {
  findingKey: string;
  key: string;
  parameter: string;
  group: DriftGroup;
  target: string;
  total: number;
  odd: { nodeId: string; address: string; current: string }[];
  agreeing: { nodeId: string; address: string }[];
}

interface DriftState {
  readAt: number;
  candidates: DriftCandidate[];
  firstSeen: Map<string, number>;
  // Read once per drift read, on the first tick that has something due.
  fixes?: Map<string, DriftFix[]>;
}

// A proposal covers the nodes the cluster had when it was made, so the node set is part of
// what identifies it: a changed cluster gets a new proposal that replaces the old one.
function nodesKey(nodeIds: readonly string[]): string {
  return createHash('sha1')
    .update([...nodeIds].sort().join(','))
    .digest('hex')
    .slice(0, 12);
}

const valueKey = (value: string) => createHash('sha1').update(value).digest('hex').slice(0, 12);

// The odd nodes and what each holds: a node that moves to another value gets a new proposal.
function oddKey(odd: readonly { nodeId: string; current: string }[]): string {
  const pairs = odd
    .map((node) => [node.nodeId, node.current])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return valueKey(JSON.stringify(pairs));
}

const sameNodes = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

// When a drift fix that still stands last set a node: the node, the value it held before and
// the value it was set to.
interface DriftFix {
  endedAt: number;
  nodeId: string;
  before: string;
  target: string;
}

const sourceOf = (payload: ConfigSetPayload) => payload.source ?? 'hazard';

function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const stale = (detail: string): ActionBlocker[] => [{ kind: 'stale', detail }];
const unknown = (detail: string): ActionBlocker[] => [{ kind: 'unknown', detail }];

export class ConfigSetKind implements ActionKindHandler {
  readonly kind = 'config_set' as const;
  readonly label = 'Apply a recommended config change';
  readonly description =
    'Sets a config parameter on the nodes of a cluster that differ from the rest, one node at a time, and reads it back.';
  readonly anonymousApprove = false;
  readonly modeCeiling = 'auto' as const;
  readonly gateChecks = { clusterState: true, allNodesReachable: true };

  private readonly fixes: readonly ConfigFix[];
  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;
  private readonly driftWaitMs: number;
  private readonly driftReadEveryMs: number;
  private readonly drift = new Map<string, DriftState>();
  private readonly logger = new Logger(ConfigSetKind.name);

  constructor(private readonly deps: ConfigSetDeps) {
    this.fixes = deps.fixes ?? CONFIG_FIXES;
    this.now = deps.now ?? Date.now;
    this.driftWaitMs = deps.driftWaitMs ?? CONFIG_DRIFT_WAIT_MS;
    this.driftReadEveryMs = deps.driftReadEveryMs ?? CONFIG_DRIFT_READ_EVERY_MS;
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
          detail: 'The config fixes BetterDB applies are for cluster mode.',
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

  // A source that fails does not hide what the other found. When neither found anything the
  // failure reaches the proposer, which then leaves the open proposals as they are.
  async discover(connectionId: string): Promise<ActionDraft[]> {
    await this.recheckManaged(connectionId).catch((err: unknown) =>
      this.logger.warn(
        `Could not check config fixes again on ${connectionId}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    const sources = await Promise.allSettled([
      this.hazardDrafts(connectionId),
      this.driftDrafts(connectionId),
    ]);
    const drafts = sources.flatMap((each) => (each.status === 'fulfilled' ? each.value : []));
    const failed = sources.flatMap((each) => (each.status === 'rejected' ? [each.reason] : []));
    if (failed.length > 0 && drafts.length === 0) throw failed[0];
    for (const reason of failed) {
      this.logger.warn(
        `Could not look for some config fixes on ${connectionId}: ${reason instanceof Error ? reason.message : String(reason)}`,
      );
    }
    return drafts;
  }

  private async hazardDrafts(connectionId: string): Promise<ActionDraft[]> {
    if (this.fixes.length === 0) return [];
    const hazards = await this.deps.hazards.getHazards(connectionId);
    const fixes = this.fixes.filter((fix) =>
      hazards.some((hazard) => hazard.id === fix.hazardId && hazard.status === 'hazard'),
    );
    if (fixes.length === 0) return [];
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    if (nodes.length === 0) return [];
    const order = configOrderOf(nodes);
    const sorted = [...nodes].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const drafts: ActionDraft[] = [];
    for (const fix of fixes) {
      const current = await Promise.all(
        sorted.map(async (node) => ({
          nodeId: node.id,
          address: node.address,
          current: await this.readValue(connectionId, node, fix.parameter),
        })),
      );
      const payload: ConfigSetPayload = {
        source: 'hazard',
        hazardId: fix.hazardId,
        parameter: fix.parameter,
        target: fix.target,
        persist: false,
        nodes: current,
      };
      if (current.every((node) => node.current === fix.target)) continue;
      drafts.push({
        findingKey: `config:${fix.parameter}:${nodesKey(current.map((node) => node.nodeId))}`,
        title: fix.title,
        reason: fix.reason,
        nodeIds: current.map((node) => node.nodeId),
        commands: current
          .filter((node) => node.current !== fix.target)
          .map((node) => ({
            nodeId: node.nodeId,
            address: node.address,
            command: configCommandText(plainConfigParameter(fix.parameter).setArgs(fix.target)),
          })),
        payload,
      });
    }
    return drafts;
  }

  // Drift is read at most once every 10 minutes per cluster, and a difference is proposed once
  // the reads have seen it the same way, same target and same odd nodes, for 30 minutes.
  private async driftDrafts(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    let state = this.drift.get(connectionId);
    if (!state || now - state.readAt >= this.driftReadEveryMs) {
      // A read that could not see every node proposes nothing, but does not start the
      // 30 minutes again: only a read that sees the picture change does.
      const before = state?.firstSeen ?? new Map<string, number>();
      const read: DriftState = { readAt: now, candidates: [], firstSeen: before };
      state = read;
      this.drift.set(connectionId, read);
      const candidates = await this.readDrift(connectionId);
      if (candidates) {
        read.candidates = candidates;
        read.firstSeen = new Map(
          candidates.map((each) => [each.findingKey, before.get(each.findingKey) ?? now]),
        );
      }
    }
    const { readAt, firstSeen } = state;
    // Measured to the read that last saw it, not to now.
    const due = state.candidates.filter(
      (candidate) => readAt - (firstSeen.get(candidate.findingKey) ?? readAt) >= this.driftWaitMs,
    );
    if (due.length === 0) return [];
    const ignored = new Set(
      (await this.deps.storage.listActionIgnores(connectionId, this.kind)).map((each) => each.key),
    );
    const wanted = due.filter((candidate) => !ignored.has(candidate.key));
    if (wanted.length === 0) return [];
    const fixes = (state.fixes ??= await this.driftFixes(connectionId, now));
    const drafts: ActionDraft[] = [];
    for (const candidate of wanted) {
      if (await this.taken(connectionId, candidate.findingKey, readAt, now)) continue;
      drafts.push(
        this.driftDraft(
          candidate,
          this.changedBackAt(candidate, fixes),
          this.deps.managed?.managedBy(connectionId) != null,
        ),
      );
    }
    return drafts;
  }

  // An action approved or running for the finding, one that succeeded less than 30 minutes
  // before the read that saw it, so the difference that came back is watched for 30 minutes
  // of its own, or one that failed in the last day. One lookup by finding key, so it runs on
  // every tick.
  private async taken(
    connectionId: string,
    findingKey: string,
    readAt: number,
    now: number,
  ): Promise<boolean> {
    const { items } = await this.deps.storage.listActions(connectionId, {
      kinds: [this.kind],
      findingKey,
      states: ['approved', 'running', 'succeeded', 'failed'],
      limit: 20,
    });
    return items.some((action) => {
      if (action.revertOf !== null) return false;
      const ended = action.endedAt ?? action.createdAt;
      if (action.state === 'approved' || action.state === 'running') return true;
      if (action.state === 'failed') return ended >= now - CONFIG_DRIFT_FAILED_MS;
      return ended > readAt - this.driftWaitMs;
    });
  }

  // null when a node or its version could not be read.
  private async readDrift(connectionId: string): Promise<DriftCandidate[] | null> {
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    if (nodes.length < 3) return [];
    const servers = await this.serversOf(connectionId, nodes);
    if (servers.some((server) => server === null)) return null;
    const server = sameServer(servers);
    if (!server) return [];
    const rows = driftParametersFor(server);
    if (rows.length === 0) return [];
    const names = rows.map((row) => driftNameFor(row, server));
    const order = configOrderOf(nodes);
    const sorted = [...nodes].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const calls = await Promise.all(
      sorted.map((node) =>
        this.deps.cluster.callNode(connectionId, node, ['CONFIG', 'GET', ...names]),
      ),
    );
    const replies: unknown[] = [];
    for (const call of calls) {
      if (call.status !== 'replied') return null;
      replies.push(call.reply);
    }
    const candidates: DriftCandidate[] = [];
    rows.forEach((row, index) => {
      const parameter = names[index];
      const values = replies.map((reply) => configValueOf(reply, parameter));
      if (values.some((value) => value === null)) return;
      const target = driftMajorityOf(values as string[]);
      if (target === null) return;
      const odd: DriftCandidate['odd'] = [];
      const agreeing: DriftCandidate['agreeing'] = [];
      sorted.forEach((node, at) => {
        const value = values[at] as string;
        if (value === target) agreeing.push({ nodeId: node.id, address: node.address });
        else odd.push({ nodeId: node.id, address: node.address, current: value });
      });
      candidates.push({
        findingKey: `drift:${row.name}:${valueKey(target)}:${oddKey(odd)}`,
        key: row.name,
        parameter,
        group: row.group,
        target,
        total: sorted.length,
        odd,
        agreeing,
      });
    });
    return candidates;
  }

  private serversOf(
    connectionId: string,
    nodes: readonly SlotMoveNode[],
  ): Promise<(ConfigServer | null)[]> {
    return Promise.all(
      nodes.map(async (node) => {
        const call = await this.deps.cluster.callNode(connectionId, node, ['INFO', 'server']);
        return call.status === 'replied' && typeof call.reply === 'string'
          ? configServerOf(call.reply)
          : null;
      }),
    );
  }

  // The nodes each parameter was set on by a drift fix that still stands, over the last 30
  // days. Read once per drift read.
  private async driftFixes(connectionId: string, now: number): Promise<Map<string, DriftFix[]>> {
    const items = await listAllActions(this.deps.storage, connectionId, {
      states: ['succeeded'],
      kinds: [this.kind],
      createdFrom: now - CONFIG_DRIFT_HISTORY_MS - ACTION_PROPOSAL_TTL_MS,
    });
    const fixes = new Map<string, DriftFix[]>();
    for (const action of items) {
      const payload = action.payload as ConfigSetPayload;
      if (sourceOf(payload) !== 'drift' || action.revertOf !== null) continue;
      if (action.revertedBy !== null) continue;
      const ended = action.endedAt ?? action.createdAt;
      if (ended < now - CONFIG_DRIFT_HISTORY_MS) continue;
      const key = driftParameterOf(payload.parameter)?.name;
      if (!key) continue;
      for (const node of action.result?.nodes ?? []) {
        if (node.status !== 'done' || node.before === null) continue;
        fixes.set(key, [
          ...(fixes.get(key) ?? []),
          { endedAt: ended, nodeId: node.nodeId, before: node.before, target: payload.target },
        ]);
      }
    }
    return fixes;
  }

  // When an odd node was last set to this target from the value it holds again now: only then
  // has it changed back.
  private changedBackAt(
    candidate: DriftCandidate,
    fixes: Map<string, DriftFix[]>,
  ): number | undefined {
    let at: number | undefined;
    for (const fix of fixes.get(candidate.key) ?? []) {
      if (fix.target !== candidate.target) continue;
      const node = candidate.odd.find((each) => each.nodeId === fix.nodeId);
      if (node?.current !== fix.before) continue;
      if (at === undefined || fix.endedAt > at) at = fix.endedAt;
    }
    return at;
  }

  private driftDraft(
    candidate: DriftCandidate,
    fixedAt: number | undefined,
    managed = false,
  ): ActionDraft {
    const { parameter, target, odd } = candidate;
    const addresses = odd.map((node) => node.address);
    const byValue = new Map<string, string[]>();
    for (const node of odd) {
      byValue.set(node.current, [...(byValue.get(node.current) ?? []), node.address]);
    }
    const reason = [
      `${candidate.total - odd.length} of ${candidate.total} nodes have ${parameter} ${configArg(target)}.`,
      ...[...byValue].map(
        ([value, holders]) =>
          `${listOf(holders)} ${holders.length === 1 ? 'has' : 'have'} ${configArg(value)}.`,
      ),
      ...(candidate.group === 'encoding thresholds' ? [ENCODING_THRESHOLD_NOTE] : []),
      ...(fixedAt === undefined
        ? []
        : [
            `This was set on ${new Date(fixedAt).toISOString().slice(0, 10)} and has changed back, usually because the node restarted with its old config file.`,
          ]),
      ...(managed ? [MANAGED_FIX_NOTE] : []),
    ].join(' ');
    const where = addresses.length > 2 ? `${addresses.length} nodes` : listOf(addresses);
    return {
      findingKey: candidate.findingKey,
      title: `Set ${parameter} to ${configArg(target)} on ${where}`,
      reason,
      nodeIds: odd.map((node) => node.nodeId),
      commands: odd.map((node) => ({
        nodeId: node.nodeId,
        address: node.address,
        command: configCommandText(plainConfigParameter(parameter).setArgs(target)),
      })),
      payload: {
        source: 'drift',
        parameter,
        target,
        persist: false,
        nodes: odd.map((node) => ({ ...node })),
        agreeing: candidate.agreeing,
      },
    };
  }

  private readConfig(
    connectionId: string,
    node: SlotMoveNode,
    parameter: string,
  ): Promise<ConfigRead> {
    return readNodeConfig(this.deps.cluster, connectionId, node, plainConfigParameter(parameter));
  }

  private async readValue(
    connectionId: string,
    node: SlotMoveNode,
    parameter: string,
  ): Promise<string | null> {
    const read = await this.readConfig(connectionId, node, parameter);
    return read.status === 'value' ? read.value : null;
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    if (action.revertOf !== null) return [];
    const payload = action.payload as ConfigSetPayload;
    if (sourceOf(payload) === 'drift') return this.validateDrift(action, payload);
    if (!this.fixes.some((fix) => fix.hazardId === payload.hazardId)) {
      return [{ kind: 'stale', detail: 'BetterDB no longer offers this config fix.' }];
    }
    let hazards: ConfigHazardFinding[];
    try {
      hazards = await this.deps.hazards.getHazards(action.connectionId);
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the config hazards.' }];
    }
    if (!hazards.some((hazard) => hazard.id === payload.hazardId && hazard.status === 'hazard')) {
      return [{ kind: 'stale', detail: 'The config hazard is no longer reported.' }];
    }
    let nodes: SlotMoveNode[];
    try {
      nodes = (await this.deps.cluster.readSlotMoves(action.connectionId)).nodes;
    } catch {
      return [{ kind: 'unknown', detail: 'Could not list the cluster nodes.' }];
    }
    const listed = new Set(nodes.map((node) => node.id));
    if (
      payload.nodes.length !== listed.size ||
      payload.nodes.some((entry) => !listed.has(entry.nodeId))
    ) {
      return [
        { kind: 'stale', detail: 'The nodes of the cluster changed since this was proposed.' },
      ];
    }
    const values = await Promise.all(
      payload.nodes.map(async (entry) => {
        const node = nodes.find((each) => each.id === entry.nodeId);
        return node ? this.readValue(action.connectionId, node, payload.parameter) : null;
      }),
    );
    if (
      values.every((value, index) => value === this.targetOf(payload, payload.nodes[index].nodeId))
    ) {
      return [{ kind: 'stale', detail: `Every node already has ${payload.parameter} set.` }];
    }
    return [];
  }

  private async validateDrift(action: Action, payload: ConfigSetPayload): Promise<ActionBlocker[]> {
    const { parameter, target } = payload;
    const row = driftParameterOf(parameter);
    if (!row) return stale(`BetterDB no longer offers drift fixes for ${parameter}.`);
    let ignores: ActionIgnore[];
    try {
      ignores = await this.deps.storage.listActionIgnores(action.connectionId, this.kind);
    } catch {
      return unknown('Could not read the parameters switched off on this cluster.');
    }
    if (ignores.some((each) => each.key === row.name)) {
      return stale(`Proposals for ${row.name} are switched off on this cluster.`);
    }
    // A raise of the same parameter is open: the two would set it to different values.
    try {
      const { items } = await this.deps.storage.listActions(action.connectionId, {
        kinds: ['config_tune'],
        states: ['proposed', 'approved', 'running'],
        limit: 50,
      });
      if (items.some((each) => (each.payload as { parameter?: string }).parameter === parameter)) {
        return stale(`A raise of ${parameter} is open on this cluster.`);
      }
    } catch {
      return unknown('Could not read the open config actions.');
    }
    let nodes: SlotMoveNode[];
    try {
      nodes = (await this.deps.cluster.readSlotMoves(action.connectionId)).nodes;
    } catch {
      return unknown('Could not list the cluster nodes.');
    }
    if (nodes.length < 3) return stale('The cluster has fewer than three nodes now.');
    const servers = await this.serversOf(action.connectionId, nodes);
    if (servers.some((server) => server === null)) {
      return unknown('Could not read the server version of every node.');
    }
    const server = sameServer(servers);
    if (!server) return stale('The nodes of the cluster run different server versions now.');
    if (!driftParameterAppliesTo(row, server) || driftNameFor(row, server) !== parameter) {
      return stale(`The server no longer knows this parameter as ${parameter}.`);
    }
    const reads = await Promise.all(
      nodes.map((node) => this.readConfig(action.connectionId, node, parameter)),
    );
    const values = new Map<string, string>();
    for (const [index, read] of reads.entries()) {
      if (read.status === 'failed') return unknown(`Could not read ${parameter} on every node.`);
      if (read.status === 'absent') {
        return stale(`${nodes[index].address} has no parameter ${parameter}.`);
      }
      values.set(nodes[index].id, read.value);
    }
    const shown = `${parameter} ${configArg(target)}`;
    for (const entry of payload.nodes) {
      const value = values.get(entry.nodeId);
      if (value === undefined) return stale(`${entry.address} is no longer in the cluster.`);
      if (value === target) return stale(`${entry.address} already has ${shown}.`);
      if (value !== entry.current) {
        return stale(`${entry.address} changed ${parameter} since this was proposed.`);
      }
    }
    for (const entry of payload.agreeing ?? []) {
      if (values.get(entry.nodeId) !== target) {
        return stale(`${entry.address} no longer has ${shown}.`);
      }
    }
    if (driftMajorityOf([...values.values()]) !== target) {
      return stale(`Fewer than two-thirds of the nodes have ${shown} now.`);
    }
    // A node that joined, or drifted, since the proposal would be left as it is.
    const planned = new Set(payload.nodes.map((entry) => entry.nodeId));
    for (const node of nodes) {
      const value = values.get(node.id) as string;
      if (value !== target && !planned.has(node.id)) {
        return stale(
          `${node.address} has ${parameter} ${configArg(value)}, which this does not change.`,
        );
      }
    }
    return [];
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as ConfigSetPayload;
    let nodes: SlotMoveNode[];
    try {
      nodes = (await this.deps.cluster.readSlotMoves(action.connectionId)).nodes;
    } catch {
      return null;
    }
    const values = await Promise.all(
      payload.nodes.map(async (entry) => {
        const node = nodes.find((each) => each.id === entry.nodeId);
        return node ? this.readValue(action.connectionId, node, payload.parameter) : null;
      }),
    );
    if (values.some((value) => value === null)) return null;
    return values.every(
      (value, index) => value === this.targetOf(payload, payload.nodes[index].nodeId),
    );
  }

  private targetOf(payload: ConfigSetPayload, nodeId: string): string {
    return payload.targets?.[nodeId] ?? payload.target;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    if (existing.revertOf !== null || existing.findingKey === draft.findingKey) return false;
    const old = existing.payload as ConfigSetPayload;
    const next = draft.payload as ConfigSetPayload;
    if (sourceOf(old) !== sourceOf(next)) return false;
    if (sourceOf(next) === 'hazard') return old.parameter === next.parameter;
    const key = driftParameterOf(next.parameter)?.name;
    return key !== undefined && driftParameterOf(old.parameter)?.name === key;
  }

  // A rejected or reverted drift fix keeps quiet only the same drift: the same parameter on
  // the same odd nodes, whatever they hold. Another node drifting on it is proposed.
  rejectionCovers(rejected: Action, draft: ActionDraft): boolean {
    if (rejected.findingKey === draft.findingKey) return true;
    const old = rejected.payload as ConfigSetPayload;
    const next = draft.payload as ConfigSetPayload;
    if (sourceOf(next) === 'hazard' || sourceOf(old) === 'hazard') {
      return this.replaces(rejected, draft);
    }
    return (
      this.replaces(rejected, draft) &&
      sameNodes(
        old.nodes.map((node) => node.nodeId),
        next.nodes.map((node) => node.nodeId),
      )
    );
  }

  ignoreKeyOf(action: Action): string | null {
    const payload = action.payload as ConfigSetPayload;
    if (action.revertOf !== null || sourceOf(payload) !== 'drift') return null;
    return driftParameterOf(payload.parameter)?.name ?? null;
  }

  ignoreLabelOf(key: string): string {
    return driftLabelOf(key);
  }

  withApproval(action: Action, options: ActionApproveOptions): ConfigSetPayload {
    const payload = action.payload as ConfigSetPayload;
    // CONFIG REWRITE is never run where an operator owns valkey.conf.
    if (this.deps.managed?.managedBy(action.connectionId)) return { ...payload, persist: false };
    return options.persist === undefined ? payload : { ...payload, persist: options.persist };
  }

  // A fix on a node of an operator-run Valkey can be undone by the operator or a restart.
  // One operator refresh and a minute after it ended, each node it changed is read again and
  // compared with the value approved, not with the other nodes, which a revert of every node
  // at once would leave in agreement.
  private async recheckManaged(connectionId: string): Promise<void> {
    const ref = this.deps.managed?.managedBy(connectionId);
    const transition = this.deps.storage.transitionAction?.bind(this.deps.storage);
    if (!ref || !transition) return;
    const now = this.now();
    const waitMs = (ref.refreshSeconds ?? OPERATOR_REFRESH_DEFAULT_SECONDS) * 1000 + 60_000;
    // Checked within a day of when the check is due, however long the operator's interval.
    const window = waitMs + 24 * 60 * 60_000;
    const items = await listAllActions(this.deps.storage, connectionId, {
      kinds: [this.kind],
      states: ['succeeded'],
      createdFrom: now - ACTION_PROPOSAL_TTL_MS - window,
    });
    const due = items.filter(
      (action) =>
        action.endedAt !== null &&
        action.endedAt <= now - waitMs &&
        action.endedAt > now - window &&
        // A fix undone through BetterDB holds the old value on purpose.
        action.revertedBy === null &&
        action.result !== null &&
        !action.result.warnings.some((each) => each.startsWith(MANAGED_RECHECK_PREFIX)),
    );
    if (due.length === 0) return;
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    for (const action of due) {
      const payload = action.payload as ConfigSetPayload;
      const result = action.result as ActionResult;
      const lost: string[] = [];
      let unread = false;
      let checked = 0;
      for (const entry of result.nodes.filter((each) => each.status === 'done')) {
        const node = nodes.find((each) => each.id === entry.nodeId);
        // A node that left the cluster has nothing left to check.
        if (!node) continue;
        const value = await this.readValue(connectionId, node, payload.parameter);
        // A node that cannot be read now is tried again on a later pass, not reported as lost.
        if (value === null) {
          unread = true;
          break;
        }
        checked += 1;
        const target = this.targetOf(payload, entry.nodeId);
        if (value !== target) lost.push(`${entry.address} has ${value}, not ${target}`);
      }
      // Nothing read, such as when every node it changed has left, is not a check.
      if (unread || checked === 0) continue;
      const line =
        lost.length === 0
          ? `${MANAGED_RECHECK_PREFIX} every node still has the value set.`
          : `${MANAGED_RECHECK_PREFIX} ${lost.join('; ')}. The operator or a restart set it back.`;
      await transition(action.id, ['succeeded'], {
        state: 'succeeded',
        result: { ...result, warnings: [...result.warnings, line] },
      });
    }
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as ConfigSetPayload;
    const managed = this.deps.managed?.managedBy(action.connectionId) != null;
    const result = await runConfigRollout(
      {
        cluster: this.deps.cluster,
        refused: this.refused,
        onRefused: () => this.supportCache.clear(action.connectionId),
      },
      action.connectionId,
      {
        parameter: plainConfigParameter(payload.parameter),
        nodes: payload.nodes,
        targetOf: (nodeId) => this.targetOf(payload, nodeId),
        // A revert or a drift fix sets each node from the value recorded for it, so a node that
        // holds another value now is left alone and the others still run.
        mode:
          payload.targets !== undefined
            ? 'revert'
            : sourceOf(payload) === 'drift'
              ? 'per_node'
              : 'all',
        persist: payload.persist === true && !managed,
        undoneWritten: (nodeId) => payload.undoneWritten?.[nodeId],
      },
      context,
    );
    return managed ? withManagedNote(result) : result;
  }

  revert(action: Action): ActionDraft | null {
    const payload = action.payload as ConfigSetPayload;
    return configRevertDraft(
      action,
      plainConfigParameter(payload.parameter),
      (restore, targets, undoneWritten) => ({
        source: sourceOf(payload),
        ...(payload.hazardId !== undefined ? { hazardId: payload.hazardId } : {}),
        parameter: payload.parameter,
        target: payload.target,
        persist: payload.persist,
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
