import { createHash } from 'crypto';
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
import type { GhostMember } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { ActionSupportSource } from './migration-cancel.kind';
import { RefusedCommands, SupportCache } from './kind-support';
import { judgeTopologySupport } from './topology-support';

export const NODE_FORGET_COMMAND = 'CLUSTER FORGET';
// A finding is proposed once the detector has held it this long: its own 30 s grace window,
// then one more proposer pass.
export const NODE_FORGET_HOLD_MS = 90_000;
// Each node bans a forgotten id for 60 s. Every node must be sent the command well inside
// that, or a node not yet sent it gossips the id back to the ones that were.
export const NODE_FORGET_SEND_BUDGET_MS = 45_000;
// The sends start from one read of the cluster, so they must start soon after it.
export const NODE_FORGET_START_MS = 5_000;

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

// Each member of the cluster with its own CLUSTER NODES, or null when it could not be read.
// The ghost ids are not members: their entries carry the address of the live node there.
interface ClusterViews {
  live: SlotMoveNode[];
  views: Map<string, ClusterNode[] | null>;
}

type GhostJudgement = { ok: true; listers: SlotMoveNode[] } | { ok: false; blocker: ActionBlocker };

const shortId = (id: string) => id.slice(0, 8);

const byId = (a: SlotMoveNode, b: SlotMoveNode) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const listKey = (ids: readonly string[]) =>
  createHash('sha1')
    .update([...ids].sort().join(','))
    .digest('hex')
    .slice(0, 12);

