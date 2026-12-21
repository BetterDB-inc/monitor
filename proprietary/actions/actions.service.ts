import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  ACTION_DEFAULT_MODE,
  ACTION_KINDS,
  ACTION_MODES,
  ACTION_REVERT_WINDOW_MS,
  ACTION_SETTABLE_MODES,
  ACTION_ID_PREFIX,
  ACTION_OPEN_STATES,
  ACTION_PROPOSAL_TTL_MS,
  ACTION_TERMINAL_STATES,
  PLACEMENT_MODES,
  PLACEMENT_OPEN_STATES,
  PLACEMENT_TERMINAL_STATES,
  actionModeRank,
  type Action,
  type ActionGateResult,
  type ActionIgnore,
  type ActionIgnoreView,
  type ActionKind,
  type ActionKindStatus,
  type ActionKindSupport,
  type ActionMode,
  type ActionModeRecord,
  type ActionState,
  type ActionSupportIssue,
  type ActionSupportReason,
  type ActionView,
  type InboxItem,
  type InboxPage,
  type NativeActionKind,
  type PlacementActionState,
  type PlacementStatus,
  type StoredCacheProposal,
  type PlacementSupportReason,
  WEBHOOK_EVENTS_PRO_SERVICE,
  type IWebhookEventsProService,
} from '@betterdb/shared';
import { randomUUID } from 'crypto';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ActivityService, type ActivityInput } from '@app/activity/activity.service';
import { LicenseService } from '@proprietary/licenses/license.service';
import { Feature } from '@proprietary/licenses';
import { AnomalyService } from '../anomaly-detection/anomaly.service';
import { PlacementModeError, PlacementService } from '../placement/placement.service';
import {
  ACTION_KINDS_REGISTRY,
  type ActionApproveOptions,
  type ActionDraft,
  type ActionKindHandler,
} from './action-kind';
import { actionGate } from './action-gate';
import { readActionFacts, type ActionFactsPort } from './action-facts';
import { ActionSupportReader, effectiveActionMode, supportIssueMaxMode } from './action-support';
import { approverOf, SYSTEM_ACTIONS_ACTOR, type ActionRequest } from './action-actor';
import {
  ACTION_AUTO_PACE_WINDOW_MS,
  ACTION_BREAKER_LOOKBACK_MS,
  ACTIONS_AUTO_FLAG,
  autoPaceHold,
  nativeAutoDrop,
} from './actions-auto';
import { listAllActions } from './list-all-actions';
import {
  ACTION_HTTP_STATUS,
  actionRefusalStatus,
  type ActionApproveResult,
  type ActionIgnoreResult,
  type ActionRefusal,
  type ActionRejectResult,
  type ActionRevertResult,
} from './action-http';
import {
  cacheProposalInboxItem,
  INBOX_SOURCE_LIMIT,
  pageInbox,
  placementInboxItem,
  scaleRecommendationInboxItem,
} from './inbox-sources';

export const REJECTED_REASON_MAX = 500;
// Marks a rejection that also switched the finding off; the ignore, not the rejection, then
// keeps it from being proposed, so removing the ignore brings it back at once.
export const ACTION_IGNORED_MESSAGE = 'Rejected, and not proposed again on this cluster.';

const PLACEMENT_REASON_MAP: Partial<Record<PlacementSupportReason, ActionSupportReason>> = {
  per_node_connections: 'not_cluster',
  slot_stats_off: 'command_unavailable',
  module_unsupported: 'command_unavailable',
  not_dialed: 'agent_connection',
  copy_only: 'server_version',
};

export interface PlacementModePort {
  getStatus(connectionId: string): Promise<PlacementStatus>;
  setMode(connectionId: string, mode: ActionMode): Promise<PlacementStatus>;
}

export interface ActionsClusterPort extends ActionFactsPort {
  seedOf(connectionId: string): string;
}

export interface InboxQuery {
  open: boolean;
  kinds?: string[];
  cursor?: string;
  limit: number;
}

export function actionIdOf(): string {
  return `${ACTION_ID_PREFIX}${randomUUID()}`;
}

export function newAction(
  connectionId: string,
  kind: NativeActionKind,
  draft: ActionDraft,
  mode: ActionMode,
  now: number,
  revertOf: string | null = null,
): Action {
  return {
    id: actionIdOf(),
    connectionId,
    kind,
    state: 'proposed',
    modeAtCreation: mode,
    findingKey: draft.findingKey,
    title: draft.title,
    reason: draft.reason,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
    gateDecisions: [],
    proposedBy: 'system',
    approvedBy: null,
    rejectedReason: null,
    result: null,
    revertOf,
    revertedBy: null,
    createdAt: now,
    approvedAt: null,
    startedAt: null,
    endedAt: null,
    expiresAt: now + ACTION_PROPOSAL_TTL_MS,
    message: null,
  };
}

function revertActionOf(original: Action, draft: ActionDraft, now: number): Action {
  const revert = newAction(
    original.connectionId,
    original.kind,
    draft,
    'approve',
    now,
    original.id,
  );
  const windowEnd = (original.endedAt ?? now) + ACTION_REVERT_WINDOW_MS;
  return { ...revert, expiresAt: Math.min(revert.expiresAt, windowEnd) };
}

function placementSupportOf(status: PlacementStatus): ActionKindSupport {
  const issues: ActionSupportIssue[] = status.support.issues.map((issue) => ({
    reason: PLACEMENT_REASON_MAP[issue.reason] ?? (issue.reason as ActionSupportReason),
    detail: issue.detail,
  }));
  const available = PLACEMENT_MODES.filter((mode) => status.support.modes[mode].available);
  const maxMode = available.length > 0 ? available[available.length - 1] : 'observe';
  return { issues, maxMode };
}

export const ACTION_VIEW_GATE_TTL_MS = 10_000;

