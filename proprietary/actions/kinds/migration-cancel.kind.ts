import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionNodeStatus,
  ActionResult,
  ActionSupportIssue,
  MigrationCancelPayload,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { atomicMigration } from '../../anomaly-detection/rebalance-planner';
import {
  describeSlotMigration,
  type SlotMigrationFinding,
} from '../../anomaly-detection/slot-migration-detector';
import type { RunReport } from '../../anomaly-detection/slot-rebalance-run';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { SlotMoveCall, SlotMoveNode, SlotMoveRead } from '../../placement/placement-runner';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import { judgeActionSupport, type SharedSupportFacts } from '../action-support';
import { parseSlotRanges, RefusedCommands, SupportCache } from './kind-support';

export const MIGRATION_CANCEL_FLAG = 'BETTERDB_SLOT_MIGRATION';
export const MIGRATION_CANCEL_COMMAND = 'CLUSTER CANCELSLOTMIGRATIONS';
export const MIGRATION_CANCEL_VERIFY_MS = 30_000;
export const MIGRATION_CANCEL_POLL_MS = 1_000;

export interface MigrationCancelClusterPort {
  stuckSlotMigrations(connectionId: string): SlotMigrationFinding[];
  isSlotMigrationStuck(connectionId: string, jobName: string): boolean | null;
  readSlotMoves(connectionId: string): Promise<SlotMoveRead>;
  cancelSlotMigrations(connectionId: string, source: SlotMoveNode): Promise<SlotMoveCall>;
  readPlacementPrimaries(connectionId: string): Promise<PlacementPrimaryRead[] | null>;
}

export interface ActionSupportSource {
  shared(
    connectionId: string,
    servers?: ReadonlyArray<Record<string, string | undefined> | undefined>,
  ): SharedSupportFacts;
  clusterEnabled(connectionId: string): boolean | null;
  flag(name: string): boolean;
}

export interface MigrationCancelDeps {
  cluster: MigrationCancelClusterPort;
  storage: Pick<StoragePort, 'listOpenPlacementActions'>;
  support: ActionSupportSource;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const CALL_STATUS: Record<SlotMoveCall['status'], ActionNodeStatus> = {
  sent: 'done',
  not_sent: 'not_sent',
  maybe_sent: 'maybe_sent',
  reply_error: 'failed',
};

const STOP_TAIL = / To stop it, run [\s\S]*$/;

function reasonOf(finding: SlotMigrationFinding): string {
  return describeSlotMigration(finding)
    .replace(/^WARNING: /, '')
    .replace(STOP_TAIL, '');
}

const STUCK_JOB_PREFIX = 'stuck:job:';

export function jobNameOf(finding: SlotMigrationFinding): string | null {
  if (finding.jobName) return finding.jobName;
  return finding.signature.startsWith(STUCK_JOB_PREFIX)
    ? finding.signature.slice(STUCK_JOB_PREFIX.length) || null
    : null;
}

// CLUSTER CANCELSLOTMIGRATIONS only stops the migrations a node is the source of. The node's
// own listing decides: a job it still lists as migrating runs, even when its target lists the
// import as finished or failed.
function exportsOf(report: RunReport, nodeId: string): Set<string> {
  const finished = new Set(report.finishedJobs);
  return new Set(
    report.jobViews.flatMap((view) =>
      view.jobName !== undefined &&
      view.sourceNodeId === nodeId &&
      view.state !== 'importing' &&
      (view.state === 'migrating' || !finished.has(view.jobName))
        ? [view.jobName]
        : [],
    ),
  );
}

function readCovers(report: RunReport, nodeId: string): boolean {
  return report.jobsReadNodeIds === undefined || report.jobsReadNodeIds.includes(nodeId);
}

function serverIssue(primaries: PlacementPrimaryRead[] | null): ActionSupportIssue | null {
  // A stuck migration often has a node that does not answer, so judge the primaries that did.
  const read = (primaries ?? []).filter((primary) => primary.server);
  if (read.length === 0) {
    return {
      reason: 'server_version',
      detail: 'The server versions of the primaries could not be read.',
    };
  }
  if (read.every((primary) => primary.server?.dbType === 'redis')) {
    return {
      reason: 'server_version',
      detail:
        'Redis slot migrations are cancelled with CLUSTER MIGRATION CANCEL, which BetterDB does not send.',
    };
  }
  const behind = read.filter(
    (primary) => primary.server?.dbType !== 'valkey' || atomicMigration(primary.server) !== true,
  );
  if (behind.length === 0) return null;
  return {
    reason: 'server_version',
    detail: `Cancelling a slot migration needs Valkey 9.0 or later on every primary: ${behind
      .map(
        (primary) => `${primary.address} runs ${primary.server?.dbType} ${primary.server?.version}`,
      )
      .join(', ')}.`,
  };
}

export class MigrationCancelKind implements ActionKindHandler {
  readonly kind = 'migration_cancel' as const;
  readonly label = 'Cancel a stuck slot migration';
  readonly description =
    'Sends CLUSTER CANCELSLOTMIGRATIONS to the source of an atomic slot migration that has stopped making progress.';
  readonly anonymousApprove = true;
  readonly modeCeiling = 'auto' as const;
  readonly gateChecks = { clusterState: false, allNodesReachable: false };

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: MigrationCancelDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
    this.refused = new RefusedCommands(this.now);
  }

