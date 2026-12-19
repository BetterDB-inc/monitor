import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionNodeStatus,
  ActionResult,
  PrimaryDemotePayload,
} from '@betterdb/shared';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import type { ClusterNode } from '@app/common/types/metrics.types';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { EmptyShardPrimary } from '../../anomaly-detection/empty-shard-primary-detector';
import { canonicalEndpoint } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { ActionSupportSource } from './migration-cancel.kind';
import { idsKey, RefusedCommands, SupportCache } from './kind-support';
import { judgeTopologySupport } from './topology-support';

export const PRIMARY_DEMOTE_COMMAND = 'CLUSTER REPLICATE';
// A pair (empty node, owner) is proposed only once the detector has seen it this long, so a
// node caught between two states during a failover is never proposed.
export const PRIMARY_DEMOTE_HOLD_MS = 30_000;
// After the command, how long the run reads the node for it to show as a replica of the owner,
// and how often.
export const PRIMARY_DEMOTE_VERIFY_MS = 60_000;
export const PRIMARY_DEMOTE_VERIFY_EVERY_MS = 1_000;

// A field of an INFO section reply, or null.
const infoField = (reply: unknown, field: string): string | null => {
  if (typeof reply !== 'string') return null;
  const line = reply.split(/\r?\n/).find((each) => each.startsWith(`${field}:`));
  return line ? line.slice(field.length + 1).trim() : null;
};

// The keys of each database an INFO keyspace reply lists.
const keysOf = (reply: unknown): number[] =>
  typeof reply !== 'string'
    ? []
    : reply
        .split(/\r?\n/)
        .filter((line) => /^db\d+:/.test(line))
        .map((line) => Number(/keys=(\d+)/.exec(line)?.[1] ?? NaN));

export interface PrimaryDemoteClusterPort {
  emptyShardPrimaries(connectionId: string): (EmptyShardPrimary & { since: number })[];
  isRaftCluster(connectionId: string): boolean | null;
  readSlotMoves(connectionId: string): Promise<SlotMoveRead>;
  readPlacementPrimaries(connectionId: string): Promise<PlacementPrimaryRead[] | null>;
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall>;
}

export interface PrimaryDemoteDeps {
  cluster: PrimaryDemoteClusterPort;
  support: ActionSupportSource;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

// `ip:port`, without the cluster bus port.
const shown = (address: string) => canonicalEndpoint(address) || address;

const shortId = (id: string) => id.slice(0, 8);

const isReplica = (line: ClusterNode) =>
  line.flags.includes('slave') || line.flags.includes('replica');

const isMigrating = (line: ClusterNode) =>
  (line.migratingSlots?.length ?? 0) > 0 || (line.importingSlots?.length ?? 0) > 0;

// One check of the empty node and the owner of its shard, from fresh reads.
type DemoteJudgement =
  | {
      ok: true;
      node: SlotMoveNode;
      owner: SlotMoveNode;
      members: SlotMoveNode[];
      shardId: string;
      nodeEpoch: number;
      ownerEpoch: number;
    }
  | { ok: false; blocker: ActionBlocker };

const blocked = (
  kind: ActionBlocker['kind'],
  detail: string,
  nodeId?: string,
): DemoteJudgement => ({
  ok: false,
  blocker: { kind, detail, ...(nodeId ? { nodeId } : {}) },
});

export class PrimaryDemoteKind implements ActionKindHandler {
  readonly kind = 'primary_demote' as const;
  readonly label = 'Demote an empty primary';
  readonly description =
    'Sends CLUSTER REPLICATE <owner> to a primary that owns no slots and holds no keys in the same shard as the primary that owns its slots, which makes it that primary’s replica.';
  readonly anonymousApprove = false;
  readonly modeCeiling = 'auto' as const;
  // An empty primary does not fail the cluster, and a cluster failing for another reason should
  // not keep this from running. The node and the owner must answer, which the checks require.
  readonly gateChecks = { clusterState: false, allNodesReachable: false };

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: PrimaryDemoteDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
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

