import { createHash } from 'crypto';
import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionResult,
  ActionSupportIssue,
  ConfigHazardFinding,
  ConfigSetPayload,
} from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
import type {
  ActionApproveOptions,
  ActionDraft,
  ActionKindHandler,
  ActionRunContext,
} from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import { judgeActionSupport } from '../action-support';
import type { ActionSupportSource } from './migration-cancel.kind';
import { RefusedCommands, SupportCache } from './kind-support';

export const CONFIG_ACTIONS_FLAG = 'BETTERDB_CONFIG_ACTIONS';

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

export interface ConfigSetClusterPort {
  readSlotMoves(connectionId: string): Promise<SlotMoveRead>;
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall>;
}

export interface ConfigHazardSource {
  getHazards(connectionId: string): Promise<ConfigHazardFinding[]>;
}

export interface ConfigSetDeps {
  cluster: ConfigSetClusterPort;
  hazards: ConfigHazardSource;
  support: ActionSupportSource;
  fixes?: readonly ConfigFix[];
  now?: () => number;
}

export function configValueOf(reply: unknown, parameter: string): string | null {
  if (Array.isArray(reply)) {
    for (let index = 0; index + 1 < reply.length; index += 2) {
      if (String(reply[index]).toLowerCase() === parameter.toLowerCase()) {
        return String(reply[index + 1]);
      }
    }
    return null;
  }
  if (reply && typeof reply === 'object') {
    const value = (reply as Record<string, unknown>)[parameter];
    return value === undefined || value === null ? null : String(value);
  }
  return null;
}

