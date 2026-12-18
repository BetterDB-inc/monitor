import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionNodeStatus,
  ActionResult,
  NodeForgetPayload,
} from '@betterdb/shared';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import type { ClusterNode } from '@app/common/types/metrics.types';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import {
  canonicalEndpoint,
  type GhostMember,
} from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { ActionSupportSource } from './migration-cancel.kind';
import { configValueOf } from './config-set.kind';
import { idsKey, RefusedCommands, SupportCache } from './kind-support';
import { judgeTopologySupport } from './topology-support';

export const NODE_FORGET_COMMAND = 'CLUSTER FORGET';
// A finding is proposed once the detector has held it this long: its own 30 s grace window,
// then one more proposer pass.
export const NODE_FORGET_HOLD_MS = 90_000;
// Each node bans a forgotten id for cluster-blacklist-ttl seconds (Valkey 8.1+; 60 before and
// by default). Every node must be sent the command well inside that, or a node not yet sent
// it gossips the id back to the ones that were: the sends go out within 3/4 of the ban.
export const NODE_FORGET_BAN_MS = 60_000;
export const NODE_FORGET_SEND_SHARE = 0.75;
// The sends start from one read of the cluster, so they must start soon after it. The read
// and the ban reads each take up to two connection timeouts per node.
export const NODE_FORGET_START_MS = 15_000;

export interface NodeForgetClusterPort {
  ghostMembers(connectionId: string): { finding: GhostMember; since: number }[];
  isRaftCluster(connectionId: string): boolean | null;
  readClusterMembers(connectionId: string): Promise<SlotMoveNode[]>;
  readPlacementPrimaries(connectionId: string): Promise<PlacementPrimaryRead[] | null>;
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall>;
}

export interface NodeForgetDeps {
  cluster: NodeForgetClusterPort;
  support: ActionSupportSource;
  now?: () => number;
}

// Each member of the cluster with its own CLUSTER NODES, or null when it could not be read
// (with why in `unreadable`). The ghost ids are not members: their entries carry the address
// of the live node there. `unlisted` are ids other nodes list that the seed does not.
interface ClusterViews {
  live: SlotMoveNode[];
  views: Map<string, ClusterNode[] | null>;
  unreadable: Map<string, string>;
  unlisted: string[];
}

type GhostJudgement = { ok: true; listers: SlotMoveNode[] } | { ok: false; blocker: ActionBlocker };

const shortId = (id: string) => id.slice(0, 8);

const byId = (a: SlotMoveNode, b: SlotMoveNode) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// `ip:port`, without the cluster bus port, for comparing and for messages.
const shown = (address: string) => canonicalEndpoint(address) || address;