@Injectable()
export class ActionsService {
  private readonly logger = new Logger(ActionsService.name);
  private readonly handlers: Map<NativeActionKind, ActionKindHandler>;
  private readonly viewGates = new Map<string, { at: number; gate: Promise<ActionGateResult> }>();

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    @Inject(ACTION_KINDS_REGISTRY) handlers: ActionKindHandler[],
    @Inject(PlacementService) private readonly placement: PlacementModePort,
    @Inject(AnomalyService) private readonly cluster: ActionsClusterPort,
    private readonly supportReader: ActionSupportReader,
    @Optional() private readonly activity?: ActivityService,
    @Optional() private readonly license?: LicenseService,
    @Optional()
    @Inject(WEBHOOK_EVENTS_PRO_SERVICE)
    private readonly webhooks?: Pick<IWebhookEventsProService, 'dispatchActionAutoDropped'>,
  ) {
    this.handlers = new Map(handlers.map((handler) => [handler.kind, handler]));
  }

  seedOf(connectionId: string): string {
    return this.cluster.seedOf(connectionId);
  }

  handler(kind: string): ActionKindHandler | undefined {
    return this.handlers.get(kind as NativeActionKind);
  }

  handlerList(): ActionKindHandler[] {
    return [...this.handlers.values()];
  }

  async storedMode(seedId: string, kind: NativeActionKind): Promise<ActionMode> {
    return (await this.modeRecord(seedId, kind)).mode;
  }

  private async modeRecord(seedId: string, kind: NativeActionKind): Promise<ActionModeRecord> {
    const modes = await this.storage.getActionModes(seedId);
    return (
      modes.find((each) => each.kind === kind) ?? {
        kind,
        mode: ACTION_DEFAULT_MODE,
        updatedAt: 0,
        autoOptIn: null,
        autoDrop: null,
      }
    );
  }

  // Why Auto cannot run any native kind on this install, if it cannot.
  private autoSwitchIssues(): ActionSupportIssue[] {
    const issues: ActionSupportIssue[] = [];
    if (!this.supportReader.flag(ACTIONS_AUTO_FLAG)) {
      issues.push({
        reason: 'auto_flag_off',
        detail: `Auto for actions is off on this install (${ACTIONS_AUTO_FLAG}).`,
      });
    }
    if (!this.hasFeature(Feature.ACTIONS_AUTO)) {
      issues.push({ reason: 'tier', detail: 'Auto for actions needs an Enterprise licence.' });
    }
    // Even a kind an install without sign-in may approve: Auto is a standing grant, made by a
    // person who signed in.
    if (!this.supportReader.signIn()) {
      issues.push({
        reason: 'auto_no_sign_in',
        detail: 'Auto needs a signed-in admin to turn it on.',
      });
    }
    return issues;
  }

  // A kind's own support reaches Approve at most. A kind whose ceiling is Auto reaches Auto
  // when the install allows it; when it does not, the reasons are shown only to a kind stored
  // in Auto, so an install that never chose Auto sees nothing new.
  private supportWithAuto(
    handler: ActionKindHandler,
    support: ActionKindSupport,
    mode: ActionMode,
  ): ActionKindSupport {
    if (handler.modeCeiling !== 'auto' || support.maxMode !== 'approve') return support;
    const issues = this.autoSwitchIssues();
    if (issues.length === 0) return { ...support, maxMode: 'auto' };
    return mode === 'auto'
      ? { issues: [...support.issues, ...issues], maxMode: 'approve' }
      : support;
  }

  // Auto holds only while the connection points where it did when Auto was turned on, as for
  // slot moves: an admin who repoints the connection at another database turns Auto on there.
  private autoSupportHere(
    seedId: string,
    record: ActionModeRecord,
    support: ActionKindSupport,
  ): ActionKindSupport {
    const changed = this.hostChange(seedId, record);
    if (record.mode !== 'auto' || !changed) return support;
    return {
      issues: [...support.issues, changed],
      maxMode:
        actionModeRank(support.maxMode) > actionModeRank('approve') ? 'approve' : support.maxMode,
    };
  }

  private hostChange(seedId: string, record: ActionModeRecord): ActionSupportIssue | null {
    const optIn = record.autoOptIn;
    if (!optIn) return null;
    const { host, port } = this.supportReader.connectionOf(seedId);
    if (optIn.host === host && optIn.port === port) return null;
    return {
      reason: 'host_changed',
      detail: `Auto was turned on for ${optIn.host}:${optIn.port}, and this connection now points at ${host}:${port}.`,
    };
  }

  async effectiveMode(
    seedId: string,
    handler: ActionKindHandler,
  ): Promise<{
    mode: ActionMode;
    support: ActionKindSupport;
    effective: ActionMode;
    record: ActionModeRecord;
  }> {
    const [record, own] = await Promise.all([
      this.modeRecord(seedId, handler.kind),
      handler.support(seedId),
    ]);
    const support = this.autoSupportHere(
      seedId,
      record,
      this.supportWithAuto(handler, own, record.mode),
    );
    let effective = effectiveActionMode(record.mode, support);
    // A stored Auto runs only under an admin's typed opt-in.
    if (effective === 'auto' && !record.autoOptIn) effective = 'approve';
    return { mode: record.mode, support, effective, record };
  }

  async kinds(connectionId: string): Promise<ActionKindStatus[]> {
    const seedId = this.seedOf(connectionId);
    const kinds = ACTION_KINDS.filter((kind) => kind === 'slot_move' || this.handlers.has(kind));
    return Promise.all(kinds.map((kind) => this.kindStatus(seedId, kind)));
  }

  async kindStatus(seedId: string, kind: ActionKind): Promise<ActionKindStatus> {
    if (kind === 'slot_move') {
      const status = await this.placement.getStatus(seedId);
      return {
        kind,
        label: 'Slot move',
        description:
          'Moves slots off a hot shard. Its policy and approvals are on the Cluster page.',
        backedBy: 'placement',
        mode: status.mode,
        effectiveMode: status.effectiveMode,
        selectableModes: status.selectableModes,
        support: placementSupportOf(status),
        settingsLink: '/cluster',
        // Placement keeps its own opt-in and drop, shown on the Cluster page.
        modeCeiling: 'auto',
        autoOptIn: null,
        autoDrop: null,
        connectionName: status.connectionName,
        connectionAddress: this.addressOf(seedId),
        autoPaceHold: null,
      };
    }
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`No handler for action kind ${kind}`);
    const { mode, support, effective, record } = await this.effectiveMode(seedId, handler);
    return {
      kind,
      label: handler.label,
      description: handler.description,
      backedBy: 'actions',
      mode,
      effectiveMode: effective,
      selectableModes: ACTION_SETTABLE_MODES.filter(
        (each) =>
          actionModeRank(each) <= Math.max(actionModeRank(support.maxMode), actionModeRank(mode)),
      ),
      support,
      settingsLink: null,
      modeCeiling: handler.modeCeiling,
      autoOptIn: record.autoOptIn,
      autoDrop: record.autoDrop,
      connectionName: this.supportReader.connectionOf(seedId).name,
      connectionAddress: this.addressOf(seedId),
      autoPaceHold: effective === 'auto' ? await this.autoPace(seedId, Date.now()) : null,
    };
  }

  private addressOf(seedId: string): string {
    const { host, port } = this.supportReader.connectionOf(seedId);
    return `${host}:${port}`;
  }

  async setMode(
    connectionId: string,
    kind: ActionKind,
    mode: ActionMode,
    request: ActionRequest,
    confirmName?: string,
    confirmAddress?: string,
  ): Promise<ActionKindStatus | ActionRefusal> {
    const seedId = this.seedOf(connectionId);
    const result = await this.applyMode(seedId, kind, mode, request, confirmName, confirmAddress);
    this.record(request, {
      action: 'action.mode',
      statusCode: 'status' in result ? actionRefusalStatus(result) : 200,
      connectionId: seedId,
      targetType: 'action_kind',
      targetId: kind,
      details: { mode },
    });
    return result;
  }

  private async applyMode(
    seedId: string,
    kind: ActionKind,
    mode: ActionMode,
    request: ActionRequest,
    confirmName?: string,
    confirmAddress?: string,
  ): Promise<ActionKindStatus | ActionRefusal> {
    if (!ACTION_MODES.includes(mode)) return { status: 'bad_mode', message: 'Unknown mode.' };
    if (kind === 'slot_move') {
      try {
        await this.placement.setMode(seedId, mode);
      } catch (err) {
        if (err instanceof PlacementModeError) {
          return err.blockedBy
            ? { status: 'mode_unavailable', blockedBy: err.blockedBy, detail: err.message }
            : { status: 'bad_mode', message: err.message };
        }
        throw err;
      }
      return this.kindStatus(seedId, kind);
    }
    const handler = this.handlers.get(kind);
    if (!handler) return { status: 'bad_mode', message: `Unknown action kind ${kind}.` };
    if (mode === 'auto') {
      return this.applyAuto(seedId, handler, request, confirmName, confirmAddress);
    }
    // Support caps how far a mode may be raised. Lowering it is always allowed, so a kind
    // can go from Approve to Recommend while a temporary cap holds it at Observe.
    const { mode: current, support } = await this.effectiveMode(seedId, handler);
    if (
      actionModeRank(mode) > actionModeRank(support.maxMode) &&
      actionModeRank(mode) > actionModeRank(current)
    ) {
      const issue =
        support.issues.find(
          (each) => actionModeRank(supportIssueMaxMode(each.reason)) < actionModeRank(mode),
        ) ?? support.issues[0];
      return {
        status: 'mode_unavailable',
        blockedBy: issue?.reason ?? 'unsupported',
        detail: issue?.detail ?? `The ${mode} mode is not supported here.`,
      };
    }
    // Any mode an admin picks clears the opt-in and a drop.
    await this.storage.saveActionMode(seedId, kind, mode, Date.now(), null);
    if (mode === 'observe') await this.expireProposals(seedId, handler.kind);
    return this.kindStatus(seedId, kind);
  }

  // Auto is chosen with the connection's name typed, as for slot moves, and only where the
  // kind's ceiling and the install allow it. Choosing it again renews the opt-in.
  private async applyAuto(
    seedId: string,
    handler: ActionKindHandler,
    request: ActionRequest,
    confirmName: string | undefined,
    confirmAddress: string | undefined,
  ): Promise<ActionKindStatus | ActionRefusal> {
    if (handler.modeCeiling !== 'auto') {
      return {
        status: 'mode_unavailable',
        blockedBy: 'mode_ceiling',
        detail: 'This kind of action never runs on Auto.',
      };
    }
    const own = await handler.support(seedId);
    const issue =
      own.issues.find(
        (each) => actionModeRank(supportIssueMaxMode(each.reason)) < actionModeRank('auto'),
      ) ?? this.autoSwitchIssues()[0];
    if (issue) return { status: 'mode_unavailable', blockedBy: issue.reason, detail: issue.detail };
    // Typed by a person in a session, as for slot moves: not by an API token or the CLI.
    if (request.actor.via !== 'session') {
      return {
        status: 'mode_unavailable',
        blockedBy: 'no_sign_in',
        detail: 'Auto can only be turned on by an admin signed in to the web app.',
      };
    }
    if (confirmName !== this.supportReader.connectionOf(seedId).name) {
      return {
        status: 'bad_mode',
        message: 'Type the name of this connection in confirmName to turn on Auto.',
      };
    }
    // The grant is tied to an address: the admin confirms the one they were shown, so a
    // connection pointed elsewhere while they read the dialog is not granted unseen.
    const { host, port } = this.supportReader.connectionOf(seedId);
    const address = `${host}:${port}`;
    if (confirmAddress === undefined) {
      return {
        status: 'bad_mode',
        message: `Send the address this connection points at (${address}) in confirmAddress to turn on Auto.`,
      };
    }
    if (confirmAddress !== address) {
      return {
        status: 'bad_mode',
        message: `This connection now points at ${address}, not ${confirmAddress}. Turn on Auto again to confirm the new address.`,
      };
    }
    const now = Date.now();
    const { actor } = request;
    await this.storage.saveActionMode(seedId, handler.kind, 'auto', now, {
      userId: actor.userId,
      email: actor.via === 'anonymous' ? null : actor.email,
      at: now,
      host,
      port,
    });
    return this.kindStatus(seedId, handler.kind);
  }

  // Why Auto may not start another action on the cluster now, or null. The caller checks it
  // once before it tries its proposals.
  async autoPace(seedId: string, now: number): Promise<string | null> {
    // Those approved in the last hour, and every one still waiting or running, however long
    // ago it was proposed: a run can outlast its proposal's window.
    const [recent, open] = await Promise.all([
      listAllActions(this.storage, seedId, {
        createdFrom: now - ACTION_PROPOSAL_TTL_MS - ACTION_AUTO_PACE_WINDOW_MS,
      }),
      listAllActions(this.storage, seedId, { states: ['approved', 'running'] }),
    ]);
    const seen = new Set(recent.map((action) => action.id));
    return autoPaceHold([...recent, ...open.filter((action) => !seen.has(action.id))], now);
  }

  // Whether Auto still holds for a kind under the opt-in made at optInAt: the kind in Auto
  // now, under that same grant. Checked right before an action is approved by Auto and again
  // before it runs.
  async autoInForce(seedId: string, handler: ActionKindHandler, optInAt: number): Promise<boolean> {
    const { effective, record } = await this.effectiveMode(seedId, handler);
    return effective === 'auto' && record.autoOptIn?.at === optInAt;
  }

  // Whether the grant an Auto-started action was approved under still holds: the kind is
  // stored in Auto under the opt-in it was approved under, and the install still allows Auto.
  // Lowering the mode, a new opt-in, the flag, the licence or sign-in going away, or the
  // connection pointing elsewhere end it. A passing support cap, such as a dropped connection,
  // does not: the gate holds the action.
  async autoGrantHolds(action: Action, handler: ActionKindHandler): Promise<boolean> {
    const record = await this.modeRecord(action.connectionId, handler.kind);
    return (
      record.mode === 'auto' &&
      record.autoOptIn !== null &&
      action.approvedAt !== null &&
      record.autoOptIn.at <= action.approvedAt &&
      handler.modeCeiling === 'auto' &&
      this.autoSwitchIssues().length === 0 &&
      this.hostChange(action.connectionId, record) === null
    );
  }

  // Starts a proposal of a kind in Auto without an admin, through the same gate as an
  // approval: 'started', 'held' when the gate holds this one, or 'off' when Auto is no longer
  // in force, so the caller tries no more. Any open proposal may start, also one made before
  // the opt-in; reverts never do. The caller checks the pace first.
  async autoStart(
    action: Action,
    handler: ActionKindHandler,
    optInAt: number,
    now: number,
  ): Promise<'started' | 'held' | 'off'> {
    if (action.state !== 'proposed' || action.revertOf !== null) return 'held';
    if (action.expiresAt <= now) return 'held';
    if (!(await this.autoInForce(action.connectionId, handler, optInAt))) return 'off';
    const gate = await this.gateFor(action, handler, { purpose: 'auto' });
    const gateDecisions = [...action.gateDecisions, gate];
    if (!gate.allowed) {
      const stale = gate.blockers.find((blocker) => blocker.kind === 'stale');
      if (stale) {
        await this.storage.transitionAction(action.id, ['proposed'], {
          state: 'expired',
          gateDecisions,
          message: stale.detail,
        });
      } else {
        // Kept once per change of blockers, so a held proposal does not grow every pass.
        const last = action.gateDecisions[action.gateDecisions.length - 1];
        if (JSON.stringify(last?.blockers) !== JSON.stringify(gate.blockers)) {
          await this.storage.transitionAction(action.id, ['proposed'], {
            state: 'proposed',
            gateDecisions,
          });
        }
      }
      return 'held';
    }
    // The grant is read again right before the approval: an admin may have lowered the mode,
    // or the breaker tripped, while the gate was read.
    if (await this.checkAuto(action.connectionId, handler, Date.now())) return 'off';
    if (!(await this.autoInForce(action.connectionId, handler, optInAt))) return 'off';
    const approved = await this.storage.transitionAction(action.id, ['proposed'], {
      state: 'approved',
      approvedBy: approverOf(SYSTEM_ACTIONS_ACTOR),
      approvedAt: Date.now(),
      gateDecisions,
      startedBy: 'auto',
      payload: handler.withApproval ? handler.withApproval(action, {}) : action.payload,
    });
    if (!approved) return 'held';
    this.record(
      { actor: SYSTEM_ACTIONS_ACTOR, ip: '' },
      {
        action: 'action.approve',
        statusCode: 200,
        connectionId: action.connectionId,
        targetType: 'action',
        targetId: action.id,
        details: { kind: action.kind, title: action.title, startedBy: 'auto' },
      },
    );
    return 'started';
  }

  // Drops a kind in Auto back to Approve when the breaker trips or a lasting issue appears.
  // True when this call dropped it.
  async checkAuto(seedId: string, handler: ActionKindHandler, now: number): Promise<boolean> {
    const record = await this.modeRecord(seedId, handler.kind);
    const optIn = record.autoOptIn;
    if (record.mode !== 'auto' || !optIn) return false;
    // A monitor pointed elsewhere does not judge the grant, as for slot moves.
    if (this.hostChange(seedId, record)) return false;
    const support = this.supportWithAuto(handler, await handler.support(seedId), record.mode);
    // Every action of the kind since the opt-in, up to a month back: an action can end long
    // after it was made, when it is recovered after a restart.
    const recent = await listAllActions(this.storage, seedId, {
      kinds: [handler.kind],
      // Only an action that ended can count.
      states: ['failed', 'blocked', 'succeeded'],
      // An action approved after the opt-in may have been proposed before it.
      createdFrom: Math.max(optIn.at - ACTION_PROPOSAL_TTL_MS, now - ACTION_BREAKER_LOOKBACK_MS),
    });
    const drop = nativeAutoDrop({
      optInAt: optIn.at,
      issues: support.issues,
      recent,
      now,
      countsAgainst: handler.countsAgainstAuto?.bind(handler),
    });
    if (!drop) return false;
    const dropped = await this.storage.dropActionAuto(seedId, handler.kind, optIn.at, {
      ...drop,
      at: now,
    });
    // Another monitor sharing the storage dropped it first, and reported it.
    if (!dropped) return false;
    this.logger.warn(`Auto for ${handler.kind} on ${seedId} dropped to Approve: ${drop.detail}`);
    this.record(
      { actor: SYSTEM_ACTIONS_ACTOR, ip: '' },
      {
        action: 'action.mode',
        statusCode: 200,
        connectionId: seedId,
        targetType: 'action_kind',
        targetId: handler.kind,
        details: { from: 'auto', to: 'approve', reason: drop.reason, detail: drop.detail },
      },
    );
    const { host, port } = this.supportReader.connectionOf(seedId);
    this.webhooks
      ?.dispatchActionAutoDropped({
        connectionId: seedId,
        kind: handler.kind,
        reason: drop.reason,
        detail: drop.detail,
        message: `Auto for ${handler.label} was set back to Approve: ${drop.detail}`,
        timestamp: now,
        instance: { host, port },
      })
      .catch((err: unknown) => {
        this.logger.error(`Failed to dispatch action.auto.dropped for ${seedId}`, err);
      });
    return true;
  }

  private async expireProposals(seedId: string, kind: NativeActionKind): Promise<void> {
    let cursor: string | undefined;
    do {
      // Observe means nothing runs: an approved action still waiting on a blocker ends too.
      // Reverts stay, so a bad change can still be undone after the kind is switched off.
      const page = await this.storage.listActions(seedId, {
        states: ['proposed', 'approved'],
        kinds: [kind],
        cursor,
        limit: 200,
      });
      for (const action of page.items) {
        if (action.revertOf !== null) continue;
        await this.storage.transitionAction(action.id, [action.state], {
          state: 'expired',
          message: 'The mode was set to Observe.',
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  async read(connectionId: string, id: string): Promise<Action | null> {
    const action = await this.storage.getAction(id);
    if (!action || action.connectionId !== this.seedOf(connectionId)) return null;
    return action;
  }

  async view(connectionId: string, id: string): Promise<ActionView | null> {
    const action = await this.read(connectionId, id);
    if (!action) return null;
    const handler = this.handlers.get(action.kind);
    const gate =
      handler && (action.state === 'proposed' || action.state === 'approved')
        ? await this.viewGate(action, handler)
        : null;
    return this.viewOf(action, gate);
  }

  // Every open card of every viewer polls this, and a gate reads the cluster. The gate shown
  // on a card is shared for a few seconds; approving and running always read a fresh one.
  private viewGate(action: Action, handler: ActionKindHandler): Promise<ActionGateResult> {
    const now = Date.now();
    const key = `${action.id}:${action.state}`;
    const cached = this.viewGates.get(key);
    if (cached && now - cached.at < ACTION_VIEW_GATE_TTL_MS) return cached.gate;
    for (const [each, entry] of this.viewGates) {
      if (now - entry.at >= ACTION_VIEW_GATE_TTL_MS) this.viewGates.delete(each);
    }
    const gate = this.gateFor(action, handler, {
      ignoreMode: action.state === 'approved' || action.revertOf !== null,
    });
    this.viewGates.set(key, { at: now, gate });
    gate.catch(() => this.viewGates.delete(key));
    return gate;
  }

  viewOf(action: Action, gate: ActionGateResult | null, now = Date.now()): ActionView {
    const handler = this.handlers.get(action.kind);
    const ignoreKey = handler?.ignoreKeyOf?.(action) ?? null;
    return {
      ...action,
      gate,
      revertible: this.revertBlocker(action, now) === null,
      ignoreKey,
      ignoreLabel: ignoreKey === null ? null : (handler?.ignoreLabelOf?.(ignoreKey) ?? ignoreKey),
    };
  }

  async gateFor(
    action: Action,
    handler: ActionKindHandler,
    options: { ignoreMode?: boolean; purpose?: 'approve' | 'auto' } = {},
  ): Promise<ActionGateResult> {
    const now = Date.now();
    const [{ effective, support }, facts, kindBlockers] = await Promise.all([
      this.effectiveMode(action.connectionId, handler),
      readActionFacts({ storage: this.storage, cluster: this.cluster }, action, handler.gateChecks),
      handler.validate(action).catch((err: unknown) => [
        {
          kind: 'unknown' as const,
          detail: `Could not check the action: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]),
    ]);
    return actionGate({
      action,
      handler,
      mode: options.ignoreMode ? 'approve' : effective,
      support,
      facts,
      kindBlockers,
      now,
      ...(options.purpose ? { purpose: options.purpose } : {}),
    });
  }

  async approve(
    connectionId: string,
    id: string,
    options: ActionApproveOptions,
    request: ActionRequest,
  ): Promise<ActionApproveResult> {
    const action = await this.read(connectionId, id);
    const result = action
      ? await this.approveRead(action, options, request)
      : { status: 'not_found' as const };
    this.record(request, {
      action: 'action.approve',
      statusCode: ACTION_HTTP_STATUS[result.status === 'approved' ? 'ok' : result.status],
      connectionId: action?.connectionId ?? this.seedOf(connectionId),
      targetType: 'action',
      targetId: id,
      details: action ? { kind: action.kind, title: action.title } : {},
    });
    return result;
  }

  private async approveRead(
    action: Action,
    options: ActionApproveOptions,
    request: ActionRequest,
  ): Promise<ActionApproveResult> {
    if (action.state !== 'proposed') return { status: 'not_proposed', state: action.state };
    const handler = this.handlers.get(action.kind);
    if (!handler) return { status: 'not_proposed', state: action.state };
    if (
      !this.supportReader.signIn() &&
      (!handler.anonymousApprove || !this.supportReader.anonymousApproveAllowed())
    ) {
      return {
        status: 'blocked',
        blockedBy: 'no_sign_in',
        blockers: [
          {
            kind: 'unsupported',
            detail:
              'This kind needs a signed-in admin to approve it; this install runs without sign-in.',
          },
        ],
      };
    }
    if (action.expiresAt <= Date.now()) {
      await this.storage.transitionAction(action.id, ['proposed'], {
        state: 'expired',
        message: 'Nobody decided in time.',
      });
      return { status: 'stale', message: 'Nobody decided in time.' };
    }
    // A revert undoes a change that already ran, so lowering the kind's mode must not block it.
    const refused = handler.approvalBlockers?.(action, options) ?? [];
    if (refused.length > 0) {
      return { status: 'blocked', blockedBy: refused[0].kind, blockers: refused };
    }
    const gate = await this.gateFor(action, handler, { ignoreMode: action.revertOf !== null });
    const gateDecisions = [...action.gateDecisions, gate];
    if (!gate.allowed) {
      const stale = gate.blockers.find((blocker) => blocker.kind === 'stale');
      if (stale) {
        await this.storage.transitionAction(action.id, ['proposed'], {
          state: 'expired',
          gateDecisions,
          message: stale.detail,
        });
        return { status: 'stale', message: stale.detail };
      }
      await this.storage.transitionAction(action.id, ['proposed'], {
        state: 'proposed',
        gateDecisions,
      });
      return { status: 'blocked', blockedBy: gate.blockers[0].kind, blockers: gate.blockers };
    }
    const now = Date.now();
    const approved = await this.storage.transitionAction(action.id, ['proposed'], {
      state: 'approved',
      approvedBy: approverOf(request.actor),
      approvedAt: now,
      gateDecisions,
      startedBy: 'approval',
      payload: handler.withApproval ? handler.withApproval(action, options) : action.payload,
    });
    if (!approved) {
      const current = await this.storage.getAction(action.id);
      return { status: 'not_proposed', state: current?.state ?? action.state };
    }
    return { status: 'approved', action: approved };
  }

  async revertEnded(revert: Action): Promise<void> {
    if (revert.revertOf === null) return;
    if (revert.state !== 'succeeded') return;
    const originalId = revert.revertOf;
    const revertId = revert.id;
    const original = await this.storage.getAction(originalId);
    if (!original || original.revertedBy !== null) return;
    await this.storage.transitionAction(originalId, [original.state], {
      state: original.state,
      revertedBy: revertId,
    });
  }

  async reject(
    connectionId: string,
    id: string,
    reason: string | undefined,
    request: ActionRequest,
    options: { ignore?: boolean } = {},
  ): Promise<ActionRejectResult> {
    const action = await this.read(connectionId, id);
    const ignoreKey = action && options.ignore ? this.ignoreKeyOf(action) : null;
    let result: ActionRejectResult;
    let ignored: ActionIgnore | null = null;
    if (!action) {
      result = { status: 'not_found' };
    } else if (options.ignore && ignoreKey === null) {
      result = { status: 'not_ignorable', message: 'This kind of action cannot be switched off.' };
    } else {
      const trimmed = reason?.trim().slice(0, REJECTED_REASON_MAX) || null;
      // The ignore is stored before the reject, so a failed write leaves the action open to
      // try again. Only the request that stored it takes it back, and only when the action is
      // still open or went ahead anyway.
      const ignore = ignoreKey !== null ? this.ignoreOf(action, ignoreKey, request) : null;
      const inserted = ignore !== null && (await this.storage.addActionIgnore(ignore));
      const takeBack = async () => {
        if (inserted && ignore !== null) {
          await this.storage.removeActionIgnore(ignore.connectionId, ignore.kind, ignore.key);
        }
      };
      let rejected: Action | null;
      try {
        // Rejecting an approved action cancels it before the runner starts it.
        rejected =
          (await this.storage.transitionAction(id, ['proposed'], {
            state: 'rejected',
            rejectedReason: trimmed,
            message: ignore !== null ? ACTION_IGNORED_MESSAGE : 'Rejected.',
          })) ??
          (await this.storage.transitionAction(id, ['approved'], {
            state: 'rejected',
            rejectedReason: trimmed,
            message: ignore !== null ? ACTION_IGNORED_MESSAGE : 'Cancelled before it ran.',
          }));
      } catch (err) {
        await takeBack();
        throw err;
      }
      if (rejected) {
        result = { status: 'rejected', action: rejected };
        if (inserted) ignored = ignore;
      } else {
        const current = await this.storage.getAction(id);
        if (
          ignore !== null &&
          current &&
          (current.state === 'expired' || current.state === 'rejected')
        ) {
          // It closed meanwhile, for instance expired because of this ignore. What was asked
          // for holds: it is not proposed again, so the ignore stays and the answer says so.
          result = { status: 'rejected', action: current };
          if (inserted) ignored = ignore;
        } else {
          await takeBack();
          result = { status: 'not_proposed', state: current?.state ?? action.state };
        }
      }
    }
    this.record(request, {
      action: 'action.reject',
      statusCode: ACTION_HTTP_STATUS[result.status === 'rejected' ? 'ok' : result.status],
      connectionId: action?.connectionId ?? this.seedOf(connectionId),
      targetType: 'action',
      targetId: id,
      details: action ? { kind: action.kind, title: action.title } : {},
    });
    if (action && ignored !== null) this.recordIgnore(request, action, ignored);
    return result;
  }

  private ignoreKeyOf(action: Action): string | null {
    return this.handlers.get(action.kind)?.ignoreKeyOf?.(action) ?? null;
  }

  private ignoreViewOf(ignore: ActionIgnore): ActionIgnoreView {
    const label = this.handlers.get(ignore.kind)?.ignoreLabelOf?.(ignore.key) ?? ignore.key;
    return { ...ignore, label };
  }

  private ignoreOf(action: Action, key: string, request: ActionRequest): ActionIgnore {
    return {
      connectionId: action.connectionId,
      kind: action.kind,
      key,
      createdAt: Date.now(),
      createdBy: request.actor.via === 'anonymous' ? null : request.actor.userId,
    };
  }

  private async addIgnore(
    action: Action,
    key: string,
    request: ActionRequest,
  ): Promise<ActionIgnoreView> {
    const ignore = this.ignoreOf(action, key, request);
    if (await this.storage.addActionIgnore(ignore)) {
      this.recordIgnore(request, action, ignore);
      return this.ignoreViewOf(ignore);
    }
    // Already switched off: answer with who did it and when, and record nothing new, not even
    // the route's own record.
    request.recorded?.();
    const stored = (await this.storage.listActionIgnores(ignore.connectionId, ignore.kind)).find(
      (each) => each.key === key,
    );
    return this.ignoreViewOf(stored ?? ignore);
  }

  private recordIgnore(request: ActionRequest, action: Action, ignore: ActionIgnore): void {
    const { key } = ignore;
    this.record(request, {
      action: 'action.ignore.add',
      statusCode: 200,
      connectionId: action.connectionId,
      targetType: 'action_ignore',
      targetId: `${action.kind}:${key}`,
      details: { kind: action.kind, key, action: action.id },
    });
  }

  // "Stop proposing this" on a change that already ran, such as one that was reverted.
  async ignore(
    connectionId: string,
    id: string,
    request: ActionRequest,
  ): Promise<ActionIgnoreResult> {
    const action = await this.read(connectionId, id);
    const key = action ? this.ignoreKeyOf(action) : null;
    if (!action || key === null) {
      const result: ActionRefusal = action
        ? { status: 'not_ignorable', message: 'This kind of action cannot be switched off.' }
        : { status: 'not_found' };
      this.record(request, {
        action: 'action.ignore.add',
        statusCode: ACTION_HTTP_STATUS[result.status],
        connectionId: action?.connectionId ?? this.seedOf(connectionId),
        targetType: 'action',
        targetId: id,
        details: {},
      });
      return result;
    }
    return { status: 'ignored', ignore: await this.addIgnore(action, key, request) };
  }

  async ignores(connectionId: string): Promise<ActionIgnoreView[]> {
    const ignores = await this.storage.listActionIgnores(this.seedOf(connectionId));
    return ignores.map((ignore) => this.ignoreViewOf(ignore));
  }

  async removeIgnore(
    connectionId: string,
    kind: string,
    key: string,
    request: ActionRequest,
  ): Promise<boolean> {
    const seedId = this.seedOf(connectionId);
    const removed = await this.storage.removeActionIgnore(seedId, kind, key);
    this.record(request, {
      action: 'action.ignore.remove',
      statusCode: removed ? 200 : 404,
      connectionId: seedId,
      targetType: 'action_ignore',
      targetId: `${kind}:${key}`,
      details: { kind, key },
    });
    return removed;
  }

  revertBlocker(action: Action, now: number): string | null {
    if (action.state !== 'succeeded' && action.state !== 'failed') {
      return 'Only a finished action can be reverted.';
    }
    if (action.revertOf !== null) return 'A revert cannot itself be reverted.';
    if (action.revertedBy !== null) return 'This action was already reverted.';
    const handler = this.handlers.get(action.kind);
    const undoable = handler !== undefined && handler.revert(action) !== null;
    if (!undoable && !action.result?.nodes.some((node) => node.status === 'done')) {
      return 'No node was changed, so there is nothing to revert.';
    }
    if (action.endedAt === null || now - action.endedAt > ACTION_REVERT_WINDOW_MS) {
      return 'The revert window of 24 hours has passed.';
    }
    if (!undoable) return 'This kind of action cannot be undone.';
    return null;
  }

  async revert(
    connectionId: string,
    id: string,
    request: ActionRequest,
  ): Promise<ActionRevertResult> {
    const action = await this.read(connectionId, id);
    const result = action
      ? await this.revertRead(action, request)
      : { status: 'not_found' as const };
    this.record(request, {
      action: 'action.revert',
      statusCode: ACTION_HTTP_STATUS[result.status === 'reverting' ? 'ok' : result.status],
      connectionId: action?.connectionId ?? this.seedOf(connectionId),
      targetType: 'action',
      targetId: id,
      details: 'revert' in result && result.revert ? { revert: result.revert.id } : {},
    });
    return result;
  }

  // A revert that succeeded but whose link to the original was never written: the original
  // still looks revertible. Link it now instead of sending the commands a second time.
  private async linkFinishedRevert(action: Action): Promise<boolean> {
    if (action.revertedBy !== null) return false;
    const { items } = await this.storage.listActions(action.connectionId, {
      states: ['succeeded'],
      kinds: [action.kind],
      findingKey: `revert:${action.id}`,
      limit: 1,
    });
    const revert = items.find((each) => each.revertOf === action.id);
    if (!revert) return false;
    await this.revertEnded(revert);
    return true;
  }

  private async revertRead(action: Action, request: ActionRequest): Promise<ActionRevertResult> {
    const now = Date.now();
    const why = this.revertBlocker(action, now);
    if (why) return { status: 'cannot_revert', why };
    if (await this.linkFinishedRevert(action)) {
      return { status: 'cannot_revert', why: 'This action was already reverted.' };
    }
    const handler = this.handlers.get(action.kind) as ActionKindHandler;
    const draft = handler.revert(action) as ActionDraft;
    const created = await this.storage.createActionIfNoneOpen(revertActionOf(action, draft, now));
    if (!created)
      return { status: 'cannot_revert', why: 'A revert of this action is already open.' };
    const approval = await this.approveRead(created, {}, request);
    if (approval.status === 'approved') {
      const original = (await this.storage.getAction(action.id)) ?? action;
      return { status: 'reverting', original, revert: approval.action };
    }
    if (approval.status === 'blocked') {
      const current = (await this.storage.getAction(created.id)) ?? created;
      return { ...approval, revert: current };
    }
    return approval;
  }

  async inbox(connectionId: string, query: InboxQuery): Promise<InboxPage> {
    const seedId = this.seedOf(connectionId);
    const now = Date.now();
    const closed = !query.open;
    const [actions, placements, cacheProposals, scaling] = await Promise.all([
      this.actionItems(seedId, now, closed),
      this.hasFeature(Feature.ANOMALY_DETECTION) ? this.placementItems(seedId, closed) : [],
      this.hasFeature(Feature.CACHE_INTELLIGENCE) ? this.cacheItems(connectionId, closed) : [],
      this.hasFeature(Feature.SCALING_RECOMMENDATION) ? this.scaleItems(seedId, now, closed) : [],
    ]);
    const all = [...actions, ...placements, ...cacheProposals, ...scaling];
    const wanted = all.filter(
      (item) => !query.kinds || query.kinds.length === 0 || query.kinds.includes(item.kind),
    );
    const page = pageInbox(wanted, query);
    return { ...page, openCount: all.filter((item) => item.open).length };
  }

  private async actionItems(seedId: string, now: number, closed: boolean): Promise<InboxItem[]> {
    const read = (states: readonly ActionState[]) =>
      this.listUpTo((cursor) =>
        this.storage.listActions(seedId, { states: [...states], cursor, limit: 200 }),
      );
    const actions = [
      ...(await read(ACTION_OPEN_STATES)),
      ...(closed ? await read(ACTION_TERMINAL_STATES) : []),
    ];
    return actions.map((action) => ({
      id: `action:${action.id}`,
      source: 'action' as const,
      sourceId: action.id,
      connectionId: action.connectionId,
      kind: action.kind,
      kindLabel: this.handlers.get(action.kind)?.label ?? action.kind,
      title: action.title,
      reason: action.reason,
      state: action.state,
      open:
        action.state === 'proposed' || action.state === 'approved' || action.state === 'running',
      createdAt: action.createdAt,
      expiresAt: action.expiresAt,
      decidable: action.state === 'proposed',
      link: `/actions?id=${encodeURIComponent(action.id)}`,
      action: this.viewOf(action, null, now),
    }));
  }

  private async placementItems(seedId: string, closed: boolean): Promise<InboxItem[]> {
    const read = async (states: readonly PlacementActionState[]) =>
      this.listUpTo((cursor) =>
        this.storage.listPlacementActions(seedId, { states: [...states], cursor, limit: 200 }),
      );
    const [open, ended] = await Promise.all([
      read(PLACEMENT_OPEN_STATES),
      closed ? read(PLACEMENT_TERMINAL_STATES) : Promise.resolve([]),
    ]);
    return [...open, ...ended].flatMap((action) => {
      const item = placementInboxItem(action);
      return item ? [item] : [];
    });
  }

  private async cacheItems(connectionId: string, closed: boolean): Promise<InboxItem[]> {
    const read = (status: StoredCacheProposal['status'][]) =>
      this.storage.listCacheProposals({
        connection_id: connectionId,
        status,
        limit: INBOX_SOURCE_LIMIT,
      });
    const [open, ended] = await Promise.all([
      read(['pending']),
      closed ? read(['approved', 'rejected', 'applied', 'failed', 'expired']) : Promise.resolve([]),
    ]);
    return [...open, ...ended].map((proposal) => cacheProposalInboxItem(proposal));
  }

  private async scaleItems(seedId: string, now: number, closed: boolean): Promise<InboxItem[]> {
    const records = await this.storage.listScaleRecommendations({
      clusterId: seedId,
      statuses: closed ? ['open', 'cleared', 'acted_on'] : ['open'],
      limit: INBOX_SOURCE_LIMIT,
    });
    return records.flatMap((record) => {
      const item = scaleRecommendationInboxItem(record, now);
      return item ? [item] : [];
    });
  }

  private async listUpTo<T>(
    read: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  ): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor);
      items.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && items.length < INBOX_SOURCE_LIMIT);
    return items.slice(0, INBOX_SOURCE_LIMIT);
  }

  hasFeature(feature: Feature): boolean {
    return this.license ? this.license.hasFeature(feature) : true;
  }

  record(request: ActionRequest, input: Omit<ActivityInput, 'actor' | 'ip'>): void {
    if (!this.activity) return;
    request.recorded?.();
    this.activity
      .record({ ...input, actor: request.actor, ip: request.ip })
      .catch((err: unknown) => {
        this.logger.warn(
          `Could not record ${input.action}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }
}
