import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionNodeStatus,
  ActionResult,
  SlotStateResetPayload,
} from '@betterdb/shared';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import type { ClusterNode } from '@app/common/types/metrics.types';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import { canonicalEndpoint } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { ActionSupportSource } from './migration-cancel.kind';
import { idsKey, RefusedCommands, SupportCache } from './kind-support';
import { judgeTopologySupport } from './topology-support';

export const SLOT_STATE_RESET_COMMAND = 'CLUSTER SETSLOT';

export interface SlotStateResetClusterPort {
  replicaSlotFlags(
    connectionId: string,
  ): { replicaId: string; replicaAddress: string; slots: number[]; since: number }[];
  isRaftCluster(connectionId: string): boolean | null;
  readClusterMembers(connectionId: string): Promise<SlotMoveNode[]>;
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

const owns = (line: ClusterNode, slot: number) =>
  line.slots.some(([start, end]) => slot >= start && slot <= (end ?? start));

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
    'Sends CLUSTER SETSLOT <slot> STABLE to a replica that still reports slots as migrating or importing after the move ended.';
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
      return judgeTopologySupport(support, connectionId, {
        raft: cluster.isRaftCluster(connectionId),
        refused: this.refused.issueOf(connectionId),
        servers: servers ? servers.map((each) => each.serverInfo) : servers,
      });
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

  // Whether the replica's flags are stale and safe to clear, on fresh reads. `report` is the
  // slot migrations of the cluster, read once per check.
  private async judge(
    connectionId: string,
    replicaId: string,
    members: readonly SlotMoveNode[],
    report: SlotMoveRead['report'],
  ): Promise<ResetJudgement> {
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
    const unowned = flagged.filter((slot) => !owns(primaryView.self, slot));
    if (unowned.length > 0) {
      return blocked(
        'stale',
        `${shown(primary.address)} does not own slots ${slotRangesText(unowned)}, so clearing them on its replica is not safe.`,
      );
    }
    return { ok: true, replica, primary, members: [...members], flagged };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const findings = this.deps.cluster.replicaSlotFlags(connectionId);
    if (findings.length === 0) return [];
    // One read of the cluster for every finding; a failed one reaches the proposer, which
    // logs it and leaves open proposals alone.
    const members = await this.deps.cluster.readClusterMembers(connectionId);
    const { report } = await this.deps.cluster.readSlotMoves(connectionId);
    const drafts: ActionDraft[] = [];
    for (const replicaId of [...new Set(findings.map((each) => each.replicaId))]) {
      const judged = await this.judge(connectionId, replicaId, members, report);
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
      slots: flagged,
    };
    const count = flagged.length;
    return {
      // The slots and the members are part of the key, so a newer picture replaces the open
      // proposal.
      findingKey: `slotreset:${replica.id}:${idsKey(flagged.map(String))}:${idsKey(members.map((each) => each.id))}`,
      title: `Clear stale slot flags on ${shown(replica.address)}`,
      reason:
        `${shown(replica.address)} still reports slot${count === 1 ? '' : 's'} ${slotRangesText(flagged)} as migrating or importing on its own line, ` +
        `but its primary ${shown(primary.address)} owns ${count === 1 ? 'it' : 'them'} and runs no migration. ` +
        'CLUSTER SETSLOT <slot> STABLE clears the flag on the replica only.',
      nodeIds: [replica.id, primary.id],
      commands: flagged.map((slot) => ({
        nodeId: replica.id,
        address: replica.address,
        command: `${SLOT_STATE_RESET_COMMAND} ${slot} STABLE`,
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
    const members = await this.deps.cluster.readClusterMembers(connectionId);
    const { report } = await this.deps.cluster.readSlotMoves(connectionId);
    return this.judge(connectionId, payload.replicaId, members, report);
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
      const members = await this.deps.cluster.readClusterMembers(action.connectionId);
      const replica = members.find((each) => each.id === payload.replicaId);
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
    const entry = { nodeId: payload.replicaId, address: payload.replicaAddress };
    const results: ActionNodeResult[] = [];
    const record = async (status: ActionNodeStatus, message: string | null) => {
      const result: ActionNodeResult = {
        ...entry,
        status,
        message,
        before: slotRangesText(payload.slots),
        after: null,
        at: context.now(),
      };
      results.splice(0, results.length, result);
      await context.note(result);
    };
    const nothingSent = async (message: string): Promise<ActionResult> => {
      await record('not_sent', message);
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
    const slots = judged.flagged;
    await record('maybe_sent', ACTION_SENDING_NOTE);
    const cleared: number[] = [];
    for (const slot of slots) {
      const call = await this.deps.cluster.callNode(action.connectionId, judged.replica, [
        'CLUSTER',
        'SETSLOT',
        String(slot),
        'STABLE',
      ]);
      if (call.status === 'replied') {
        cleared.push(slot);
        continue;
      }
      if (call.status === 'reply_error') {
        this.refused.note(action.connectionId, SLOT_STATE_RESET_COMMAND, call.message);
        this.supportCache.clear(action.connectionId);
      }
      const done =
        cleared.length > 0 ? ` Slots ${slotRangesText(cleared)} were cleared before it.` : '';
      await record(
        call.status === 'reply_error' ? 'failed' : call.status,
        `Slot ${slot}: ${call.message}.${done}`,
      );
      return { nodes: results, verified: false, warnings: [] };
    }

    let still: number[] | null = null;
    try {
      const view = await this.ownView(action.connectionId, judged.replica);
      if (!('problem' in view))
        still = flaggedSlotsOf(view.self).filter((slot) => slots.includes(slot));
    } catch {
      still = null;
    }
    const message = `Cleared slots ${slotRangesText(cleared)}.`;
    await record('done', message);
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