// `endpoint` is the address the detector found the ghost at, as `ip:port`.
export function judgeGhost(ghostId: string, read: ClusterViews, endpoint: string): GhostJudgement {
  const short = shortId(ghostId);
  for (const node of read.live) {
    // A member the seed marks failed may still know the id and gossip it back when it
    // returns, and it cannot be checked, so the forget would not be complete.
    if (node.state === 'failed') {
      return {
        ok: false,
        blocker: {
          kind: 'unknown',
          nodeId: node.id,
          detail: `${node.address} is marked failed, so BetterDB cannot check whether it still lists ${short}.`,
        },
      };
    }
    if (read.views.get(node.id) === null) {
      return {
        ok: false,
        blocker: {
          kind: 'unknown',
          nodeId: node.id,
          detail:
            read.unreadable.get(node.id) ?? `Could not read CLUSTER NODES on ${node.address}.`,
        },
      };
    }
  }
  // A member any node marks failed may be down and still know the id.
  const members = new Set(read.live.map((node) => node.id));
  for (const node of read.live) {
    const failed = (read.views.get(node.id) ?? []).find(
      (line) => members.has(line.id) && line.flags.includes('fail'),
    );
    if (failed) {
      return {
        ok: false,
        blocker: {
          kind: 'unknown',
          nodeId: failed.id,
          detail: `${shown(node.address)} marks ${shown(failed.address)} as failed, so BetterDB cannot check whether it still lists ${short}.`,
        },
      };
    }
  }
  // A stale twin: a live member now answers at the address the id was found at. Without one,
  // the node may only be down, waiting to come back. Each node's own line for the id is not
  // used: a node that already met the new one there shows the id without an address.
  if (!read.live.some((each) => canonicalEndpoint(each.address) === endpoint)) {
    return {
      ok: false,
      blocker: {
        kind: 'stale',
        detail: `No live node is at ${short}'s address ${endpoint}, so it may only be down.`,
      },
    };
  }
  // Every member must be checked: one only other nodes list may still know the id.
  if (read.unlisted.length > 0) {
    return {
      ok: false,
      blocker: {
        kind: 'unknown',
        detail: `Other nodes list ${read.unlisted.map(shortId).join(', ')}, which the cluster's node list does not have yet, so BetterDB cannot check every node.`,
      },
    };
  }
  const listers: SlotMoveNode[] = [];
  for (const node of read.live) {
    const lines = read.views.get(node.id) ?? [];
    const follower = lines.find((line) => line.master === ghostId);
    if (follower) {
      return {
        ok: false,
        blocker: {
          kind: 'stale',
          detail: `${shown(follower.address)} is still a replica of ${short}. Reattach it to a live primary first.`,
        },
      };
    }
    // FORGET would drop a slot migration that still points at the id.
    const migrating = lines.find(
      (each) =>
        each.migratingSlots?.some((slot) => slot.targetNodeId === ghostId) ||
        each.importingSlots?.some((slot) => slot.sourceNodeId === ghostId),
    );
    if (migrating) {
      return {
        ok: false,
        blocker: {
          kind: 'stale',
          detail: `${shown(migrating.address)} has a slot migration open with ${short}. Close it first.`,
        },
      };
    }
    const line = lines.find((each) => each.id === ghostId);
    if (!line) continue;
    if (line.slots.length > 0) {
      return {
        ok: false,
        blocker: { kind: 'stale', detail: `${shown(node.address)} shows ${short} owning slots.` },
      };
    }
    // `noaddr` alone is not enough: a live node whose old address another node took is
    // marked `noaddr` too, until gossip finds it at its new address.
    if (!line.flags.includes('fail')) {
      return {
        ok: false,
        blocker: {
          kind: 'stale',
          detail: `${shown(node.address)} does not mark ${short} as failed.`,
        },
      };
    }
    listers.push(node);
  }
  if (listers.length === 0) {
    return { ok: false, blocker: { kind: 'stale', detail: `No node lists ${short} any more.` } };
  }
  return { ok: true, listers };
}

const blocked = (judgement: GhostJudgement): ActionBlocker[] =>
  judgement.ok ? [] : [judgement.blocker];

export class NodeForgetKind implements ActionKindHandler {
  readonly kind = 'node_forget' as const;
  readonly label = 'Forget a ghost node';
  readonly description =
    'Sends CLUSTER FORGET to every node that still lists a node id replaced at the same address.';
  readonly anonymousApprove = false;
  readonly modeCeiling = 'auto' as const;
  // A failed node without slots does not fail the cluster, and a cluster already failing for
  // another reason should not keep this from running. Every node must answer, though.
  readonly gateChecks = { clusterState: false, allNodesReachable: true };

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;

  constructor(private readonly deps: NodeForgetDeps) {
    this.now = deps.now ?? Date.now;
    this.refused = new RefusedCommands(this.now);
  }