export function judgeGhost(ghostId: string, read: ClusterViews): GhostJudgement {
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
          detail: `Could not read CLUSTER NODES on ${node.address}.`,
        },
      };
    }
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
          detail: `${follower.address} is still a replica of ${short}. Reattach it to a live primary first.`,
        },
      };
    }
    const line = lines.find((each) => each.id === ghostId);
    if (!line) continue;
    if (line.slots.length > 0) {
      return {
        ok: false,
        blocker: { kind: 'stale', detail: `${node.address} shows ${short} owning slots.` },
      };
    }
    // `noaddr` alone is not enough: a live node whose old address another node took is
    // marked `noaddr` too, until gossip finds it at its new address.
    if (!line.flags.includes('fail')) {
      return {
        ok: false,
        blocker: {
          kind: 'stale',
          detail: `${node.address} does not mark ${short} as failed.`,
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
      const servers =
        shared.connected && !shared.agent && support.clusterEnabled(connectionId) === true
          ? await cluster.readPlacementPrimaries(connectionId).catch(() => null)
          : null;
      return judgeTopologySupport(support, connectionId, {
        raft: cluster.isRaftCluster(connectionId),
        refused: this.refused.issueOf(connectionId),
        servers: (servers ?? []).map((each) => each.serverInfo),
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
  // that replaced it. Without that, a failed node may just be waiting to come back.
  private stillGhost(connectionId: string, ghostId: string): ActionBlocker[] {
    const held = this.deps.cluster
      .ghostMembers(connectionId)
      .some(({ finding }) => finding.ghostIds.includes(ghostId));
    return held
      ? []
      : [
          {
            kind: 'stale',
            detail: `The ghost membership check no longer reports ${shortId(ghostId)} as a node replaced at its address.`,
          },
        ];
  }

  private async readViews(
    connectionId: string,
    ghostIds: readonly string[],
  ): Promise<ClusterViews> {
    const nodes = await this.deps.cluster.readClusterMembers(connectionId);
    const live = nodes.filter((node) => !ghostIds.includes(node.id)).sort(byId);
    // A member marked failed is not dialled; judgeGhost holds the action on it.
    const replies = await Promise.all(
      live.map((node) =>
        node.state === 'failed'
          ? Promise.resolve<NodeCommandCall>({ status: 'not_sent', message: 'marked failed' })
          : this.deps.cluster.callNode(connectionId, node, ['CLUSTER', 'NODES']),
      ),
    );
    const views = new Map<string, ClusterNode[] | null>();
    live.forEach((node, index) => {
      const reply = replies[index];
      views.set(
        node.id,
        reply.status === 'replied' && typeof reply.reply === 'string'
          ? MetricsParser.parseClusterNodes(reply.reply)
          : null,
      );
    });
    return { live, views };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    const held = this.deps.cluster
      .ghostMembers(connectionId)
      .filter(({ since }) => now - since >= NODE_FORGET_HOLD_MS);
    if (held.length === 0) return [];
    const ghostIds = this.ghostIdsOf(connectionId);
    let read: ClusterViews;
    try {
      read = await this.readViews(connectionId, ghostIds);
    } catch {
      return [];
    }
    const drafts: ActionDraft[] = [];
    for (const { finding } of held) {
      for (const ghostId of finding.ghostIds) {
        const judgement = judgeGhost(ghostId, read);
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
      // The nodes that list the id are part of the key, so a proposal for another set of
      // nodes replaces the open one.
      findingKey: `forget:${ghostId}:${listKey(listers.map((node) => node.id))}`,
      title: `Forget ghost node ${short} at ${finding.endpoint}`,
      reason:
        `${finding.endpoint} is node ${shortId(finding.liveId)} now, but ${count} node${count === 1 ? '' : 's'} still list${count === 1 ? 's' : ''} the old id ${short} as failed. ` +
        'Each node forgets an id for only 60 seconds, so every node that lists it is sent CLUSTER FORGET within that time. ' +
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
    const gone = this.stillGhost(action.connectionId, payload.ghostId);
    if (gone.length > 0) return gone;
    let read: ClusterViews;
    try {
      read = await this.readViews(
        action.connectionId,
        this.ghostIdsOf(action.connectionId, payload.ghostIds),
      );
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the cluster nodes.' }];
    }
    const judgement = judgeGhost(payload.ghostId, read);
    if (!judgement.ok) return blocked(judgement);
    return this.outsideApproval(action, read, judgement.listers);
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
    try {
      const read = await this.readViews(
        action.connectionId,
        this.ghostIdsOf(action.connectionId, payload.ghostIds),
      );
      const listers = this.listersOf(payload.ghostId, read);
      return listers === null ? null : listers.length === 0;
    } catch {
      return null;
    }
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

    const gone = this.stillGhost(action.connectionId, payload.ghostId);
    if (gone.length > 0) return nothingSent(`${gone[0].detail} Nothing was sent.`);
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
    const judgement = judgeGhost(payload.ghostId, read);
    if (!judgement.ok) return nothingSent(`${judgement.blocker.detail} Nothing was sent.`);
    const outside = this.outsideApproval(action, read, judgement.listers);
    if (outside.length > 0) return nothingSent(`${outside[0].detail} Nothing was sent.`);
    if (this.now() - start > NODE_FORGET_START_MS) {
      return nothingSent('Reading the cluster took too long to send from it; nothing was sent.');
    }

    const late = `The 60 seconds in which every node must forget ${short} would run out before this node; nothing was sent.`;
    let stopped = false;
    for (const node of judgement.listers) {
      const entry = { nodeId: node.id, address: node.address };
      if (this.now() - start > NODE_FORGET_SEND_BUDGET_MS) {
        await record(entry, 'not_sent', late);
        stopped = true;
        break;
      }
      await record(entry, 'maybe_sent', ACTION_SENDING_NOTE);
      // Storing the note can take a while; check the time again before sending.
      if (this.now() - start > NODE_FORGET_SEND_BUDGET_MS) {
        await record(entry, 'not_sent', late);
        stopped = true;
        break;
      }
      const call = await this.deps.cluster.callNode(action.connectionId, node, [
        'CLUSTER',
        'FORGET',
        payload.ghostId,
      ]);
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
      stopped = true;
      break;
    }
    if (stopped) {
      for (const node of judgement.listers) {
        if (results.some((each) => each.nodeId === node.id)) continue;
        await record(
          { nodeId: node.id, address: node.address },
          'not_sent',
          'The run stopped at an earlier node; nothing was sent.',
        );
      }
      return { nodes: results, verified: false, warnings: [] };
    }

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
