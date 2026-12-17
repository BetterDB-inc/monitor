import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionSupportIssue,
  ActionNodeStatus,
  ActionResult,
  SlotStateResetPayload,
} from '@betterdb/shared';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import type { ClusterNode } from '@app/common/types/metrics.types';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import { canonicalEndpoint } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
import { maxModeOf } from '../action-support';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { ActionSupportSource } from './migration-cancel.kind';
import { idsKey, RefusedCommands, SupportCache } from './kind-support';
import { judgeTopologySupport } from './topology-support';

export const SLOT_STATE_RESET_COMMAND = 'CLUSTER SETSLOT';
// How long the primary waits for its replicas to take each SETSLOT, under the 2 s a command to
// a node is given, so a slow replica answers NOREPLICAS rather than leaving the reply unknown.
export const SLOT_STATE_RESET_TIMEOUT_MS = 1_000;

const setSlotArgs = (slot: number) => [
  'CLUSTER',
  'SETSLOT',
  String(slot),
  'STABLE',
  'TIMEOUT',
  String(SLOT_STATE_RESET_TIMEOUT_MS),
];

// A field of an INFO section reply, or null.
const infoField = (reply: unknown, field: string): string | null => {
  if (typeof reply !== 'string') return null;
  const line = reply.split(/\r?\n/).find((each) => each.startsWith(`${field}:`));
  return line ? line.slice(field.length + 1).trim() : null;
};

export interface SlotStateResetClusterPort {
  replicaSlotFlags(
    connectionId: string,
  ): { replicaId: string; replicaAddress: string; slots: number[]; since: number }[];
  isRaftCluster(connectionId: string): boolean | null;
  readSlotMoves(connectionId: string): Promise<SlotMoveRead>;
  readPlacementPrimaries(connectionId: string): Promise<PlacementPrimaryRead[] | null>;
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall>;
}

export interface SlotStateResetDeps {
  cluster: SlotStateResetClusterPort;
  support: ActionSupportSource;
  now?: () => number;
}

// `ip:port`, without the cluster bus port.
const shown = (address: string) => canonicalEndpoint(address) || address;

const shortId = (id: string) => id.slice(0, 8);

// `1, 2, 5-7`: slot numbers as ranges, for messages.
export function slotRangesText(slots: readonly number[]): string {
  const sorted = [...new Set(slots)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index];
    while (index + 1 < sorted.length && sorted[index + 1] === sorted[index] + 1) index += 1;
    parts.push(start === sorted[index] ? `${start}` : `${start}-${sorted[index]}`);
  }
  return parts.join(', ');
}

const flaggedSlotsOf = (line: ClusterNode): number[] =>
  [...(line.migratingSlots ?? []), ...(line.importingSlots ?? [])]
    .map((each) => each.slot)
    .sort((a, b) => a - b);

// A replica refuses CLUSTER SETSLOT from a client. A primary of Valkey 8.0 or later passes
// every SETSLOT on to its replicas before it runs it, so STABLE sent to the primary clears the
// replica's flag, and changes nothing on a primary that has no flag for that slot.
const SETSLOT_REPLICATED_SINCE: readonly [number, number] = [8, 0];

export function setSlotReachesReplicas(server: Record<string, string | undefined>): boolean {
  const [major, minor] = (server.valkey_version ?? '').split('.').map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return false;
  const [sinceMajor, sinceMinor] = SETSLOT_REPLICATED_SINCE;
  return major > sinceMajor || (major === sinceMajor && minor >= sinceMinor);
}

// One check of a replica and its primary, from fresh reads.
type ResetJudgement =
  | {
      ok: true;
      replica: SlotMoveNode;
      primary: SlotMoveNode;
      members: SlotMoveNode[];
      flagged: number[];
    }
  | { ok: false; blocker: ActionBlocker };

const blocked = (kind: ActionBlocker['kind'], detail: string, nodeId?: string): ResetJudgement => ({
  ok: false,
  blocker: { kind, detail, ...(nodeId ? { nodeId } : {}) },
});

export class SlotStateResetKind implements ActionKindHandler {
  readonly kind = 'slot_state_reset' as const;
  readonly label = 'Clear stale slot flags on a replica';
  readonly description =
    'Sends CLUSTER SETSLOT <slot> STABLE to the primary of a replica that still reports slots as migrating or importing after the move ended; the primary passes it on to its replicas.';
  readonly anonymousApprove = false;
  // A replica's local flags do not fail the cluster, and a cluster failing for another reason
  // should not keep this from running. The replica and its primary must answer, which the
  // checks below require.
  readonly gateChecks = { clusterState: false, allNodesReachable: false };

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;