  support(connectionId: string): Promise<ActionKindSupport> {
    return this.supportCache.read(connectionId, this.now(), async () => {
      const { support, cluster } = this.deps;
      // A managed service on a private address is known only from INFO server.
      const shared = support.shared(connectionId);
      // Undefined when not asked for (nothing to dial), null when it could not be read.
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

  // Every ghost id the detector holds on the cluster, with those of the proposal.
  private ghostIdsOf(connectionId: string, known: readonly string[] = []): string[] {
    return [
      ...new Set([
        ...known,
        ...this.deps.cluster.ghostMembers(connectionId).flatMap(({ finding }) => finding.ghostIds),
      ]),
    ];
  }

  // The detector still reports the id as a stale twin: a failed id at the address of the node
  // that replaced it. Without that, a failed node may just be waiting to come back. It holds
  // rather than expires: right after a restart the detector has not read the cluster yet.
  private stillGhost(connectionId: string, ghostId: string): ActionBlocker[] {
    const held = this.deps.cluster
      .ghostMembers(connectionId)
      .some(({ finding }) => finding.ghostIds.includes(ghostId));
    return held
      ? []
      : [
          {
            kind: 'unknown',
            detail: `The ghost membership check does not report ${shortId(ghostId)} as a node replaced at its address right now.`,
          },
        ];
  }

  private async readViews(
    connectionId: string,
    ghostIds: readonly string[],
  ): Promise<ClusterViews> {
    const nodes = await this.deps.cluster.readClusterMembers(connectionId);
    // A ghost id is left out only while the seed marks it failed. One the seed sees as up is a
    // member: it is read like any other, and since its address is a live node's, its reply
    // answers as that node and holds the action.
    const live = nodes
      .filter((node) => !(ghostIds.includes(node.id) && node.state === 'failed'))
      .sort(byId);
    // A member marked failed is not dialled; judgeGhost holds the action on it.
    const replies = await Promise.all(
      live.map((node) =>
        node.state === 'failed'
          ? Promise.resolve<NodeCommandCall>({ status: 'not_sent', message: 'marked failed' })
          : this.deps.cluster.callNode(connectionId, node, ['CLUSTER', 'NODES']),
      ),
    );
    const views = new Map<string, ClusterNode[] | null>();
    const unreadable = new Map<string, string>();
    live.forEach((node, index) => {
      const reply = replies[index];
      if (reply.status !== 'replied' || typeof reply.reply !== 'string') {
        views.set(node.id, null);
        if (reply.status !== 'replied') {
          unreadable.set(
            node.id,
            `Could not read CLUSTER NODES on ${node.address} (${reply.message}).`,
          );
          if (reply.status === 'reply_error') {
            this.refused.note(connectionId, 'CLUSTER NODES', reply.message);
            this.supportCache.clear(connectionId);
          }
        }
        return;
      }
      const lines = MetricsParser.parseClusterNodes(reply.reply);
      // An address two ids share, or one a new node took, can answer as another node.
      const self = lines.find((line) => line.flags.includes('myself'))?.id;
      if (self !== node.id) {
        views.set(node.id, null);
        unreadable.set(
          node.id,
          `${node.address} answered as node ${self ? shortId(self) : 'unknown'}, not ${shortId(node.id)}.`,
        );
        return;
      }
      views.set(node.id, lines);
    });
    const members = new Set(live.map((node) => node.id));
    const unlisted = [
      ...new Set(
        [...views.values()].flatMap((lines) =>
          (lines ?? [])
            .map((line) => line.id)
            .filter((id) => !members.has(id) && !ghostIds.includes(id)),
        ),
      ),
    ].sort();
    return { live, views, unreadable, unlisted };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    const held = this.deps.cluster
      .ghostMembers(connectionId)
      .filter(({ since }) => now - since >= NODE_FORGET_HOLD_MS);
    if (held.length === 0) return [];
    const ghostIds = this.ghostIdsOf(connectionId);
    // A failed read reaches the proposer, which logs it and leaves open proposals alone.
    const read = await this.readViews(connectionId, ghostIds);
    const drafts: ActionDraft[] = [];
    for (const { finding } of held) {
      for (const ghostId of finding.ghostIds) {
        const judgement = judgeGhost(ghostId, read, finding.endpoint);
        if (!judgement.ok) continue;
        drafts.push(this.draftOf(finding, ghostId, ghostIds, read.live, judgement.listers));
      }
    }
    return drafts;
  }

  private draftOf(
    finding: GhostMember,
    ghostId: string,
    ghostIds: readonly string[],
    live: readonly SlotMoveNode[],
    listers: readonly SlotMoveNode[],
  ): ActionDraft {
    const short = shortId(ghostId);
    const payload: NodeForgetPayload = {
      ghostId,
      ghostIds: [...ghostIds].sort(),
      endpoint: finding.endpoint,
      liveId: finding.liveId,
      nodes: listers.map((node) => ({ nodeId: node.id, address: node.address })),
    };
    const count = listers.length;
    return {
      // The members and the nodes that list the id are part of the key, so a proposal for
      // another picture of the cluster replaces the open one.
      findingKey: `forget:${ghostId}:${idsKey(listers.map((node) => node.id))}:${idsKey(live.map((node) => node.id))}`,
      title: `Forget ghost node ${short} at ${finding.endpoint}`,
      reason:
        `${finding.endpoint} is node ${shortId(finding.liveId)} now, but ${count} node${count === 1 ? '' : 's'} still list${count === 1 ? 's' : ''} the old id ${short} as failed. ` +
        'Each node forgets an id only for a while (cluster-blacklist-ttl, 60 seconds by default), so every node that lists it is sent CLUSTER FORGET at once. ' +
        'If that node is in fact alive, it rejoins with CLUSTER MEET.',
      // The run reads and locks the whole cluster for its few seconds.
      nodeIds: live.map((node) => node.id),
      commands: listers.map((node) => ({
        nodeId: node.id,
        address: node.address,
        command: `${NODE_FORGET_COMMAND} ${ghostId}`,
      })),
      payload,
    };
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    const payload = action.payload as NodeForgetPayload;
    let read: ClusterViews;
    try {
      read = await this.readViews(
        action.connectionId,
        this.ghostIdsOf(action.connectionId, payload.ghostIds),
      );
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the cluster nodes.' }];
    }
    const judgement = judgeGhost(payload.ghostId, read, payload.endpoint);
    if (!judgement.ok) return blocked(judgement);
    const outside = this.outsideApproval(action, read, judgement.listers);
    if (outside.length > 0) return outside;
    return this.stillGhost(action.connectionId, payload.ghostId);
  }

  // A node that lists the id but is not in the commands, or a member this action does not
  // lock: the proposal no longer matches the cluster, and a new one covers it.
  private outsideApproval(
    action: Action,
    read: ClusterViews,
    listers: readonly SlotMoveNode[],
  ): ActionBlocker[] {
    const payload = action.payload as NodeForgetPayload;
    const planned = new Set(payload.nodes.map((node) => node.nodeId));
    const added = listers.filter((node) => !planned.has(node.id));
    if (added.length > 0) {
      return [
        {
          kind: 'stale',
          detail: `${added.map((node) => node.address).join(', ')} also list${added.length === 1 ? 's' : ''} ${shortId(payload.ghostId)}, which this does not cover.`,
        },
      ];
    }
    const members = new Set(read.live.map((node) => node.id));
    const left = action.nodeIds.filter((id) => !members.has(id));
    if (left.length > 0) {
      return [
        {
          kind: 'stale',
          detail: `${left.map(shortId).join(', ')} left the cluster after this was proposed.`,
        },
      ];
    }
    const joined = read.live.filter((node) => !action.nodeIds.includes(node.id));
    if (joined.length > 0) {
      return [
        {
          kind: 'stale',
          detail: `${joined.map((node) => node.address).join(', ')} joined the cluster after this was proposed.`,
        },
      ];
    }
    return [];
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as NodeForgetPayload;
    const listers = await this.listersNow(
      action.connectionId,
      payload.ghostId,
      this.ghostIdsOf(action.connectionId, payload.ghostIds),
    );
    return listers === null ? null : listers.length === 0;
  }

  // Null when a node could not be read.
  private listersOf(ghostId: string, read: ClusterViews): SlotMoveNode[] | null {
    const listers: SlotMoveNode[] = [];
    for (const node of read.live) {
      const lines = read.views.get(node.id);
      if (!lines) return null;
      if (lines.some((line) => line.id === ghostId)) listers.push(node);
    }
    return listers;
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as NodeForgetPayload;
    const short = shortId(payload.ghostId);
    const results: ActionNodeResult[] = [];
    const record = async (
      node: { nodeId: string; address: string },
      status: ActionNodeStatus,
      message: string | null,
    ) => {
      const result: ActionNodeResult = {
        nodeId: node.nodeId,
        address: node.address,
        status,
        message,
        before: null,
        after: null,
        at: context.now(),
      };
      const at = results.findIndex((each) => each.nodeId === result.nodeId);
      if (at === -1) results.push(result);
      else results[at] = result;
      await context.note(result);
    };
    const nothingSent = async (message: string): Promise<ActionResult> => {
      for (const node of payload.nodes) await record(node, 'not_sent', message);
      return { nodes: results, verified: false, warnings: [] };
    };

    const ghostIds = this.ghostIdsOf(action.connectionId, payload.ghostIds);
    const start = this.now();
    let read: ClusterViews;
    try {
      read = await this.readViews(action.connectionId, ghostIds);
    } catch (err) {
      return nothingSent(
        `Could not read the cluster nodes (${err instanceof Error ? err.message : String(err)}); nothing was sent.`,
      );
    }
    const judgement = judgeGhost(payload.ghostId, read, payload.endpoint);
    if (!judgement.ok) return nothingSent(`${judgement.blocker.detail} Nothing was sent.`);
    const blockers = [
      ...this.outsideApproval(action, read, judgement.listers),
      ...this.stillGhost(action.connectionId, payload.ghostId),
    ];
    if (blockers.length > 0) return nothingSent(`${blockers[0].detail} Nothing was sent.`);
    const { listers } = judgement;
    const ban = await this.banOf(action.connectionId, listers);
    if ('unreadable' in ban) {
      return nothingSent(
        `Could not read cluster-blacklist-ttl on ${ban.unreadable.address}, so BetterDB cannot tell how long its ban lasts; nothing was sent.`,
      );
    }
    const banMs = ban.ms;
    if (this.now() - start > NODE_FORGET_START_MS) {
      return nothingSent('Reading the cluster took too long to send from it; nothing was sent.');
    }

    // Note every node first, then send to all of them at once, so every FORGET lands well
    // inside the ban however many nodes there are.
    for (const node of listers) {
      await record({ nodeId: node.id, address: node.address }, 'maybe_sent', ACTION_SENDING_NOTE);
    }
    if (this.now() - start > banMs * NODE_FORGET_SEND_SHARE) {
      return nothingSent(
        `Recording the sends took too long to forget ${short} on every node inside its ${Math.round(banMs / 1000)}-second ban; nothing was sent.`,
      );
    }
    const calls = await Promise.all(
      listers.map((node) =>
        this.deps.cluster.callNode(action.connectionId, node, [
          'CLUSTER',
          'FORGET',
          payload.ghostId,
        ]),
      ),
    );
    let complete = true;
    for (const [index, node] of listers.entries()) {
      const entry = { nodeId: node.id, address: node.address };
      const call = calls[index];
      if (call.status === 'replied') {
        await record(entry, 'done', null);
        continue;
      }
      if (call.status === 'reply_error' && /unknown node/i.test(call.message)) {
        await record(entry, 'skipped', `The node had already forgotten ${short}.`);
        continue;
      }
      if (call.status === 'reply_error') {
        this.refused.note(action.connectionId, NODE_FORGET_COMMAND, call.message);
        this.supportCache.clear(action.connectionId);
      }
      await record(entry, call.status === 'reply_error' ? 'failed' : call.status, call.message);
      complete = false;
    }
    // A node the proposal covered that no longer lists the id was not sent anything.
    for (const node of payload.nodes) {
      if (results.some((each) => each.nodeId === node.nodeId)) continue;
      await record(node, 'skipped', `The node no longer listed ${short}; nothing was sent.`);
    }
    if (!complete) return { nodes: results, verified: false, warnings: [] };

    const forgotten = await this.listersNow(action.connectionId, payload.ghostId, ghostIds);
    if (forgotten === null) {
      return {
        nodes: results,
        verified: false,
        warnings: [`Could not confirm that every node forgot ${short}.`],
      };
    }
    if (forgotten.length > 0) {
      return {
        nodes: results,
        verified: false,
        warnings: [
          `${forgotten.map((node) => node.address).join(', ')} still list${forgotten.length === 1 ? 's' : ''} ${short} right after the sends: a node still knew it and gossiped it back.`,
        ],
      };
    }
    return { nodes: results, verified: true, warnings: [] };
  }

  // The shortest ban among the nodes: cluster-blacklist-ttl where the server has it, and the
  // fixed 60 s on a server without it. A node whose setting cannot be read gives null: its ban
  // may be shorter than any guess.
  private async banOf(
    connectionId: string,
    nodes: readonly SlotMoveNode[],
  ): Promise<{ ms: number } | { unreadable: SlotMoveNode }> {
    const replies = await Promise.all(
      nodes.map((node) =>
        this.deps.cluster.callNode(connectionId, node, ['CONFIG', 'GET', 'cluster-blacklist-ttl']),
      ),
    );
    let ms = Number.POSITIVE_INFINITY;
    for (const [index, reply] of replies.entries()) {
      if (reply.status === 'reply_error') {
        this.refused.note(connectionId, 'CONFIG GET', reply.message);
        this.supportCache.clear(connectionId);
      }
      if (reply.status !== 'replied') return { unreadable: nodes[index] };
      const raw = configValueOf(reply.reply, 'cluster-blacklist-ttl');
      if (raw === null) {
        ms = Math.min(ms, NODE_FORGET_BAN_MS);
        continue;
      }
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds <= 0) return { unreadable: nodes[index] };
      ms = Math.min(ms, seconds * 1000);
    }
    return { ms: Number.isFinite(ms) ? ms : NODE_FORGET_BAN_MS };
  }

  // The nodes that list the id right after the sends. Null when a read failed.
  private async listersNow(
    connectionId: string,
    ghostId: string,
    ghostIds: readonly string[],
  ): Promise<SlotMoveNode[] | null> {
    try {
      return this.listersOf(ghostId, await this.readViews(connectionId, ghostIds));
    } catch {
      return null;
    }
  }

  revert(): ActionDraft | null {
    return null;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    return (
      existing.findingKey !== draft.findingKey &&
      (existing.payload as NodeForgetPayload).ghostId ===
        (draft.payload as NodeForgetPayload).ghostId
    );
  }
}