  support(connectionId: string): Promise<ActionKindSupport> {
    return this.supportCache.read(connectionId, this.now(), () => this.judge(connectionId));
  }

  private async judge(connectionId: string): Promise<ActionKindSupport> {
    const { support, cluster } = this.deps;
    const issues: ActionSupportIssue[] = [];
    let servers: PlacementPrimaryRead[] | null = null;
    const shared = support.shared(connectionId);
    if (shared.connected) {
      if (support.clusterEnabled(connectionId) !== true) {
        issues.push({
          reason: 'not_cluster',
          detail: 'Slot migrations exist only in cluster mode.',
        });
      } else if (!shared.agent) {
        servers = await cluster.readPlacementPrimaries(connectionId).catch(() => null);
        const server = serverIssue(servers);
        if (server) issues.push(server);
      }
      const refused = this.refused.issueOf(connectionId);
      if (refused) issues.push(refused);
    }
    return judgeActionSupport(
      servers
        ? support.shared(
            connectionId,
            servers.map((each) => each.serverInfo),
          )
        : shared,
      {
        anonymousApprove: this.anonymousApprove,
        flag: {
          on: support.flag(MIGRATION_CANCEL_FLAG),
          name: MIGRATION_CANCEL_FLAG,
          detail: `Set ${MIGRATION_CANCEL_FLAG}=true to let BetterDB cancel slot migrations.`,
        },
        issues,
      },
    );
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const findings = this.deps.cluster
      .stuckSlotMigrations(connectionId)
      .filter((finding) => finding.atomic && !finding.importFailing && jobNameOf(finding));
    if (findings.length === 0) return [];
    const placements = await this.deps.storage.listOpenPlacementActions();
    const owned = new Set(placements.flatMap((placement) => placement.clusterNodes));
    const bySource = new Map<string, SlotMigrationFinding[]>();
    for (const finding of findings) {
      if (owned.has(finding.sourceNodeId)) continue;
      bySource.set(finding.sourceNodeId, [...(bySource.get(finding.sourceNodeId) ?? []), finding]);
    }
    return [...bySource.entries()].map(([sourceNodeId, group]) => {
      const jobNames = [...new Set(group.map((finding) => jobNameOf(finding) as string))].sort();
      const address = group[0].sourceAddress;
      const payload: MigrationCancelPayload = {
        sourceNodeId,
        sourceAddress: address,
        jobNames,
        slotRanges: group.flatMap((finding) => parseSlotRanges(finding.slots)),
      };
      return {
        findingKey: `stuck:${sourceNodeId}:${jobNames.join(',')}`,
        title: `Cancel the stuck slot migration on ${address}`,
        reason: reasonOf(group[0]),
        nodeIds: [sourceNodeId],
        commands: [{ nodeId: sourceNodeId, address, command: MIGRATION_CANCEL_COMMAND }],
        payload,
      };
    });
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    const payload = action.payload as MigrationCancelPayload;
    let report: RunReport;
    try {
      report = (await this.deps.cluster.readSlotMoves(action.connectionId)).report;
    } catch {
      return [
        {
          kind: 'unknown',
          nodeId: payload.sourceNodeId,
          detail: 'Could not read the slot migrations.',
        },
      ];
    }
    if (!readCovers(report, payload.sourceNodeId)) {
      return [
        {
          kind: 'unknown',
          nodeId: payload.sourceNodeId,
          detail: `Could not read the slot migrations on ${payload.sourceAddress}.`,
        },
      ];
    }
    const running = exportsOf(report, payload.sourceNodeId);
    if (!payload.jobNames.some((name) => running.has(name))) {
      return [{ kind: 'stale', detail: 'The stuck migration is no longer running.' }];
    }
    const moving = payload.jobNames.filter(
      (name) =>
        running.has(name) &&
        this.deps.cluster.isSlotMigrationStuck(action.connectionId, name) === false,
    );
    if (moving.length > 0) {
      return [
        {
          kind: 'stale',
          detail: `The migration ${moving.join(', ')} is making progress again.`,
        },
      ];
    }
    const unconfirmed = payload.jobNames.filter(
      (name) =>
        running.has(name) &&
        this.deps.cluster.isSlotMigrationStuck(action.connectionId, name) !== true,
    );
    if (unconfirmed.length > 0) {
      return [
        {
          kind: 'unknown',
          nodeId: payload.sourceNodeId,
          detail: `BetterDB has not confirmed yet that the migration ${unconfirmed.join(', ')} is still stuck.`,
        },
      ];
    }
    const others = [...running].filter((name) => !payload.jobNames.includes(name));
    if (others.length > 0) {
      return [
        {
          kind: 'other_jobs',
          nodeId: payload.sourceNodeId,
          detail: `CLUSTER CANCELSLOTMIGRATIONS stops every migration this node is the source of, and it is the source of ${others.length} other running migration(s).`,
        },
      ];
    }
    return [];
  }

  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as MigrationCancelPayload;
    try {
      const { report } = await this.deps.cluster.readSlotMoves(action.connectionId);
      if (!readCovers(report, payload.sourceNodeId)) return null;
      const running = exportsOf(report, payload.sourceNodeId);
      return !payload.jobNames.some((name) => running.has(name));
    } catch {
      return null;
    }
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as MigrationCancelPayload;
    const nodeResult = (status: ActionNodeStatus, message: string | null): ActionNodeResult => ({
      nodeId: payload.sourceNodeId,
      address: payload.sourceAddress,
      status,
      message,
      before: null,
      after: null,
      at: context.now(),
    });
    // The note goes first, so only the connection to the node lies between the last read and
    // the command: a migration that starts on the source in that moment cannot be seen.
    await context.note(nodeResult('maybe_sent', ACTION_SENDING_NOTE));
    let source: SlotMoveNode | undefined;
    let others: string[] = [];
    let running: string[] = [];
    let covered = false;
    try {
      const read = await this.deps.cluster.readSlotMoves(action.connectionId);
      source = read.nodes.find((node) => node.id === payload.sourceNodeId);
      covered = readCovers(read.report, payload.sourceNodeId);
      const exports = exportsOf(read.report, payload.sourceNodeId);
      others = [...exports].filter((name) => !payload.jobNames.includes(name));
      running = payload.jobNames.filter((name) => exports.has(name));
    } catch (err) {
      const result = nodeResult(
        'not_sent',
        `Could not read the cluster nodes (${err instanceof Error ? err.message : String(err)}); nothing was sent.`,
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    if (!source) {
      const result = nodeResult(
        'not_sent',
        'The source node is no longer in the cluster; nothing was sent.',
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    if (source && !covered) {
      const result = nodeResult(
        'not_sent',
        `Could not read the slot migrations on ${payload.sourceAddress} right before sending; nothing was sent.`,
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    if (others.length > 0) {
      const result = nodeResult(
        'not_sent',
        `This node became the source of ${others.length} other migration(s), and CLUSTER CANCELSLOTMIGRATIONS would stop them too; nothing was sent.`,
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    if (running.length === 0) {
      const result = nodeResult(
        'not_sent',
        'The stuck migration is no longer running; nothing was sent.',
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    const moving = running.filter(
      (name) => this.deps.cluster.isSlotMigrationStuck(action.connectionId, name) === false,
    );
    if (moving.length > 0) {
      const result = nodeResult(
        'not_sent',
        `The migration ${moving.join(', ')} is making progress again; nothing was sent.`,
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    // Only a job the detector positively holds as stuck is cancelled. After a restart it
    // knows nothing about the job for a moment, and that is not a reason to send.
    const unconfirmed = running.filter(
      (name) => this.deps.cluster.isSlotMigrationStuck(action.connectionId, name) !== true,
    );
    if (unconfirmed.length > 0) {
      const result = nodeResult(
        'not_sent',
        `BetterDB could not confirm that the migration ${unconfirmed.join(', ')} is still stuck; nothing was sent.`,
      );
      await context.note(result);
      return { nodes: [result], verified: false, warnings: [] };
    }
    const call = await this.deps.cluster.cancelSlotMigrations(action.connectionId, source);
    if (call.status === 'reply_error') {
      this.refused.note(action.connectionId, MIGRATION_CANCEL_COMMAND, call.message);
      this.supportCache.clear(action.connectionId);
    }
    const result = nodeResult(CALL_STATUS[call.status], 'message' in call ? call.message : null);
    await context.note(result);
    if (result.status !== 'done' && result.status !== 'maybe_sent') {
      return { nodes: [result], verified: false, warnings: [] };
    }
    const stopped = await this.waitForStop(action.connectionId, payload);
    return {
      nodes: [result],
      verified: stopped === true,
      warnings: stopped === null ? ['Could not confirm the migration stopped.'] : [],
    };
  }

  private async waitForStop(
    connectionId: string,
    payload: MigrationCancelPayload,
  ): Promise<boolean | null> {
    let seen: boolean | null = null;
    const deadline = this.now() + MIGRATION_CANCEL_VERIFY_MS;
    for (
      let waited = 0;
      waited < MIGRATION_CANCEL_VERIFY_MS && this.now() < deadline;
      waited += MIGRATION_CANCEL_POLL_MS
    ) {
      await this.sleep(MIGRATION_CANCEL_POLL_MS);
      try {
        const { report } = await this.deps.cluster.readSlotMoves(connectionId);
        if (!readCovers(report, payload.sourceNodeId)) continue;
        const running = exportsOf(report, payload.sourceNodeId);
        if (!payload.jobNames.some((name) => running.has(name))) return true;
        seen = false;
      } catch {
        continue;
      }
    }
    return seen;
  }

  revert(): ActionDraft | null {
    return null;
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    const old = existing.payload as MigrationCancelPayload;
    const next = draft.payload as MigrationCancelPayload;
    return (
      old.sourceNodeId === next.sourceNodeId &&
      old.jobNames.some((name) => next.jobNames.includes(name))
    );
  }
}