  constructor(private readonly deps: SlotStateResetDeps) {
    this.now = deps.now ?? Date.now;
    this.refused = new RefusedCommands(this.now);
  }

  support(connectionId: string): Promise<ActionKindSupport> {
    return this.supportCache.read(connectionId, this.now(), async () => {
      const { support, cluster } = this.deps;
      // A managed service on a private address is known only from INFO server. Undefined when
      // not asked for (nothing to dial), null when it could not be read.
      const shared = support.shared(connectionId);
      const servers =
        shared.connected && !shared.agent && support.clusterEnabled(connectionId) === true
          ? await cluster.readPlacementPrimaries(connectionId).catch(() => null)
          : undefined;
      const infos = servers ? servers.map((each) => each.serverInfo) : servers;
      const judged = judgeTopologySupport(support, connectionId, {
        raft: cluster.isRaftCluster(connectionId),
        refused: this.refused.issueOf(connectionId),
        servers: infos,
      });
      // A primary with no slots is read without INFO; the primary of the replica is checked
      // again before anything is proposed or sent.
      const read = (infos ?? []).filter(
        (info): info is Record<string, string | undefined> => !!info,
      );
      if (read.every((info) => setSlotReachesReplicas(info))) return judged;
      const issues: ActionSupportIssue[] = [
        ...judged.issues,
        {
          reason: 'server_version',
          detail:
            "Clearing a replica's slot flags needs Valkey 8.0 or later on every primary: only those pass CLUSTER SETSLOT on to their replicas, and a replica refuses it from a client.",
        },
      ];
      return { issues, maxMode: maxModeOf(issues) };
    });
  }

