import { actionNodeMayHaveChanged, configRevertNodes } from '@betterdb/shared';
import type { Action, ActionNodeResult, ActionPayload, ActionResult } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
import type { ActionDraft, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { RefusedCommands } from './kind-support';
import { configArg } from './config-drift';

export interface ConfigClusterPort {
  readSlotMoves(connectionId: string): Promise<SlotMoveRead>;
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall>;
}

// How a config kind reads and sets one parameter. A parameter that holds several values in
// one reply compares and sets only its own part.
export interface ConfigRolloutParameter {
  name: string;
  read(reply: unknown): string | null;
  setArgs(target: string): string[];
  // Whether two values read() returned are the same setting; exact by default.
  same?(a: string, b: string): boolean;
  // What the node lacks when read() finds nothing; "no parameter <name>" by default.
  missing?: string;
}

export interface ConfigRolloutPlan {
  parameter: ConfigRolloutParameter;
  // `current` is what the node held when the action was made; null when it was not recorded.
  nodes: readonly { nodeId: string; address: string; current: string | null }[];
  targetOf(nodeId: string): string;
  // all: stop at the first node that cannot be set as planned.
  // per_node: set each node from the value recorded for it, so a node that holds another value
  // now is left alone and the others still run.
  // revert: per_node, setting nodes back to the value they had before an earlier action.
  mode: 'all' | 'per_node' | 'revert';
  // all: also stop at a node that holds another value than its recorded `current`, for a
  // target worked out from that value.
  requireCurrent?: boolean;
  persist: boolean;
  // A revert: whether the action it undoes wrote the node's config file, when that was
  // recorded.
  undoneWritten?(nodeId: string): boolean | undefined;
}

export interface ConfigRolloutDeps {
  cluster: ConfigClusterPort;
  refused: RefusedCommands;
  onRefused(): void;
}

export type ConfigRead =
  | { status: 'value'; value: string }
  | { status: 'absent' }
  | { status: 'failed'; message: string };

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

// A parameter whose whole CONFIG GET value is compared and set as it is.
export function plainConfigParameter(name: string): ConfigRolloutParameter {
  return {
    name,
    read: (reply) => configValueOf(reply, name),
    setArgs: (target) => ['CONFIG', 'SET', name, target],
  };
}

export function configOrderOf(nodes: readonly SlotMoveNode[]): Map<string, number> {
  const sorted = [...nodes].sort(
    (a, b) =>
      (a.role === 'master' ? 0 : 1) - (b.role === 'master' ? 0 : 1) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return new Map(sorted.map((node, index) => [node.id, index]));
}

const errorText = (call: NodeCommandCall) => ('message' in call ? call.message : '');

export async function readNodeConfig(
  cluster: ConfigClusterPort,
  connectionId: string,
  node: SlotMoveNode,
  parameter: ConfigRolloutParameter,
): Promise<ConfigRead> {
  const call = await cluster.callNode(connectionId, node, ['CONFIG', 'GET', parameter.name]);
  if (call.status !== 'replied') return { status: 'failed', message: errorText(call) };
  const value = parameter.read(call.reply);
  return value === null ? { status: 'absent' } : { status: 'value', value };
}

// Sets the parameter node by node, primaries first, reading each node before and after.
// Stops at the first node that refuses or does not read back the new value.
export async function runConfigRollout(
  deps: ConfigRolloutDeps,
  connectionId: string,
  plan: ConfigRolloutPlan,
  context: ActionRunContext,
): Promise<ActionResult> {
  const { parameter } = plan;
  const revert = plan.mode === 'revert';
  const perNode = plan.mode !== 'all';
  const name = parameter.name;
  const same = (a: string, b: string) => (parameter.same ? parameter.same(a, b) : a === b);
  const missing = parameter.missing ?? `no parameter ${name}`;
  const results: ActionNodeResult[] = [];
  const warnings: string[] = [];
  const record = async (result: ActionNodeResult) => {
    const at = results.findIndex((each) => each.nodeId === result.nodeId);
    if (at === -1) results.push(result);
    else results[at] = result;
    await context.note(result);
  };
  const nodes = (await deps.cluster.readSlotMoves(connectionId)).nodes;
  const order = configOrderOf(nodes);
  const planned = [...plan.nodes].sort(
    (a, b) =>
      (order.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER) ||
      (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0),
  );
  const done: SlotMoveNode[] = [];
  for (const entry of planned) {
    const target = plan.targetOf(entry.nodeId);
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
      // Not written to the config file (yet): recorded so a revert of this knows, for every
      // node this may have changed. A CONFIG REWRITE that replies later marks it written.
      ...(status === 'done' || status === 'maybe_sent' || status === 'failed'
        ? { written: false }
        : {}),
    });
    const node = nodes.find((each) => each.id === entry.nodeId);
    if (!node) {
      await record(
        result('not_sent', 'The node is no longer in the cluster; nothing was sent.', null, null),
      );
      if (perNode) continue;
      break;
    }
    const read = await readNodeConfig(deps.cluster, connectionId, node, parameter);
    if (read.status === 'failed') {
      await record(
        result(
          'not_sent',
          `Could not read ${name} (${read.message}); nothing was sent.`,
          null,
          null,
        ),
      );
      break;
    }
    if (read.status === 'absent') {
      await record(result('not_sent', `The node has ${missing}; nothing was sent.`, null, null));
      if (perNode) continue;
      break;
    }
    const before = read.value;
    if (same(before, target)) {
      await record(result('skipped', null, before, before));
      continue;
    }
    if (
      (perNode && (entry.current === null || !same(before, entry.current))) ||
      (!perNode &&
        plan.requireCurrent === true &&
        entry.current !== null &&
        !same(before, entry.current))
    ) {
      await record(
        result(
          'failed',
          revert
            ? `The value is ${before} now, not ${entry.current ?? 'the value this action set'}; it changed since, so it was not set back.`
            : `The value is ${before} now, not ${entry.current ?? 'the value proposed'}; it changed since this was proposed, so it was not changed.`,
          before,
          before,
        ),
      );
      if (perNode) continue;
      break;
    }
    await record(result('maybe_sent', ACTION_SENDING_NOTE, before, null));
    // Read again after the note is stored, so a change made while it was written is not
    // overwritten. The read and the set are still two commands.
    const recheck = await readNodeConfig(deps.cluster, connectionId, node, parameter);
    if (recheck.status === 'value' && same(recheck.value, target)) {
      await record(result('skipped', null, target, target));
      continue;
    }
    if (recheck.status !== 'value' || !same(recheck.value, before)) {
      await record(
        result(
          'not_sent',
          recheck.status === 'failed'
            ? `Could not read ${name} again (${recheck.message}); nothing was sent.`
            : `The value changed to ${recheck.status === 'value' ? recheck.value : 'no value'} while the change was being recorded; nothing was sent.`,
          before,
          recheck.status === 'value' ? recheck.value : null,
        ),
      );
      if (perNode && recheck.status !== 'failed') continue;
      break;
    }
    const setArgs = parameter.setArgs(target);
    const set = await deps.cluster.callNode(connectionId, node, setArgs);
    if (set.status !== 'replied') {
      if (set.status === 'reply_error') {
        deps.refused.note(connectionId, setArgs.slice(0, 2).join(' '), set.message);
        deps.onRefused();
      }
      const status = set.status === 'reply_error' ? 'failed' : set.status;
      await record(
        result(status, set.message, before, set.status === 'reply_error' ? before : null),
      );
      break;
    }
    const check = await readNodeConfig(deps.cluster, connectionId, node, parameter);
    const after = check.status === 'value' ? check.value : null;
    if (after === null || !same(after, target)) {
      await record(
        result(
          'failed',
          check.status === 'failed'
            ? `Could not read the value back (${check.message}).`
            : after === before
              ? 'The value did not change.'
              : `The server stores ${after ?? 'no value'} for ${target}, so the change could not be confirmed.`,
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
  const listOf = (entries: readonly { address: string }[]) =>
    entries.map((each) => each.address).join(', ');
  // Undefined when it is not known: CONFIG REWRITE went out and its answer did not come back.
  const markWritten = async (nodeId: string, written: boolean | undefined) => {
    const at = results.findIndex((each) => each.nodeId === nodeId);
    if (at === -1) return;
    const { written: _previous, ...rest } = results[at];
    await record(written === undefined ? rest : { ...rest, written });
  };
  const recordKept = nodes.some((node) => plan.undoneWritten?.(node.id) !== undefined);
  if (verified && plan.persist) {
    // A persisted revert also rewrites a node it skipped whose file the undone action wrote:
    // that file still holds the value the revert takes back.
    const rewrite = [
      ...done,
      ...(revert
        ? nodes.filter(
            (node) =>
              // Written, or not known when the undone action kept a record: its CONFIG
              // REWRITE went out without an answer.
              (plan.undoneWritten?.(node.id) === true ||
                (plan.undoneWritten?.(node.id) === undefined && recordKept)) &&
              results.some((each) => each.nodeId === node.id && each.status === 'skipped'),
          )
        : []),
    ];
    for (const node of rewrite) {
      // Unknown while it goes out, so a restart before the answer is kept does not leave a
      // definite "not written".
      await markWritten(node.id, undefined);
      const call = await deps.cluster.callNode(connectionId, node, ['CONFIG', 'REWRITE']);
      await markWritten(
        node.id,
        call.status === 'maybe_sent' ? undefined : call.status === 'replied',
      );
      if (call.status === 'maybe_sent') {
        warnings.push(
          `CONFIG REWRITE on ${node.address} got no answer: the config file may or may not hold the change.`,
        );
      } else if (call.status !== 'replied') {
        warnings.push(
          `Not written to the config file on ${node.address}: ${errorText(call)}. The change will be lost when that node restarts.`,
        );
      }
    }
  }
  // What a restart does to the nodes a revert set back, from what the undone action wrote.
  // Null when that was not recorded (an action from before it was kept).
  const afterRestart = (entries: readonly ActionNodeResult[]): string | null => {
    const lookup = (each: ActionNodeResult) => plan.undoneWritten?.(each.nodeId);
    if (entries.every((each) => lookup(each) === undefined)) return null;
    const back = entries.filter((each) => lookup(each) === true);
    const kept = entries.filter((each) => lookup(each) === false);
    const unsure = entries.filter((each) => lookup(each) === undefined);
    const pick = (list: readonly unknown[], one: string, many: string) =>
      list.length === 1 ? one : many;
    return [
      back.length > 0
        ? `${listOf(back)} ${pick(back, 'goes', 'go')} back to the value this undoes on restart: that change was written to the config file. To keep this value, set it in your configuration, or run CONFIG REWRITE on ${pick(back, 'that node', 'those nodes')}, which writes the whole running configuration.`
        : null,
      kept.length > 0
        ? `${listOf(kept)} ${pick(kept, 'keeps', 'keep')} this value on restart unless the config file was written since: the change this undoes was not written to it.`
        : null,
      unsure.length > 0
        ? `For ${listOf(unsure)} it is not known whether the change this undoes was written to the config file, so ${pick(unsure, 'it', 'they')} may go back to it on restart.`
        : null,
    ]
      .filter(Boolean)
      .join(' ');
  };
  const changed = results.filter((each) => each.status === 'done');
  if (verified && done.length > 0 && !plan.persist) {
    const known = revert ? afterRestart(changed) : null;
    warnings.push(
      known !== null
        ? `Not written to the config file. ${known}`
        : revert
          ? 'Not written to the config file. A restart keeps this value only if the config file holds it; to be sure, set it in your configuration, or run CONFIG REWRITE, which writes the whole running configuration.'
          : 'Not written to the config file. The change will be lost on restart unless you also set it in your configuration.',
    );
  }
  const unsure = results.filter((each) => each.status !== 'done' && actionNodeMayHaveChanged(each));
  if (unsure.length > 0) {
    warnings.push(
      `${listOf(unsure)} may have been changed too: the command was sent and the new value could not be read back. ${
        revert
          ? `Check ${unsure.length === 1 ? 'its value' : 'their values'}.`
          : 'Revert sets it back if it was.'
      }`,
    );
  }
  if (!verified && changed.length > 0) {
    // A per-node run goes on past a node it leaves alone, so it may not have stopped.
    const stopped = results.length < planned.length;
    const verb = revert ? 'set back' : 'set';
    const prefix = `${stopped ? `The run stopped before every node was ${verb}` : `Not every node was ${verb}`}, so nothing was written to the config file.`;
    const restart = changed.length === 1 ? 'that node restarts' : 'those nodes restart';
    const known = revert ? afterRestart(changed) : null;
    warnings.push(
      known !== null
        ? `${prefix} ${known}`
        : revert
          ? `${prefix} ${listOf(changed)} ${changed.length === 1 ? 'keeps' : 'keep'} the value set back only if the config file holds it when ${restart}.`
          : `${prefix} The change on ${listOf(changed)} will be lost when ${restart}.`,
    );
  }
  // A node a revert skipped already holds the value set back, but its config file may still
  // hold the undone one, unless this run rewrote it.
  if (revert && !(verified && plan.persist)) {
    const fileHoldsUndone = results.filter(
      (each) =>
        each.status === 'skipped' &&
        (plan.undoneWritten?.(each.nodeId) === true ||
          (plan.undoneWritten?.(each.nodeId) === undefined && recordKept)),
    );
    if (fileHoldsUndone.length > 0) {
      const one = fileHoldsUndone.length === 1;
      warnings.push(
        `${listOf(fileHoldsUndone)} already ${one ? 'holds' : 'hold'} the value set back, but the change this undoes was, or may have been, written to ${one ? 'its' : 'their'} config file: ${one ? 'it goes' : 'they go'} back to that on restart unless CONFIG REWRITE runs on ${one ? 'it' : 'them'}.`,
      );
    }
  }
  return { nodes: results, verified, warnings };
}

// How a command is shown for approval: the values quoted as CONFIG SET needs them.
export function configCommandText(args: readonly string[]): string {
  return args.map((arg, index) => (index < 2 ? arg : configArg(arg))).join(' ');
}

// The draft that sets each node an action changed back to the value it had before. Null when
// no node needs it. Each command is the one the rollout sends.
export function configRevertDraft(
  action: Action,
  parameter: ConfigRolloutParameter,
  payloadOf: (
    restore: ActionNodeResult[],
    targets: Record<string, string>,
    undoneWritten: Record<string, boolean> | undefined,
  ) => ActionPayload,
): ActionDraft | null {
  const restore = configRevertNodes(action);
  if (restore.length === 0) return null;
  const targets = Object.fromEntries(restore.map((node) => [node.nodeId, node.before as string]));
  // What the undone action wrote to each node's config file, for every node it covered, when
  // that was recorded.
  const recorded = (action.result?.nodes ?? []).filter((node) => node.written !== undefined);
  const undoneWritten =
    recorded.length > 0
      ? Object.fromEntries(recorded.map((node) => [node.nodeId, node.written as boolean]))
      : undefined;
  return {
    findingKey: `revert:${action.id}`,
    title: `Revert ${parameter.name} to its previous value`,
    reason: `Undoes action ${action.id}.`,
    nodeIds: restore.map((node) => node.nodeId),
    commands: restore.map((node) => ({
      nodeId: node.nodeId,
      address: node.address,
      command: configCommandText(parameter.setArgs(node.before as string)),
    })),
    payload: payloadOf(restore, targets, undoneWritten),
  };
}
