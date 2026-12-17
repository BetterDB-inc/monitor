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
import type { SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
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
// Read again after every ban has run out, to see whether the id came back.
export const NODE_FORGET_RECHECK_MS = 65_000;

export interface NodeForgetClusterPort {
  ghostMembers(connectionId: string): { finding: GhostMember; since: number }[];
  isRaftCluster(connectionId: string): boolean | null;
  readSlotMoves(connectionId: string): Promise<SlotMoveRead>;
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
  ): Promise<NodeCommandCall>;
}

export interface NodeForgetDeps {
  cluster: NodeForgetClusterPort;
  support: ActionSupportSource;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// Each live node with its own CLUSTER NODES, or null when it could not be read.
interface ClusterViews {
  live: SlotMoveNode[];
  views: Map<string, ClusterNode[] | null>;
}

type GhostJudgement = { ok: true; listers: SlotMoveNode[] } | { ok: false; blocker: ActionBlocker };

const shortId = (id: string) => id.slice(0, 8);

const byId = (a: SlotMoveNode, b: SlotMoveNode) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const GHOST_FLAGS = ['fail', 'noaddr'];

// The ghost's own entry shares its address with the live node now at that address, so a
// node is live only when it is not marked failed and not one of the ids being forgotten.
function liveNodes(nodes: readonly SlotMoveNode[], ghostIds: readonly string[]): SlotMoveNode[] {
  return nodes.filter((node) => node.state !== 'failed' && !ghostIds.includes(node.id)).sort(byId);
}

export function judgeGhost(ghostId: string, read: ClusterViews): GhostJudgement {
  const short = shortId(ghostId);
  for (const node of read.live) {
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
    if (!GHOST_FLAGS.some((flag) => line.flags.includes(flag))) {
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
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: NodeForgetDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
    this.refused = new RefusedCommands(this.now);
  }

  support(connectionId: string): Promise<ActionKindSupport> {
    return this.supportCache.read(connectionId, this.now(), async () =>
      judgeTopologySupport(this.deps.support, connectionId, {
        raft: this.deps.cluster.isRaftCluster(connectionId),
        refused: this.refused.issueOf(connectionId),
      }),
    );
  }

  private async readViews(
    connectionId: string,
    ghostIds: readonly string[],
  ): Promise<ClusterViews> {
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    const live = liveNodes(nodes, ghostIds);
    const replies = await Promise.all(
      live.map((node) => this.deps.cluster.callNode(connectionId, node, ['CLUSTER', 'NODES'])),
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
    const drafts: ActionDraft[] = [];
    for (const { finding } of held) {
      let read: ClusterViews;
      try {
        read = await this.readViews(connectionId, finding.ghostIds);
      } catch {
        return drafts;
      }
      for (const ghostId of finding.ghostIds) {
        const judgement = judgeGhost(ghostId, read);
        if (!judgement.ok) continue;
        drafts.push(this.draftOf(finding, ghostId, read.live, judgement.listers));
      }
    }
    return drafts;
  }

  private draftOf(
    finding: GhostMember,
    ghostId: string,
    live: readonly SlotMoveNode[],
    listers: readonly SlotMoveNode[],
  ): ActionDraft {
    const short = shortId(ghostId);
    const payload: NodeForgetPayload = {
      ghostId,
      endpoint: finding.endpoint,
      liveId: finding.liveId,
      nodes: listers.map((node) => ({ nodeId: node.id, address: node.address })),
    };
    const count = listers.length;
    return {
      findingKey: `forget:${ghostId}`,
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
    let read: ClusterViews;
    try {
      read = await this.readViews(action.connectionId, [payload.ghostId]);
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the cluster nodes.' }];
    }
    const judgement = judgeGhost(payload.ghostId, read);
    if (!judgement.ok) return blocked(judgement);
    const planned = new Set(payload.nodes.map((node) => node.nodeId));
    const added = judgement.listers.filter((node) => !planned.has(node.id));
    if (added.length > 0) {
      return [
        {
          kind: 'stale',
          detail: `${added.map((node) => node.address).join(', ')} also list${added.length === 1 ? 's' : ''} ${shortId(payload.ghostId)}, which this does not cover.`,
        },
      ];
    }
    return [];
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as NodeForgetPayload;
    try {
      const read = await this.readViews(action.connectionId, [payload.ghostId]);
      return this.listersOf(payload.ghostId, read)?.length === 0;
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

    const start = this.now();
    let read: ClusterViews;
    try {
      read = await this.readViews(action.connectionId, [payload.ghostId]);
    } catch (err) {
      return nothingSent(
        `Could not read the cluster nodes (${err instanceof Error ? err.message : String(err)}); nothing was sent.`,
      );
    }
    const judgement = judgeGhost(payload.ghostId, read);
    if (!judgement.ok) return nothingSent(`${judgement.blocker.detail} Nothing was sent.`);
    if (this.now() - start > NODE_FORGET_START_MS) {
      return nothingSent('Reading the cluster took too long to send from it; nothing was sent.');
    }

    let stopped = false;
    for (const node of judgement.listers) {
      const entry = { nodeId: node.id, address: node.address };
      if (this.now() - start > NODE_FORGET_SEND_BUDGET_MS) {
        await record(
          entry,
          'not_sent',
          `The 60 seconds in which every node must forget ${short} would run out before this node; nothing was sent.`,
        );
        stopped = true;
        break;
      }
      await record(entry, 'maybe_sent', ACTION_SENDING_NOTE);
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
      if (call.status === 'reply_error' && !/forget my master/i.test(call.message)) {
        this.refused.note(action.connectionId, NODE_FORGET_COMMAND, call.message);
        this.supportCache.clear(action.connectionId);
      }
      await record(entry, call.status === 'reply_error' ? 'failed' : call.status, call.message);
      stopped = true;
      break;
    }
    if (stopped) return { nodes: results, verified: false, warnings: [] };

    const forgotten = await this.forgottenEverywhere(action.connectionId, payload.ghostId);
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
          `${forgotten.map((node) => node.address).join(', ')} list${forgotten.length === 1 ? 's' : ''} ${short} again: a node that was not sent CLUSTER FORGET still knew it and gossiped it back.`,
        ],
      };
    }
    return { nodes: results, verified: true, warnings: [] };
  }

  // The nodes that list the id right after the sends and again once every ban has run out.
  // Null when a read failed.
  private async forgottenEverywhere(
    connectionId: string,
    ghostId: string,
  ): Promise<SlotMoveNode[] | null> {
    try {
      const first = this.listersOf(ghostId, await this.readViews(connectionId, [ghostId]));
      if (first === null) return null;
      if (first.length > 0) return first;
      await this.sleep(NODE_FORGET_RECHECK_MS);
      return this.listersOf(ghostId, await this.readViews(connectionId, [ghostId]));
    } catch {
      return null;
    }
  }

  revert(): ActionDraft | null {
    return null;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    return (
      (existing.payload as NodeForgetPayload).ghostId ===
      (draft.payload as NodeForgetPayload).ghostId
    );
  }
}