  // A command to a node; a refusal is kept as an ACL issue.
  private async call(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall> {
    const call = await this.deps.cluster.callNode(connectionId, node, args);
    if (call.status === 'reply_error') {
      this.refused.note(connectionId, args.slice(0, 2).join(' '), call.message);
      this.supportCache.clear(connectionId);
    }
    return call;
  }

  // A node's own CLUSTER NODES, or why it does not count: no answer, or an answer from
  // another node at that address.
  private async ownView(
    connectionId: string,
    node: SlotMoveNode,
  ): Promise<{ lines: ClusterNode[]; self: ClusterNode } | { problem: string }> {
    const call = await this.call(connectionId, node, ['CLUSTER', 'NODES']);
    if (call.status !== 'replied' || typeof call.reply !== 'string') {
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

  // Whether the node is still an empty primary in the owner's shard and safe to demote, on
  // fresh reads. `read` is the members and slot migrations of the cluster, read once per check.
  private async judge(
    connectionId: string,
    nodeId: string,
    ownerId: string,
    read: SlotMoveRead,
  ): Promise<DemoteJudgement> {
    const { nodes: members, report } = read;
    const node = members.find((each) => each.id === nodeId);
    if (!node) return blocked('stale', `${shortId(nodeId)} is no longer in the cluster.`);
    const owner = members.find((each) => each.id === ownerId);
    if (!owner) return blocked('stale', `${shortId(ownerId)} is no longer in the cluster.`);
    for (const each of [node, owner]) {
      if (each.state === 'failed') {
        return blocked('unknown', `${shown(each.address)} is marked failed.`, each.id);
      }
    }
    const nodeView = await this.ownView(connectionId, node);
    if ('problem' in nodeView) return blocked('unknown', nodeView.problem, node.id);
    const self = nodeView.self;
    if (isReplica(self)) return blocked('stale', `${shown(node.address)} is a replica now.`);
    if (!self.flags.includes('master')) {
      return blocked('unknown', `${shown(node.address)} is neither a primary nor a replica.`);
    }
    if (self.slots.length > 0) return blocked('stale', `${shown(node.address)} owns slots now.`);
    const ownerView = await this.ownView(connectionId, owner);
    if ('problem' in ownerView) return blocked('unknown', ownerView.problem, owner.id);
    for (const lines of [nodeView.lines, ownerView.lines]) {
      const failed = lines.find(
        (line) => (line.id === node.id || line.id === owner.id) && line.flags.includes('fail'),
      );
      if (failed) {
        return blocked('unknown', `${shown(failed.address)} is marked failed.`, failed.id);
      }
      // Its replicas would be left without a primary: what to do with them is not this kind's
      // call.
      const follower = lines.find((line) => line.master === node.id);
      if (follower) {
        return blocked(
          'stale',
          `${shown(follower.address)} is a replica of ${shown(node.address)}, so it is not an empty primary to demote.`,
        );
      }
    }
    // The node must know the owner as a primary, or Valkey answers that it does not know it or
    // can only replicate a primary.
    const ownerSeen = nodeView.lines.find((line) => line.id === owner.id);
    if (!ownerSeen || !ownerSeen.flags.includes('master')) {
      return blocked(
        'unknown',
        `${shown(node.address)} does not list ${shown(owner.address)} as a primary yet.`,
        node.id,
      );
    }
    const ownerSelf = ownerView.self;
    if (!ownerSelf.flags.includes('master') || ownerSelf.slots.length === 0) {
      return blocked('stale', `${shown(owner.address)} no longer owns the shard's slots.`);
    }
    const nodeEpoch = self.configEpoch;
    const ownerEpoch = ownerSelf.configEpoch;
    if (nodeEpoch >= ownerEpoch) {
      return blocked(
        'stale',
        `${shown(node.address)} has configEpoch ${nodeEpoch}, not lower than ${ownerEpoch} of ${shown(owner.address)}.`,
      );
    }
    // A migration of the owner's slots may still be running.
    if (isMigrating(ownerSelf)) {
      return blocked(
        'unknown',
        `${shown(owner.address)} is migrating or importing slots.`,
        owner.id,
      );
    }
    if (report.complete === false && !(report.jobsReadNodeIds ?? []).includes(owner.id)) {
      return blocked(
        'unknown',
        `Could not read the slot migrations of ${shown(owner.address)}.`,
        owner.id,
      );
    }
    if (
      report.jobViews.some((job) => job.sourceNodeId === owner.id || job.targetNodeId === owner.id)
    ) {
      return blocked(
        'unknown',
        `A slot migration of ${shown(owner.address)} is running.`,
        owner.id,
      );
    }
    // The two must be in one shard: an empty primary alone in its own shard is a node added for
    // a scale-out, waiting for slots.
    const shardsCall = await this.call(connectionId, owner, ['CLUSTER', 'SHARDS']);
    if (shardsCall.status !== 'replied' || !Array.isArray(shardsCall.reply)) {
      return blocked(
        'unknown',
        `Could not read CLUSTER SHARDS on ${shown(owner.address)}.`,
        owner.id,
      );
    }
    const shard = MetricsParser.parseClusterShards(shardsCall.reply).find((each) =>
      each.nodes.some((member) => member.id === owner.id),
    );
    if (!shard?.nodes.some((member) => member.id === node.id && member.role === 'master')) {
      return blocked(
        'stale',
        `${shown(node.address)} is not a primary of the shard of ${shown(owner.address)}.`,
      );
    }
    // Read last, after the cheap checks. Valkey refuses the command on a node with keys too;
    // this says why before anything is sent.
    const keyspace = await this.call(connectionId, node, ['INFO', 'keyspace']);
    if (keyspace.status !== 'replied') {
      return blocked('unknown', `Could not read the keyspace of ${shown(node.address)}.`, node.id);
    }
    if (keysOf(keyspace.reply).some((keys) => keys !== 0)) {
      return blocked('stale', `${shown(node.address)} holds keys.`);
    }
    return {
      ok: true,
      node,
      owner,
      members: [...members],
      shardId: shard.shardId ?? '',
      nodeEpoch,
      ownerEpoch,
    };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    const held = this.deps.cluster
      .emptyShardPrimaries(connectionId)
      .filter(({ since }) => now - since >= PRIMARY_DEMOTE_HOLD_MS);
    if (held.length === 0) return [];
    // One read of the cluster, members and migrations together, for every finding; a failed
    // one reaches the proposer, which logs it and leaves open proposals alone.
    const read = await this.deps.cluster.readSlotMoves(connectionId);
    const drafts: ActionDraft[] = [];
    const seen = new Set<string>();
    for (const finding of held) {
      if (seen.has(finding.nodeId)) continue;
      seen.add(finding.nodeId);
      const judged = await this.judge(connectionId, finding.nodeId, finding.ownerId, read);
      if (judged.ok) drafts.push(this.draftOf(judged));
    }
    return drafts;
  }

  private draftOf(judged: Extract<DemoteJudgement, { ok: true }>): ActionDraft {
    const { node, owner, members, nodeEpoch, ownerEpoch } = judged;
    const payload: PrimaryDemotePayload = {
      nodeId: node.id,
      address: shown(node.address),
      ownerId: owner.id,
      ownerAddress: shown(owner.address),
      shardId: judged.shardId,
      nodeEpoch,
      ownerEpoch,
    };
    return {
      // The owner and the members are part of the key, so a newer picture replaces the open
      // proposal.
      findingKey: `demote:${node.id}:${owner.id}:${idsKey(members.map((each) => each.id))}`,
      title: `Make ${shown(node.address)} a replica of ${shown(owner.address)}`,
      reason:
        `${shown(node.address)} is a primary that owns no slots and holds no keys, in the same shard as ${shown(owner.address)}, which owns the shard's slots. ` +
        `Its configEpoch is ${nodeEpoch}, lower than ${ownerEpoch} of ${shown(owner.address)}. ` +
        'It came back after another node took over its slots and stayed an empty primary in that node’s shard (valkey#2261, seen with cluster-allow-replica-migration no); nothing in Valkey changes that. ' +
        `CLUSTER REPLICATE makes it a replica of ${shown(owner.address)}, which it then copies in a full sync. ` +
        'Valkey refuses the command on a node that owns slots or holds keys, so nothing can be lost. There is no revert: an empty primary has no use.',
      nodeIds: [node.id, owner.id],
      commands: [
        {
          nodeId: node.id,
          address: node.address,
          command: `${PRIMARY_DEMOTE_COMMAND} ${owner.id}`,
        },
      ],
      payload,
    };
  }

  // The detector still reports the pair, and has for the hold. It holds rather than expires:
  // right after a restart the detector has not read the cluster yet.
  private stillHeld(connectionId: string, payload: PrimaryDemotePayload): ActionBlocker[] {
    const finding = this.deps.cluster
      .emptyShardPrimaries(connectionId)
      .find((each) => each.nodeId === payload.nodeId && each.ownerId === payload.ownerId);
    if (!finding) {
      return [
        {
          kind: 'unknown',
          detail: `The empty primary check does not report ${shortId(payload.nodeId)} in the shard of ${shortId(payload.ownerId)} right now.`,
        },
      ];
    }
    if (this.now() - finding.since < PRIMARY_DEMOTE_HOLD_MS) {
      return [
        {
          kind: 'unknown',
          detail: `${shown(payload.address)} has been an empty primary for less than ${PRIMARY_DEMOTE_HOLD_MS / 1000} seconds.`,
        },
      ];
    }
    return [];
  }

  private async judgeNow(
    connectionId: string,
    payload: PrimaryDemotePayload,
  ): Promise<DemoteJudgement> {
    return this.judge(
      connectionId,
      payload.nodeId,
      payload.ownerId,
      await this.deps.cluster.readSlotMoves(connectionId),
    );
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    const payload = action.payload as PrimaryDemotePayload;
    let judged: DemoteJudgement;
    try {
      judged = await this.judgeNow(action.connectionId, payload);
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the cluster nodes.' }];
    }
    if (!judged.ok) return [judged.blocker];
    return this.stillHeld(action.connectionId, payload);
  }

  // The node's own line names the owner as its primary. Null when it cannot be read.
  private async followsOwner(
    connectionId: string,
    node: SlotMoveNode,
    ownerId: string,
  ): Promise<boolean | null> {
    const view = await this.ownView(connectionId, node);
    if ('problem' in view) return null;
    return isReplica(view.self) && view.self.master === ownerId;
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as PrimaryDemotePayload;
    try {
      const { nodes } = await this.deps.cluster.readSlotMoves(action.connectionId);
      const node = nodes.find((each) => each.id === payload.nodeId);
      if (!node) return null;
      return await this.followsOwner(action.connectionId, node, payload.ownerId);
    } catch {
      return null;
    }
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as PrimaryDemotePayload;
    const owner = shown(payload.ownerAddress);
    const results: ActionNodeResult[] = [];
    // One result, for the node the command goes to.
    const record = async (
      status: ActionNodeStatus,
      message: string | null,
      after: string | null,
    ) => {
      const result: ActionNodeResult = {
        nodeId: payload.nodeId,
        address: shown(payload.address),
        status,
        message,
        before: 'primary with no slots',
        after,
        at: context.now(),
      };
      results.splice(0, results.length, result);
      await context.note(result);
    };
    const nothingSent = async (message: string): Promise<ActionResult> => {
      await record('not_sent', message, null);
      return { nodes: results, verified: false, warnings: [] };
    };

    let judged: DemoteJudgement;
    try {
      judged = await this.judgeNow(action.connectionId, payload);
    } catch (err) {
      return nothingSent(
        `Could not read the cluster nodes (${err instanceof Error ? err.message : String(err)}); nothing was sent.`,
      );
    }
    const blockers = judged.ok ? this.stillHeld(action.connectionId, payload) : [judged.blocker];
    if (blockers.length > 0 || !judged.ok) {
      return nothingSent(`${blockers[0]?.detail ?? 'The check failed.'} Nothing was sent.`);
    }
    const { node } = judged;
    await record('maybe_sent', ACTION_SENDING_NOTE, null);
    const call = await this.call(action.connectionId, node, [
      'CLUSTER',
      'REPLICATE',
      payload.ownerId,
    ]);
    if (call.status !== 'replied') {
      // An error reply stops the run and is shown as Valkey gave it.
      await record(
        call.status === 'reply_error' ? 'failed' : call.status,
        call.message,
        call.status === 'maybe_sent' ? null : 'primary with no slots',
      );
      return { nodes: results, verified: false, warnings: [] };
    }

    // The node shows the owner as its primary once it took the command; the sync may take a
    // while longer. Read once a second for up to a minute.
    const start = this.now();
    const reads = PRIMARY_DEMOTE_VERIFY_MS / PRIMARY_DEMOTE_VERIFY_EVERY_MS;
    let following = false;
    let unread: string | null = null;
    for (let attempt = 0; ; attempt += 1) {
      const view = await this.ownView(action.connectionId, node);
      // The link status counts only after a read in the same pass that came from the node and
      // shows it following the owner; a failed read keeps the last good answer for the end.
      let followingNow = false;
      if ('problem' in view) {
        unread = view.problem;
      } else {
        unread = null;
        following = isReplica(view.self) && view.self.master === payload.ownerId;
        followingNow = following;
      }
      if (followingNow) {
        const link = await this.call(action.connectionId, node, ['INFO', 'replication']);
        const status =
          link.status === 'replied' ? infoField(link.reply, 'master_link_status') : null;
        if (status === 'up') {
          await record('done', `Following ${owner}, in sync.`, `replica of ${owner}`);
          return { nodes: results, verified: true, warnings: [] };
        }
      }
      if (attempt >= reads || this.now() - start >= PRIMARY_DEMOTE_VERIFY_MS) break;
      await this.sleep(PRIMARY_DEMOTE_VERIFY_EVERY_MS);
    }
    if (following) {
      // The topology fault is fixed; the copy of the data goes on without BetterDB.
      await record('done', `Following ${owner}, still syncing.`, `replica of ${owner}`);
      return { nodes: results, verified: true, warnings: [] };
    }
    await record('done', `Sent CLUSTER REPLICATE ${shortId(payload.ownerId)}.`, null);
    return {
      nodes: results,
      verified: false,
      warnings: [
        unread
          ? `${unread} BetterDB could not confirm that ${shown(payload.address)} follows ${owner}.`
          : `${shown(payload.address)} did not show as a replica of ${owner} within ${PRIMARY_DEMOTE_VERIFY_MS / 1000} seconds.`,
      ],
    };
  }

  revert(): ActionDraft | null {
    return null;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    return (
      existing.findingKey !== draft.findingKey &&
      (existing.payload as PrimaryDemotePayload).nodeId ===
        (draft.payload as PrimaryDemotePayload).nodeId
    );
  }
}