  // A node's own CLUSTER NODES, or why it does not count: no answer, or an answer from
  // another node at that address.
  private async ownView(
    connectionId: string,
    node: SlotMoveNode,
  ): Promise<{ lines: ClusterNode[]; self: ClusterNode } | { problem: string }> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['CLUSTER', 'NODES']);
    if (call.status !== 'replied' || typeof call.reply !== 'string') {
      if (call.status === 'reply_error') {
        this.refused.note(connectionId, 'CLUSTER NODES', call.message);
        this.supportCache.clear(connectionId);
      }
      return {
        problem: `Could not read CLUSTER NODES on ${shown(node.address)}${'message' in call ? ` (${call.message})` : ''}.`,
      };
    }
    const lines = MetricsParser.parseClusterNodes(call.reply);
    const self = lines.find((line) => line.flags.includes('myself'));
    if (self?.id !== node.id) {
      return {
        problem: `${shown(node.address)} answered as node ${self ? shortId(self.id) : 'unknown'}, not ${shortId(node.id)}.`,
      };
    }
    return { lines, self };
  }

  // One INFO section of a node; a refusal is kept as an ACL issue.
  private async infoOf(
    connectionId: string,
    node: SlotMoveNode,
    section: string,
  ): Promise<NodeCommandCall> {
    const call = await this.deps.cluster.callNode(connectionId, node, ['INFO', section]);
    if (call.status === 'reply_error') {
      this.refused.note(connectionId, 'INFO', call.message);
      this.supportCache.clear(connectionId);
    }
    return call;
  }

  // Whether the replica's flags are stale and safe to clear, on fresh reads. `report` is the
  // slot migrations of the cluster, read once per check.
  private async judge(
    connectionId: string,
    replicaId: string,
    read: SlotMoveRead,
  ): Promise<ResetJudgement> {
    const { nodes: members, report } = read;
    const replica = members.find((each) => each.id === replicaId);
    if (!replica) return blocked('stale', `${shortId(replicaId)} is no longer in the cluster.`);
    if (replica.state === 'failed') {
      return blocked('unknown', `${shown(replica.address)} is marked failed.`, replica.id);
    }
    const replicaView = await this.ownView(connectionId, replica);
    if ('problem' in replicaView) return blocked('unknown', replicaView.problem, replica.id);
    const self = replicaView.self;
    if (!self.flags.includes('slave') && !self.flags.includes('replica')) {
      return blocked('stale', `${shown(replica.address)} is a primary now.`);
    }
    const primary = members.find((each) => each.id === self.master);
    if (!primary) {
      return blocked(
        'unknown',
        `The primary of ${shown(replica.address)} is not in the cluster's node list.`,
      );
    }
    if (primary.state === 'failed') {
      return blocked('unknown', `${shown(primary.address)} is marked failed.`, primary.id);
    }
    const primaryView = await this.ownView(connectionId, primary);
    if ('problem' in primaryView) return blocked('unknown', primaryView.problem, primary.id);
    for (const lines of [replicaView.lines, primaryView.lines]) {
      const failed = lines.find(
        (line) => (line.id === replica.id || line.id === primary.id) && line.flags.includes('fail'),
      );
      if (failed) {
        return blocked('unknown', `${shown(failed.address)} is marked failed.`, failed.id);
      }
    }
    const flagged = flaggedSlotsOf(self);
    // A migration of the shard may still be running: its flags on the replica may be live.
    const moving = flaggedSlotsOf(primaryView.self);
    if (moving.length > 0) {
      return blocked(
        'unknown',
        `${shown(primary.address)} is still migrating or importing slots ${slotRangesText(moving)}.`,
        primary.id,
      );
    }
    // A primary whose slot migrations could not be read may be running one.
    if (report.complete === false && !(report.jobsReadNodeIds ?? []).includes(primary.id)) {
      return blocked(
        'unknown',
        `Could not read the slot migrations of ${shown(primary.address)}.`,
        primary.id,
      );
    }
    if (
      report.jobViews.some(
        (job) => job.sourceNodeId === primary.id || job.targetNodeId === primary.id,
      )
    ) {
      return blocked(
        'unknown',
        `A slot migration of ${shown(primary.address)} is running.`,
        primary.id,
      );
    }
    // Read last, after the cheap checks. The primary passes SETSLOT on only from Valkey 8.0, and only to a replica that is in sync
    // with it; otherwise the command would do nothing for this replica.
    const version = await this.infoOf(connectionId, primary, 'server');
    const valkey = version.status === 'replied' ? infoField(version.reply, 'valkey_version') : null;
    if (version.status !== 'replied') {
      return blocked(
        'unknown',
        `Could not read the server version of ${shown(primary.address)}.`,
        primary.id,
      );
    }
    if (valkey === null || !setSlotReachesReplicas({ valkey_version: valkey })) {
      return blocked(
        'unknown',
        `${shown(primary.address)} runs ${valkey ? `Valkey ${valkey}` : 'a server other than Valkey'}, which does not pass CLUSTER SETSLOT on to its replicas; that needs Valkey 8.0 or later.`,
        primary.id,
      );
    }
    // The primary passes it on only to a replica of Valkey 8.0 or later as well.
    const replicaServer = await this.deps.cluster.callNode(connectionId, replica, [
      'INFO',
      'server',
    ]);
    const replicaValkey =
      replicaServer.status === 'replied' ? infoField(replicaServer.reply, 'valkey_version') : null;
    if (replicaValkey === null || !setSlotReachesReplicas({ valkey_version: replicaValkey })) {
      return blocked(
        'unknown',
        replicaServer.status === 'replied'
          ? `${shown(replica.address)} runs ${replicaValkey ? `Valkey ${replicaValkey}` : 'a server other than Valkey'}; a primary passes CLUSTER SETSLOT only to replicas of Valkey 8.0 or later.`
          : `Could not read the server version of ${shown(replica.address)}.`,
        replica.id,
      );
    }
    const link = await this.infoOf(connectionId, replica, 'replication');
    const linkStatus =
      link.status === 'replied' ? infoField(link.reply, 'master_link_status') : null;
    if (linkStatus !== 'up') {
      return blocked(
        'unknown',
        link.status === 'replied'
          ? `${shown(replica.address)} is not in sync with its primary (master_link_status ${linkStatus ?? 'unknown'}), so the primary would not pass the command on to it.`
          : `Could not read the replication state of ${shown(replica.address)}.`,
        replica.id,
      );
    }
    // Whether the primary still owns a flagged slot does not matter: after a move the old
    // owner's replica keeps the migrating flag of a slot its primary gave away.
    return { ok: true, replica, primary, members: [...members], flagged };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const findings = this.deps.cluster.replicaSlotFlags(connectionId);
    if (findings.length === 0) return [];
    // One read of the cluster, members and migrations together, for every finding; a failed
    // one reaches the proposer, which logs it and leaves open proposals alone.
    const read = await this.deps.cluster.readSlotMoves(connectionId);
    const drafts: ActionDraft[] = [];
    for (const replicaId of [...new Set(findings.map((each) => each.replicaId))]) {
      const judged = await this.judge(connectionId, replicaId, read);
      if (!judged.ok || judged.flagged.length === 0) continue;
      drafts.push(this.draftOf(judged));
    }
    return drafts;
  }

  private draftOf(judged: Extract<ResetJudgement, { ok: true }>): ActionDraft {
    const { replica, primary, flagged, members } = judged;
    const payload: SlotStateResetPayload = {
      replicaId: replica.id,
      replicaAddress: shown(replica.address),
      primaryId: primary.id,
      primaryAddress: shown(primary.address),
      slots: flagged,
    };
    const count = flagged.length;
    return {
      // The primary, the slots and the members are part of the key, so a newer picture
      // replaces the open proposal.
      findingKey: `slotreset:${replica.id}:${primary.id}:${idsKey(flagged.map(String))}:${idsKey(members.map((each) => each.id))}`,
      title: `Clear stale slot flags on ${shown(replica.address)}`,
      reason:
        `${shown(replica.address)} still reports slot${count === 1 ? '' : 's'} ${slotRangesText(flagged)} as migrating or importing on its own line, ` +
        `but its primary ${shown(primary.address)} flags no slot and runs no migration. ` +
        'A replica refuses CLUSTER SETSLOT, so it is sent to the primary, which passes it on to its replicas; on the primary it changes nothing.',
      nodeIds: [primary.id, replica.id],
      commands: flagged.map((slot) => ({
        nodeId: primary.id,
        address: primary.address,
        command: setSlotArgs(slot).join(' '),
      })),
      payload,
    };
  }

  // The detector still reports the replica's flags. It holds rather than expires: right after
  // a restart the detector has not read the cluster yet.
  private stillFlagged(connectionId: string, replicaId: string): ActionBlocker[] {
    return this.deps.cluster
      .replicaSlotFlags(connectionId)
      .some((each) => each.replicaId === replicaId)
      ? []
      : [
          {
            kind: 'unknown',
            detail: `The replica slot state check does not report ${shortId(replicaId)} right now.`,
          },
        ];
  }

  // Blockers for running this action on a fresh judgement: what it would send must be what
  // was proposed.
  private outsideProposal(payload: SlotStateResetPayload, judged: ResetJudgement): ActionBlocker[] {
    if (!judged.ok) return [judged.blocker];
    if (judged.primary.id !== payload.primaryId) {
      return [
        { kind: 'stale', detail: `${shown(payload.replicaAddress)} follows another primary now.` },
      ];
    }
    if (!judged.flagged.some((slot) => payload.slots.includes(slot))) {
      return [
        { kind: 'stale', detail: `${shown(payload.replicaAddress)} no longer flags these slots.` },
      ];
    }
    const added = judged.flagged.filter((slot) => !payload.slots.includes(slot));
    if (added.length > 0) {
      return [
        {
          kind: 'stale',
          detail: `${shown(payload.replicaAddress)} also flags slots ${slotRangesText(added)}, which this does not cover.`,
        },
      ];
    }
    return [];
  }

  private async judgeNow(
    connectionId: string,
    payload: SlotStateResetPayload,
  ): Promise<ResetJudgement> {
    return this.judge(
      connectionId,
      payload.replicaId,
      await this.deps.cluster.readSlotMoves(connectionId),
    );
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    const payload = action.payload as SlotStateResetPayload;
    let judged: ResetJudgement;
    try {
      judged = await this.judgeNow(action.connectionId, payload);
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the cluster nodes.' }];
    }
    const outside = this.outsideProposal(payload, judged);
    if (outside.length > 0) return outside;
    return this.stillFlagged(action.connectionId, payload.replicaId);
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as SlotStateResetPayload;
    try {
      const { nodes } = await this.deps.cluster.readSlotMoves(action.connectionId);
      const replica = nodes.find((each) => each.id === payload.replicaId);
      if (!replica) return null;
      const view = await this.ownView(action.connectionId, replica);
      if ('problem' in view) return null;
      return !flaggedSlotsOf(view.self).some((slot) => payload.slots.includes(slot));
    } catch {
      return null;
    }
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as SlotStateResetPayload;
    const results: ActionNodeResult[] = [];
    const all = slotRangesText(payload.slots);
    // One result, for the primary the commands go to. `after` holds the slots still to clear,
    // so a run that cleared some before it stopped shows as a change.
    const record = async (
      primary: { id: string; address: string },
      status: ActionNodeStatus,
      message: string | null,
      after: string | null,
    ) => {
      const result: ActionNodeResult = {
        nodeId: primary.id,
        address: shown(primary.address),
        status,
        message,
        before: all,
        after,
        at: context.now(),
      };
      results.splice(0, results.length, result);
      await context.note(result);
    };
    const proposedPrimary = { id: payload.primaryId, address: payload.primaryAddress };
    const nothingSent = async (message: string): Promise<ActionResult> => {
      await record(proposedPrimary, 'not_sent', message, all);
      return { nodes: results, verified: false, warnings: [] };
    };

    let judged: ResetJudgement;
    try {
      judged = await this.judgeNow(action.connectionId, payload);
    } catch (err) {
      return nothingSent(
        `Could not read the cluster nodes (${err instanceof Error ? err.message : String(err)}); nothing was sent.`,
      );
    }
    const blockers = [
      ...this.outsideProposal(payload, judged),
      ...this.stillFlagged(action.connectionId, payload.replicaId),
    ];
    if (blockers.length > 0 || !judged.ok) {
      return nothingSent(`${blockers[0]?.detail ?? 'The check failed.'} Nothing was sent.`);
    }
    const { primary, replica } = judged;
    const slots = judged.flagged;
    await record(primary, 'maybe_sent', ACTION_SENDING_NOTE, null);
    const cleared: number[] = [];
    const left = () => slotRangesText(slots.filter((slot) => !cleared.includes(slot)));
    for (const slot of slots) {
      // A migration started on the primary since the check would be cancelled by STABLE: its
      // own line is read again before each slot.
      const now = await this.ownView(action.connectionId, primary);
      const moving = 'problem' in now ? null : flaggedSlotsOf(now.self);
      if (moving === null || moving.length > 0) {
        const why =
          moving === null
            ? (now as { problem: string }).problem
            : `${shown(primary.address)} started migrating or importing slots ${slotRangesText(moving)}.`;
        const done =
          cleared.length > 0 ? ` It was sent for slots ${slotRangesText(cleared)} before it.` : '';
        await record(
          primary,
          cleared.length > 0 ? 'failed' : 'not_sent',
          `${why} Stopped before slot ${slot}.${done}`,
          cleared.length > 0 ? left() : all,
        );
        return { nodes: results, verified: false, warnings: [] };
      }
      const call = await this.deps.cluster.callNode(
        action.connectionId,
        primary,
        setSlotArgs(slot),
      );
      if (call.status === 'replied') {
        cleared.push(slot);
        // Kept after each slot, so a run cut off by a restart shows what went out.
        await record(
          primary,
          'maybe_sent',
          `Sent for slots ${slotRangesText(cleared)}; the run had not finished.`,
          null,
        );
        continue;
      }
      // The primary sent it to its replicas before it waited for them: a replica that did not
      // answer in time takes it when it catches up, so it may have taken effect.
      const noReplicas = call.status === 'reply_error' && /^NOREPLICAS/i.test(call.message);
      if (noReplicas) {
        const done =
          cleared.length > 0 ? ` It was sent for slots ${slotRangesText(cleared)} before it.` : '';
        await record(
          primary,
          'maybe_sent',
          `Slot ${slot}: a replica did not confirm it in time (${call.message}); it may still take effect.${done}`,
          null,
        );
        return { nodes: results, verified: false, warnings: [] };
      }
      if (call.status === 'reply_error') {
        this.refused.note(action.connectionId, SLOT_STATE_RESET_COMMAND, call.message);
        this.supportCache.clear(action.connectionId);
      }
      const done =
        cleared.length > 0 ? ` It was sent for slots ${slotRangesText(cleared)} before it.` : '';
      await record(
        primary,
        call.status === 'maybe_sent' ? 'maybe_sent' : 'failed',
        `Slot ${slot}: ${call.message}.${done}`,
        call.status === 'maybe_sent' ? null : cleared.length > 0 ? left() : all,
      );
      return { nodes: results, verified: false, warnings: [] };
    }

    let still: number[] | null = null;
    try {
      const view = await this.ownView(action.connectionId, replica);
      if (!('problem' in view))
        still = flaggedSlotsOf(view.self).filter((slot) => slots.includes(slot));
    } catch {
      still = null;
    }
    await record(
      primary,
      'done',
      `Sent CLUSTER SETSLOT STABLE for slots ${slotRangesText(cleared)}, passed on to ${shown(replica.address)}.`,
      still === null ? null : slotRangesText(still),
    );
    if (still === null) {
      return {
        nodes: results,
        verified: false,
        warnings: [
          `Could not read ${shown(payload.replicaAddress)} again to confirm the flags are gone.`,
        ],
      };
    }
    if (still.length > 0) {
      return {
        nodes: results,
        verified: false,
        warnings: [
          `${shown(payload.replicaAddress)} still flags slots ${slotRangesText(still)} right after.`,
        ],
      };
    }
    return { nodes: results, verified: true, warnings: [] };
  }

  revert(): ActionDraft | null {
    return null;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    return (
      existing.findingKey !== draft.findingKey &&
      (existing.payload as SlotStateResetPayload).replicaId ===
        (draft.payload as SlotStateResetPayload).replicaId
    );
  }
}