function orderOf(nodes: readonly SlotMoveNode[]): Map<string, number> {
  const sorted = [...nodes].sort(
    (a, b) =>
      (a.role === 'master' ? 0 : 1) - (b.role === 'master' ? 0 : 1) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return new Map(sorted.map((node, index) => [node.id, index]));
}

const errorText = (call: NodeCommandCall) => ('message' in call ? call.message : '');

// A proposal covers the nodes the cluster had when it was made, so the node set is part of
// what identifies it: a changed cluster gets a new proposal that replaces the old one.
function nodesKey(nodeIds: readonly string[]): string {
  return createHash('sha1')
    .update([...nodeIds].sort().join(','))
    .digest('hex')
    .slice(0, 12);
}

// A node the action changed, or may have: the command was sent and either got no answer or
// the new value could not be read back. Those are recorded with no value after.
export function mayHaveChanged(node: ActionNodeResult): boolean {
  if (node.before === null) return false;
  if (node.status === 'done') return true;
  return (node.status === 'maybe_sent' || node.status === 'failed') && node.after === null;
}

export class ConfigSetKind implements ActionKindHandler {
  readonly kind = 'config_set' as const;
  readonly label = 'Apply a recommended config change';
  readonly description =
    'Sets a config parameter that a detector flags on every node of the cluster, one node at a time, and reads it back.';
  readonly anonymousApprove = false;
  readonly gateChecks = { clusterState: true, allNodesReachable: true };

  private readonly fixes: readonly ConfigFix[];
  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;

  constructor(private readonly deps: ConfigSetDeps) {
    this.fixes = deps.fixes ?? CONFIG_FIXES;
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

  async discover(connectionId: string): Promise<ActionDraft[]> {
    if (this.fixes.length === 0) return [];
    const hazards = await this.deps.hazards.getHazards(connectionId);
    const fixes = this.fixes.filter((fix) =>
      hazards.some((hazard) => hazard.id === fix.hazardId && hazard.status === 'hazard'),
    );
    if (fixes.length === 0) return [];
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    if (nodes.length === 0) return [];
    const order = orderOf(nodes);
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
            command: `CONFIG SET ${fix.parameter} ${fix.target}`,
          })),
        payload,
      });
    }
    return drafts;
  }

  private async readValue(
    connectionId: string,
    node: SlotMoveNode,
    parameter: string,
  ): Promise<string | null> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['CONFIG', 'GET', parameter]);
    return call.status === 'replied' ? configValueOf(call.reply, parameter) : null;
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    if (action.revertOf !== null) return [];
    const payload = action.payload as ConfigSetPayload;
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
    return (
      existing.revertOf === null &&
      existing.findingKey !== draft.findingKey &&
      (existing.payload as ConfigSetPayload).parameter ===
        (draft.payload as ConfigSetPayload).parameter
    );
  }

  withApproval(action: Action, options: ActionApproveOptions): ConfigSetPayload {
    const payload = action.payload as ConfigSetPayload;
    return options.persist === undefined ? payload : { ...payload, persist: options.persist };
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as ConfigSetPayload;
    const results: ActionNodeResult[] = [];
    const warnings: string[] = [];
    const record = async (result: ActionNodeResult) => {
      const at = results.findIndex((each) => each.nodeId === result.nodeId);
      if (at === -1) results.push(result);
      else results[at] = result;
      await context.note(result);
    };
    const nodes = (await this.deps.cluster.readSlotMoves(action.connectionId)).nodes;
    const order = orderOf(nodes);
    const planned = [...payload.nodes].sort(
      (a, b) =>
        (order.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER) ||
        (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0),
    );
    const done: SlotMoveNode[] = [];
    for (const entry of planned) {
      const target = this.targetOf(payload, entry.nodeId);
      const result = (
        status: ActionNodeResult['status'],
        message: string | null,
        before: string | null,
        after: string | null,
      ): ActionNodeResult => ({
        nodeId: entry.nodeId,
        address: entry.address,
        status,
        message,
        before,
        after,
        at: context.now(),
      });
      const node = nodes.find((each) => each.id === entry.nodeId);
      if (!node) {
        await record(
          result('not_sent', 'The node is no longer in the cluster; nothing was sent.', null, null),
        );
        break;
      }
      const read = await this.deps.cluster.callNode(action.connectionId, node, [
        'CONFIG',
        'GET',
        payload.parameter,
      ]);
      if (read.status !== 'replied') {
        await record(
          result(
            'not_sent',
            `Could not read ${payload.parameter} (${errorText(read)}); nothing was sent.`,
            null,
            null,
          ),
        );
        break;
      }
      const before = configValueOf(read.reply, payload.parameter);
      if (before === target) {
        await record(result('skipped', null, before, before));
        continue;
      }
      if (payload.targets && before !== entry.current) {
        await record(
          result(
            'failed',
            `The value is ${before ?? 'unreadable'} now, not ${entry.current ?? 'the value this action set'}; it changed since, so it was not set back.`,
            before,
            before,
          ),
        );
        break;
      }
      await record(result('maybe_sent', ACTION_SENDING_NOTE, before, null));
      const set = await this.deps.cluster.callNode(action.connectionId, node, [
        'CONFIG',
        'SET',
        payload.parameter,
        target,
      ]);
      if (set.status !== 'replied') {
        if (set.status === 'reply_error') {
          this.refused.note(action.connectionId, 'CONFIG SET', set.message);
          this.supportCache.clear(action.connectionId);
        }
        const status = set.status === 'reply_error' ? 'failed' : set.status;
        await record(
          result(status, set.message, before, set.status === 'reply_error' ? before : null),
        );
        break;
      }
      const check = await this.deps.cluster.callNode(action.connectionId, node, [
        'CONFIG',
        'GET',
        payload.parameter,
      ]);
      const after =
        check.status === 'replied' ? configValueOf(check.reply, payload.parameter) : null;
      if (after !== target) {
        await record(
          result(
            'failed',
            check.status === 'replied'
              ? 'The value did not change.'
              : `Could not read the value back (${errorText(check)}).`,
            before,
            after,
          ),
        );
        break;
      }
      await record(result('done', null, before, after));
      done.push(node);
    }
    const verified =
      results.length === planned.length &&
      results.every((each) => each.status === 'done' || each.status === 'skipped');
    if (verified && done.length > 0) {
      if (payload.persist) {
        for (const node of done) {
          const rewrite = await this.deps.cluster.callNode(action.connectionId, node, [
            'CONFIG',
            'REWRITE',
          ]);
          if (rewrite.status !== 'replied') {
            warnings.push(
              `Not written to the config file on ${node.address}: ${errorText(rewrite)}. The change will be lost when that node restarts.`,
            );
          }
        }
      } else {
        warnings.push(
          'Not written to the config file. The change will be lost on restart unless you also set it in your configuration.',
        );
      }
    }
    const changed = results.filter((each) => each.status === 'done');
    const unsure = results.filter((each) => each.status !== 'done' && mayHaveChanged(each));
    if (unsure.length > 0) {
      warnings.push(
        `${unsure
          .map((each) => each.address)
          .join(
            ', ',
          )} may have been changed too: the command was sent and the new value could not be read back. Revert sets it back if it was.`,
      );
    }
    if (!verified && changed.length > 0) {
      warnings.push(
        `The run stopped before every node was set, so nothing was written to the config file. The change on ${changed
          .map((each) => each.address)
          .join(
            ', ',
          )} will be lost when ${changed.length === 1 ? 'that node restarts' : 'those nodes restart'}.`,
      );
    }
    return { nodes: results, verified, warnings };
  }

  revert(action: Action): ActionDraft | null {
    const payload = action.payload as ConfigSetPayload;
    const restore = (action.result?.nodes ?? []).filter(
      (node) => mayHaveChanged(node) && node.before !== this.targetOf(payload, node.nodeId),
    );
    if (restore.length === 0) return null;
    const targets = Object.fromEntries(restore.map((node) => [node.nodeId, node.before as string]));
    return {
      findingKey: `revert:${action.id}`,
      title: `Revert ${payload.parameter} to its previous value`,
      reason: `Undoes action ${action.id}.`,
      nodeIds: restore.map((node) => node.nodeId),
      commands: restore.map((node) => ({
        nodeId: node.nodeId,
        address: node.address,
        command: `CONFIG SET ${payload.parameter} ${node.before}`,
      })),
      payload: {
        hazardId: payload.hazardId,
        parameter: payload.parameter,
        target: payload.target,
        persist: payload.persist,
        nodes: restore.map((node) => ({
          nodeId: node.nodeId,
          address: node.address,
          current: node.after ?? this.targetOf(payload, node.nodeId),
        })),
        targets,
      },
    };
  }
}
