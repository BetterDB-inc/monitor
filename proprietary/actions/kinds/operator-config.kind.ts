import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import {
  OPERATOR_REFRESH_DEFAULT_SECONDS,
  type Action,
  type ActionBlocker,
  type ActionKindSupport,
  type ActionNodeResult,
  type ActionResult,
  type ActionSupportIssue,
  type ConnectionManagedBy,
  type OperatorConfigCandidate,
  type OperatorConfigPayload,
  type OperatorPatchRecord,
} from '@betterdb/shared';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type {
  ActionApproveOptions,
  ActionDraft,
  ActionKindHandler,
  ActionRunContext,
} from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import { judgeActionSupport, maxModeOf } from '../action-support';
import type { ActionSupportSource } from './migration-cancel.kind';
import { RefusedCommands, SupportCache } from './kind-support';
import { CONFIG_ACTIONS_FLAG, configValueOf, type ConfigSetClusterPort } from './config-set.kind';
import { configArg } from './config-drift';
import {
  extraConfigValue,
  setExtraConfigDirective,
  unsafeValueReason,
} from '../operators/extra-config';
import {
  aliasesOf,
  appliesFor,
  driftEntriesOf,
  reconcilerOf,
  valkeyPath,
  type HyperspikeValkey,
} from '../operators/hyperspike';
import { KubeApiError, type KubePort } from '../operators/kube-client';
import type { CrRead, OperatorDriftService } from '../operators/operator-drift.service';

export const OPERATOR_PATCH_TIMEOUT_MS = 120_000;
export const OPERATOR_POLL_MS = 2_000;
// Past one operator refresh, the margin a revert waits for the drift entry to go.
export const OPERATOR_REFRESH_MARGIN_MS = 60_000;
// A note every so often while waiting, so the runner does not take the run for dead.
const PROGRESS_NOTE_MS = 30_000;

export interface OperatorConfigDeps {
  drift: OperatorDriftService;
  kube: KubePort;
  cluster: ConfigSetClusterPort;
  support: ActionSupportSource;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  patchTimeoutMs?: number;
}

const stale = (detail: string): ActionBlocker[] => [{ kind: 'stale', detail }];
const unknown = (detail: string): ActionBlocker[] => [{ kind: 'unknown', detail }];

const shortHash = (value: string) => createHash('sha1').update(value).digest('hex').slice(0, 12);

export function sameConfigValue(a: string, b: string): boolean {
  const x = a.trim();
  const y = b.trim();
  if (x.toLowerCase() === y.toLowerCase()) return true;
  return /^-?\d+$/.test(x) && /^-?\d+$/.test(y) && Number(x) === Number(y);
}

function runIdOf(info: unknown): string | null {
  return typeof info === 'string' ? (/^run_id:(\S+)/m.exec(info)?.[1] ?? null) : null;
}

function driftKey(drift: OperatorConfigPayload['drift']): string {
  return JSON.stringify(
    drift.map((each) => [each.pod, each.live]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function refreshMs(ref: ConnectionManagedBy): number {
  return (ref.refreshSeconds ?? OPERATOR_REFRESH_DEFAULT_SECONDS) * 1000;
}

const APPLIES_TEXT: Record<OperatorConfigPayload['applies'], string> = {
  live: 'The operator applies it live; no pod restarts.',
  restart: 'The operator restarts every pod to apply it.',
  may_restart:
    'BetterDB does not know this operator release, so it may restart every pod to apply it.',
};

export class OperatorConfigKind implements ActionKindHandler {
  readonly kind = 'operator_config' as const;
  readonly label = 'Fix drift the Valkey operator reports';
  readonly description =
    "Adds a drifted value to the Valkey resource's extraConfig, which sets it on every node, or sets the drifted node back to the operator's value.";
  readonly anonymousApprove = false;
  readonly gateChecks = { clusterState: true, allNodesReachable: true };
  // A patch of the resource reaches every node and may restart pods: a person approves it.
  readonly modeCeiling = 'approve' as const;

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly patchTimeoutMs: number;
  private readonly logger = new Logger(OperatorConfigKind.name);

  constructor(private readonly deps: OperatorConfigDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pollMs = deps.pollMs ?? OPERATOR_POLL_MS;
    this.patchTimeoutMs = deps.patchTimeoutMs ?? OPERATOR_PATCH_TIMEOUT_MS;
    this.refused = new RefusedCommands(this.now);
  }

  // The managed-by setting is read outside the cache: marking a connection takes effect at once.
  async support(connectionId: string): Promise<ActionKindSupport> {
    const base = await this.supportCache.read(connectionId, this.now(), async () => {
      const { support } = this.deps;
      const issues: ActionSupportIssue[] = [];
      const shared = support.shared(connectionId);
      if (shared.connected && support.clusterEnabled(connectionId) !== true) {
        issues.push({
          reason: 'not_cluster',
          detail: 'BetterDB matches pods to nodes by cluster node id, so this needs cluster mode.',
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
    if (this.deps.drift.managedBy(connectionId)) return base;
    const issues: ActionSupportIssue[] = [
      {
        reason: 'not_operator_managed',
        detail:
          'Mark the connection as run by the hyperspike valkey-operator in Settings to use this.',
      },
      ...base.issues,
    ];
    return { issues, maxMode: maxModeOf(issues) };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const read = await this.deps.drift.readCr(connectionId);
    if (read.status === 'not_managed') return [];
    // Anything else that is not a read leaves the open proposals as they are.
    if (read.status !== 'ok') throw new Error(read.detail);
    const { ref, cr } = read;
    const nodes = (await this.deps.cluster.readSlotMoves(connectionId)).nodes;
    const all = driftEntriesOf(cr, nodes).filter((entry) => !entry.declared);
    const entries = all.filter((entry) => entry.readOnly === null);
    const drafts: ActionDraft[] = [];
    for (const directive of [...new Set(entries.map((entry) => entry.directive))].sort()) {
      const group = entries.filter((entry) => entry.directive === directive);
      // The resource's value reaches every node, so it is offered only when BetterDB can act on
      // every drifted pod of the directive; each pod it can act on still gets its own revert.
      const whole = all.filter((entry) => entry.directive === directive).length === group.length;
      const drift = group.map((entry) => ({
        pod: entry.pod,
        nodeId: entry.nodeId as string,
        address: entry.address as string,
        live: entry.live,
      }));
      const add = whole ? this.addDraft(ref, cr, directive, group[0].expected, drift, nodes) : null;
      if (add) drafts.push(add);
      for (const one of drift) {
        const revert = this.revertNodeDraft(ref, cr, directive, group[0].expected, one);
        if (revert) drafts.push(revert);
      }
    }
    return drafts;
  }

  private addDraft(
    ref: ConnectionManagedBy,
    cr: HyperspikeValkey,
    directive: string,
    expected: string,
    drift: OperatorConfigPayload['drift'],
    nodes: readonly SlotMoveNode[],
  ): ActionDraft | null {
    const extraConfig = cr.spec?.extraConfig ?? '';
    const candidates: OperatorConfigCandidate[] = [];
    for (const value of [...new Set(drift.map((each) => each.live))].sort()) {
      const edit = setExtraConfigDirective(extraConfig, directive, value, aliasesOf(directive));
      if (!edit.ok) {
        this.logger.warn(`Not proposing to add ${directive} ${value} to the CR: ${edit.reason}`);
        return null;
      }
      candidates.push({ value, extraConfigAfter: edit.text, diff: edit.diff });
    }
    if (candidates.length === 0) return null;
    const version = cr.status?.workload?.operatorVersion ?? null;
    const applies = appliesFor(directive, version);
    const one = candidates.length === 1 ? candidates[0].value : null;
    const where = `${ref.namespace}/${ref.name}`;
    const pods = drift.map((each) => each.pod).join(', ');
    return {
      findingKey: `operator:add:${directive}:${shortHash(driftKey(drift))}`,
      title: one
        ? `Add ${directive} ${configArg(one)} to Valkey ${where}`
        : `Add ${directive} to Valkey ${where}`,
      reason: [
        `The operator reports ${directive} drifted on ${pods}: it expects ${configArg(expected)}.`,
        one
          ? `Adding it to extraConfig keeps ${configArg(one)} and sets it on all ${nodes.length} nodes, not only the drifted ones.`
          : `The drifted nodes hold different values (${candidates.map((each) => configArg(each.value)).join(', ')}); pick one at approval. It is set on all ${nodes.length} nodes, not only the drifted ones.`,
        APPLIES_TEXT[applies],
      ].join(' '),
      nodeIds: nodes.map((node) => node.id),
      commands: [
        {
          nodeId: 'resource',
          address: `valkey ${where}`,
          command: `PATCH spec.extraConfig: ${directive} ${one ? configArg(one) : '<value picked at approval>'}`,
        },
      ],
      payload: {
        operator: 'hyperspike',
        mode: 'add_to_cr',
        namespace: ref.namespace,
        name: ref.name,
        directive,
        value: one,
        candidates,
        expected,
        drift,
        nodes: nodes.map((node) => ({ nodeId: node.id, address: node.address })),
        applies,
        operatorVersion: version,
        extraConfigBefore: extraConfig,
        previous: extraConfigValue(extraConfig, directive),
        reconciledBy: reconcilerOf(cr),
        patchAnyway: false,
      } satisfies OperatorConfigPayload,
    };
  }

  private revertNodeDraft(
    ref: ConnectionManagedBy,
    cr: HyperspikeValkey,
    directive: string,
    expected: string,
    one: OperatorConfigPayload['drift'][number],
  ): ActionDraft | null {
    if (unsafeValueReason(expected)) return null;
    return {
      findingKey: `operator:revert:${directive}:${one.pod}:${shortHash(one.live)}`,
      title: `Set ${directive} back to ${configArg(expected)} on ${one.pod}`,
      reason: `The operator reports ${directive} ${configArg(one.live)} on ${one.pod} (${one.address}); the value it started with is ${configArg(expected)}. Only that node changes, and the Valkey resource is left as it is.`,
      nodeIds: [one.nodeId],
      commands: [
        {
          nodeId: one.nodeId,
          address: one.address,
          command: `CONFIG SET ${directive} ${configArg(expected)}`,
        },
      ],
      payload: {
        operator: 'hyperspike',
        mode: 'revert_node',
        namespace: ref.namespace,
        name: ref.name,
        directive,
        value: expected,
        candidates: [],
        expected,
        drift: [one],
        nodes: [{ nodeId: one.nodeId, address: one.address }],
        applies: 'live',
        operatorVersion: cr.status?.workload?.operatorVersion ?? null,
        extraConfigBefore: null,
        previous: null,
        reconciledBy: null,
        patchAnyway: false,
      } satisfies OperatorConfigPayload,
    };
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    if (existing.revertOf !== null || existing.findingKey === draft.findingKey) return false;
    const old = existing.payload as OperatorConfigPayload;
    const next = draft.payload as OperatorConfigPayload;
    if (old.mode !== next.mode || old.directive !== next.directive) return false;
    return old.mode === 'add_to_cr' || old.drift[0]?.pod === next.drift[0]?.pod;
  }

  approvalBlockers(action: Action, options: ActionApproveOptions): ActionBlocker[] {
    const payload = action.payload as OperatorConfigPayload;
    const blockers: ActionBlocker[] = [];
    const value = options.value ?? payload.value;
    if (payload.mode === 'add_to_cr') {
      if (value === null) {
        blockers.push({ kind: 'unsupported', detail: 'Pick the value to set.' });
      } else if (!payload.candidates.some((each) => each.value === value)) {
        blockers.push({
          kind: 'unsupported',
          detail: `${value} is not one of the values offered.`,
        });
      }
      if (payload.reconciledBy && !(options.patchAnyway ?? payload.patchAnyway)) {
        blockers.push({
          kind: 'unsupported',
          detail: `${payload.reconciledBy} manages this resource and may put the patch back. Copy the diff into its source, or choose to patch anyway.`,
        });
      }
    } else if (options.value !== undefined && options.value !== payload.value) {
      blockers.push({ kind: 'unsupported', detail: 'This action sets one value only.' });
    }
    return blockers;
  }

  withApproval(action: Action, options: ActionApproveOptions): OperatorConfigPayload {
    const payload = action.payload as OperatorConfigPayload;
    return {
      ...payload,
      value: options.value ?? payload.value,
      patchAnyway: options.patchAnyway ?? payload.patchAnyway,
    };
  }

  // Run before approval and again before the run: a change to extraConfig or to the drift
  // since the proposal makes it stale, which expires it so it is proposed again.
  async validate(action: Action): Promise<ActionBlocker[]> {
    const read = await this.deps.drift.readCr(action.connectionId);
    if (read.status !== 'ok') return unknown(read.detail);
    return this.changedSince(action, read);
  }

  private async changedSince(
    action: Action,
    read: Extract<CrRead, { status: 'ok' }>,
  ): Promise<ActionBlocker[]> {
    const payload = action.payload as OperatorConfigPayload;
    const { ref, cr } = read;
    if (ref.namespace !== payload.namespace || ref.name !== payload.name) {
      return stale('The connection now points at another Valkey resource.');
    }
    if (payload.mode === 'add_to_cr') {
      if ((cr.spec?.extraConfig ?? '') !== payload.extraConfigBefore) {
        return stale('extraConfig changed since this was proposed.');
      }
      const version = cr.status?.workload?.operatorVersion ?? null;
      if (appliesFor(payload.directive, version) !== payload.applies) {
        return stale('The operator release changed since this was proposed.');
      }
      if (payload.rollbackFrom !== undefined) return [];
    } else if (payload.rollbackFrom !== undefined) {
      const node = await this.nodeOf(action.connectionId, payload.nodes[0].nodeId);
      const value = node ? await this.readNode(action.connectionId, node, payload.directive) : null;
      if (value === null) return unknown(`Could not read ${payload.directive} on the node.`);
      if (!sameConfigValue(value, payload.rollbackFrom)) {
        return stale(`The node has ${payload.directive} ${configArg(value)} now.`);
      }
      return [];
    }
    const now = driftOf(cr, payload.directive);
    const same =
      payload.mode === 'add_to_cr'
        ? driftKey(now) === driftKey(payload.drift)
        : now.some(
            (each) => each.pod === payload.drift[0].pod && each.live === payload.drift[0].live,
          );
    if (!same) return stale(`The drift of ${payload.directive} changed since this was proposed.`);
    return [];
  }

  private async nodeOf(connectionId: string, nodeId: string): Promise<SlotMoveNode | null> {
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    return nodes.find((node) => node.id === nodeId) ?? null;
  }

  private async readNode(
    connectionId: string,
    node: SlotMoveNode,
    directive: string,
  ): Promise<string | null> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['CONFIG', 'GET', directive]);
    return call.status === 'replied' ? configValueOf(call.reply, directive) : null;
  }

  private async runIdOf(connectionId: string, node: SlotMoveNode): Promise<string | null> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['INFO', 'server']);
    return call.status === 'replied' ? runIdOf(call.reply) : null;
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as OperatorConfigPayload;
    // The gate checked this a moment ago; read once more, right before the change.
    const read = await this.deps.drift.readCr(action.connectionId);
    if (read.status !== 'ok') {
      return { nodes: [], verified: false, warnings: [`Nothing was changed: ${read.detail}`] };
    }
    const changed = await this.changedSince(action, read);
    if (changed.length > 0) {
      return {
        nodes: [],
        verified: false,
        warnings: [
          `Nothing was changed: ${changed[0].detail} It needs a new approval; BetterDB proposes it again if the drift is still there.`,
        ],
      };
    }
    this.deps.drift.forget(action.connectionId);
    return payload.mode === 'add_to_cr'
      ? this.patch(action, payload, read, context)
      : this.setNode(action, payload, read.ref, context);
  }

  private async patch(
    action: Action,
    payload: OperatorConfigPayload,
    read: Extract<CrRead, { status: 'ok' }>,
    context: ActionRunContext,
  ): Promise<ActionResult> {
    const { connectionId } = action;
    const value = payload.value;
    const candidate = payload.candidates.find((each) => each.value === value);
    if (value === null || !candidate) {
      return {
        nodes: [],
        verified: false,
        warnings: ['Nothing was changed: no value was picked.'],
      };
    }
    const resourceVersion = read.cr.metadata.resourceVersion ?? '';
    const record: OperatorPatchRecord = {
      resourceVersionBefore: resourceVersion,
      resourceVersionAfter: null,
      generation: null,
      diff: candidate.diff,
    };
    const nodes = (await this.deps.cluster.readSlotMoves(connectionId)).nodes;
    const results = new Map<string, ActionNodeResult>();
    const runIds = new Map<string, string | null>();
    const result = (
      node: SlotMoveNode,
      status: ActionNodeResult['status'],
      message: string | null,
      before: string | null,
      after: string | null,
    ): ActionNodeResult => ({
      nodeId: node.id,
      address: node.address,
      status,
      message,
      before,
      after,
      at: context.now(),
    });
    for (const node of nodes) {
      const before = await this.readNode(connectionId, node, payload.directive);
      runIds.set(node.id, await this.runIdOf(connectionId, node));
      const entry = result(node, 'maybe_sent', ACTION_SENDING_NOTE, before, null);
      results.set(node.id, entry);
      await context.note(entry);
    }
    const done = (warnings: string[], verified: boolean): ActionResult => ({
      nodes: [...results.values()],
      verified,
      warnings,
      operatorPatch: record,
    });

    let patched: HyperspikeValkey;
    try {
      patched = await this.deps.kube.mergePatch<HyperspikeValkey>(valkeyPath(read.ref), {
        metadata: { resourceVersion },
        spec: { extraConfig: candidate.extraConfigAfter },
      });
    } catch (err) {
      for (const [id, entry] of results) {
        const message =
          err instanceof KubeApiError && err.status === 409
            ? 'The Valkey resource changed while it was being patched (409 Conflict); nothing was changed. BetterDB does not retry: approve it again once it is proposed again.'
            : `The patch failed; nothing was changed: ${err instanceof Error ? err.message : String(err)}`;
        results.set(id, { ...entry, status: 'not_sent', message, after: entry.before });
      }
      return done([], false);
    }
    record.resourceVersionAfter = patched.metadata.resourceVersion ?? null;
    record.generation = patched.metadata.generation ?? null;

    const deadline = this.now() + this.patchTimeoutMs;
    let applied = false;
    let driftGone = false;
    let restarted: string[] = [];
    for (;;) {
      const current = await this.deps.drift.readCr(connectionId);
      if (current.status === 'ok') {
        const condition = current.cr.status?.conditions?.find((c) => c.type === 'ConfigApplied');
        applied =
          condition?.status === 'True' &&
          (condition.observedGeneration ?? 0) >= (record.generation ?? 0);
        driftGone = driftOf(current.cr, payload.directive).length === 0;
      }
      restarted = [];
      for (const node of nodes) {
        const entry = results.get(node.id) as ActionNodeResult;
        if (entry.status === 'done' || entry.status === 'failed') continue;
        const [after, runId] = [
          await this.readNode(connectionId, node, payload.directive),
          await this.runIdOf(connectionId, node),
        ];
        let next: ActionNodeResult;
        if (runId !== null && runIds.get(node.id) && runId !== runIds.get(node.id)) {
          restarted.push(node.address);
          next = result(
            node,
            'failed',
            'The node restarted while the change was applied.',
            entry.before,
            after,
          );
        } else if (after !== null && sameConfigValue(after, value)) {
          next = result(node, 'done', null, entry.before, after);
        } else {
          next = result(
            node,
            'maybe_sent',
            'Waiting for the operator to apply it.',
            entry.before,
            after,
          );
        }
        if (next.status !== entry.status || next.after !== entry.after) {
          results.set(node.id, next);
          await context.note(next);
        }
      }
      const allSet = [...results.values()].every((each) => each.status === 'done');
      if ((allSet && applied && driftGone) || restarted.length > 0 || this.now() >= deadline) break;
      await this.sleep(this.pollMs);
    }
    const allSet = [...results.values()].every((each) => each.status === 'done');
    const warnings: string[] = [];
    if (restarted.length > 0) warnings.push(`Restarted unexpectedly: ${restarted.join(', ')}.`);
    if (!applied) {
      warnings.push(
        `The operator did not report ConfigApplied for generation ${record.generation ?? '?'} within ${Math.round(this.patchTimeoutMs / 1000)}s.`,
      );
    }
    if (!driftGone) warnings.push(`The operator still reports drift of ${payload.directive}.`);
    if (!allSet) {
      const missing = [...results.values()].filter((each) => each.status !== 'done');
      warnings.push(
        `${missing.map((each) => each.address).join(', ')} did not report ${payload.directive} ${configArg(value)} in time.`,
      );
    }
    return done(warnings, allSet && applied && driftGone && restarted.length === 0);
  }

  // CONFIG SET on the one drifted node, through the same per-node path as config_set, then
  // waiting for the operator's next check to drop the drift entry.
  private async setNode(
    action: Action,
    payload: OperatorConfigPayload,
    ref: ConnectionManagedBy,
    context: ActionRunContext,
  ): Promise<ActionResult> {
    const { connectionId } = action;
    const planned = payload.nodes[0];
    const target = payload.value as string;
    const from = payload.rollbackFrom ?? payload.drift[0]?.live;
    const result = (
      status: ActionNodeResult['status'],
      message: string | null,
      before: string | null,
      after: string | null,
    ): ActionNodeResult => ({
      nodeId: planned.nodeId,
      address: planned.address,
      status,
      message,
      before,
      after,
      at: context.now(),
    });
    const end = async (entry: ActionNodeResult, verified: boolean, warnings: string[] = []) => {
      await context.note(entry);
      return { nodes: [entry], verified, warnings };
    };
    const node = await this.nodeOf(connectionId, planned.nodeId);
    if (!node)
      return end(
        result('not_sent', 'The node is no longer in the cluster; nothing was sent.', null, null),
        false,
      );
    const before = await this.readNode(connectionId, node, payload.directive);
    if (before === null) {
      return end(
        result('not_sent', `Could not read ${payload.directive}; nothing was sent.`, null, null),
        false,
      );
    }
    if (from !== undefined && !sameConfigValue(before, from)) {
      return end(
        result(
          'failed',
          `The value is ${before} now, not ${from}; it changed since this was approved, so it was not changed.`,
          before,
          before,
        ),
        false,
      );
    }
    await context.note(result('maybe_sent', ACTION_SENDING_NOTE, before, null));
    const set = await this.deps.cluster.callNode(connectionId, node, [
      'CONFIG',
      'SET',
      payload.directive,
      target,
    ]);
    if (set.status !== 'replied') {
      if (set.status === 'reply_error') {
        this.refused.note(connectionId, 'CONFIG SET', set.message);
        this.supportCache.clear(connectionId);
      }
      const status = set.status === 'reply_error' ? 'failed' : set.status;
      return end(
        result(status, set.message, before, set.status === 'reply_error' ? before : null),
        false,
      );
    }
    const after = await this.readNode(connectionId, node, payload.directive);
    if (after === null || !sameConfigValue(after, target)) {
      return end(
        result('failed', `The server stores ${after ?? 'no value'} for ${target}.`, before, after),
        false,
      );
    }
    // A rollback puts the drift back on purpose: there is nothing to wait for.
    if (payload.rollbackFrom !== undefined) return end(result('done', null, before, after), true);

    const waitMs = refreshMs(ref) + OPERATOR_REFRESH_MARGIN_MS;
    const deadline = this.now() + waitMs;
    let notedAt = this.now();
    await context.note(
      result('maybe_sent', "Set; waiting for the operator's next drift check.", before, after),
    );
    for (;;) {
      const current = await this.deps.drift.readCr(connectionId);
      const gone =
        current.status === 'ok' &&
        !driftOf(current.cr, payload.directive).some((each) => each.pod === payload.drift[0].pod);
      if (gone) return end(result('done', null, before, after), true);
      if (this.now() >= deadline) {
        return end(result('done', null, before, after), false, [
          `The value is set, but the operator still reported the drift after ${Math.round(waitMs / 1000)}s. Check its nodeStatusRefresh against the connection's drift check interval.`,
        ]);
      }
      if (this.now() - notedAt >= PROGRESS_NOTE_MS) {
        notedAt = this.now();
        await context.note(
          result('maybe_sent', "Set; waiting for the operator's next drift check.", before, after),
        );
      }
      await this.sleep(this.pollMs);
    }
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as OperatorConfigPayload;
    if (payload.value === null) return null;
    if (payload.mode === 'add_to_cr') {
      const read = await this.deps.drift.readCr(action.connectionId);
      if (read.status !== 'ok') return null;
      const set = extraConfigValue(read.cr.spec?.extraConfig ?? '', payload.directive);
      return set !== null && sameConfigValue(set, payload.value);
    }
    const node = await this.nodeOf(action.connectionId, payload.nodes[0].nodeId).catch(() => null);
    if (!node) return null;
    const value = await this.readNode(action.connectionId, node, payload.directive);
    return value === null ? null : sameConfigValue(value, payload.value);
  }

  // A rollback is a new action. One that added a line to extraConfig sets that line to the
  // value the nodes had before instead of removing it, since removing a line rolls the pods.
  revert(action: Action): ActionDraft | null {
    const payload = action.payload as OperatorConfigPayload;
    if (payload.value === null) return null;
    if (payload.mode === 'add_to_cr') {
      if (!action.result?.operatorPatch?.resourceVersionAfter) return null;
      const after = payload.candidates.find(
        (each) => each.value === payload.value,
      )?.extraConfigAfter;
      const back = payload.previous ?? payload.expected;
      if (after === undefined) return null;
      const edit = setExtraConfigDirective(
        after,
        payload.directive,
        back,
        aliasesOf(payload.directive),
      );
      if (!edit.ok || edit.change === 'unchanged') return null;
      const where = `${payload.namespace}/${payload.name}`;
      return {
        findingKey: `revert:${action.id}`,
        title: `Set ${payload.directive} back to ${configArg(back)} in Valkey ${where}`,
        reason: `Undoes action ${action.id}. ${payload.previous === null ? 'The line it added stays, set to the value the nodes had before, since removing it would restart the pods. ' : ''}${APPLIES_TEXT[payload.applies]}`,
        nodeIds: payload.nodes.map((node) => node.nodeId),
        commands: [
          {
            nodeId: 'resource',
            address: `valkey ${where}`,
            command: `PATCH spec.extraConfig: ${payload.directive} ${configArg(back)}`,
          },
        ],
        payload: {
          ...payload,
          value: back,
          candidates: [{ value: back, extraConfigAfter: edit.text, diff: edit.diff }],
          drift: [],
          extraConfigBefore: after,
          previous: payload.value,
          rollbackFrom: payload.value,
        },
      };
    }
    const node = action.result?.nodes.find((each) => each.status === 'done');
    if (!node || node.before === null) return null;
    return {
      findingKey: `revert:${action.id}`,
      title: `Set ${payload.directive} back to ${configArg(node.before)} on ${payload.drift[0]?.pod ?? node.address}`,
      reason: `Undoes action ${action.id}. The operator will report the drift again.`,
      nodeIds: [node.nodeId],
      commands: [
        {
          nodeId: node.nodeId,
          address: node.address,
          command: `CONFIG SET ${payload.directive} ${configArg(node.before)}`,
        },
      ],
      payload: { ...payload, value: node.before, rollbackFrom: payload.value },
    };
  }
}

// The undeclared drift the operator lists for directive: what a proposal answers.
function driftOf(cr: HyperspikeValkey, directive: string): OperatorConfigPayload['drift'] {
  return (cr.status?.configDrift ?? [])
    .filter((each) => each.directive.toLowerCase() === directive.toLowerCase() && !each.declared)
    .map((each) => ({ pod: each.pod, nodeId: '', address: '', live: each.live }));
}
