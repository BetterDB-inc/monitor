import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionNodeResult,
  ActionListParams,
  ActionNodeStatus,
  ActionPage,
  ActionResult,
  ActionSupportIssue,
  BgsaveRetryPayload,
} from '@betterdb/shared';
import { BGSAVE_STILL_SAVING } from '@betterdb/shared';
import type { FailedSnapshotHeld, NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import { judgeActionSupport } from '../action-support';
import type { ActionDraft, ActionKindHandler, ActionRunContext } from '../action-kind';
import { ACTION_SENDING_NOTE } from '../action-kind';
import type { ActionSupportSource } from './migration-cancel.kind';
import { RefusedCommands, SupportCache } from './kind-support';

export const PERSISTENCE_ACTIONS_FLAG = 'BETTERDB_PERSISTENCE_ACTIONS';
export const BGSAVE_RETRY_COMMAND = 'BGSAVE';
// A failed snapshot is first retried once it has been read for this long.
export const BGSAVE_RETRY_FIRST_MS = 2 * 60_000;
// After the nth try that failed, the next waits the nth of these, the last one from then on.
export const BGSAVE_RETRY_BACKOFF_MS = [5, 10, 20, 40, 60].map((minutes) => minutes * 60_000);
// A save point due within this long is left to the server, which retries by itself then.
export const BGSAVE_RETRY_DUE_SOON_SEC = 60;
// After BGSAVE, how long the run reads the node for the snapshot to end, and how often. The
// runner runs one action at a time, so a longer snapshot is left to run on its own: the next
// pass of the proposer reads how it ended.
export const BGSAVE_RETRY_WATCH_MS = 2 * 60_000;
export const BGSAVE_RETRY_WATCH_EVERY_MS = 5_000;
// While the snapshot runs, the run notes its progress this often, so it is not taken for a
// run a restart stopped.
export const BGSAVE_RETRY_NOTE_EVERY_MS = 30_000;
// The warning of a run whose last read of the watch failed: the server may have died.
export const BGSAVE_LAST_READ_FAILED = 'BetterDB could not read the node at the end of the watch.';
// Added to a proposal for a node whose fork memory check may read lower than it is.
export const BGSAVE_FORK_CHECK_ON_HOST_NOTE =
  "The fork memory check of this node is judged against the host's memory, and its maxmemory is a small part of that, which suggests a container with a lower limit. If so, the check reads lower than it is, and nothing here says whether this snapshot fits: check that the container has room for it under its limit before you approve.";

export interface BgsaveRetryClusterPort {
  failedSnapshots(connectionId: string): FailedSnapshotHeld[];
  // The fork memory check of the node at the address is at CRITICAL, for a node read.
  forkRiskCritical(connectionId: string, nodeAddr: string): boolean;
  // That check is judged against the host's RAM while the node's maxmemory suggests a
  // container with a lower limit: a guess, so it is said in the proposal and holds nothing.
  forkRiskOnSharedHost?(connectionId: string, nodeAddr: string): boolean;
  // With `runId`, the command goes out only on a socket whose INFO server shows that run_id.
  callNode(
    connectionId: string,
    node: SlotMoveNode,
    args: readonly string[],
    runId?: string,
  ): Promise<NodeCommandCall>;
}

export interface BgsaveRetrySupportSource extends ActionSupportSource {
  // What the connection points at, from its capabilities; null before the first connect.
  serverMode(connectionId: string): 'cluster' | 'standalone' | 'sentinel' | 'proxy' | null;
  connectionOf(connectionId: string): { host: string; port: number };
}

export interface BgsaveRetryStorage {
  listActions(connectionId: string, params: ActionListParams): Promise<ActionPage>;
}

export interface BgsaveRetryDeps {
  cluster: BgsaveRetryClusterPort;
  support: BgsaveRetrySupportSource;
  storage: BgsaveRetryStorage;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

// INFO as a record of its fields; null when the reply is not text.
const infoOf = (reply: unknown): Record<string, string> | null => {
  if (typeof reply !== 'string') return null;
  const fields: Record<string, string> = {};
  for (const line of reply.split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0 && !line.startsWith('#')) fields[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return fields;
};

// The value of a CONFIG GET <name> reply, or null.
const configValue = (reply: unknown, name: string): string | null => {
  if (!Array.isArray(reply)) return null;
  for (let i = 0; i + 1 < reply.length; i += 2) {
    if (String(reply[i]).toLowerCase() === name) return String(reply[i + 1]);
  }
  return null;
};

// The save points of a `save` value: seconds and changes, in pairs.
export function savePointsOf(value: string): { seconds: number; changes: number }[] {
  const numbers = value.trim().split(/\s+/).filter(Boolean).map(Number);
  const points: { seconds: number; changes: number }[] = [];
  for (let i = 0; i + 1 < numbers.length; i += 2) {
    if (Number.isFinite(numbers[i]) && Number.isFinite(numbers[i + 1])) {
      points.push({ seconds: numbers[i], changes: numbers[i + 1] });
    }
  }
  return points;
}

// The save point the server will try on its own within `soonSec`, or null. The server tries
// one once `changes` writes are pending and `seconds` have passed since the last snapshot that
// succeeded; writes refused for the failed one are not counted.
export function savePointDue(
  points: readonly { seconds: number; changes: number }[],
  pending: number,
  sinceLastSaveSec: number,
  soonSec: number = BGSAVE_RETRY_DUE_SOON_SEC,
): { seconds: number; changes: number } | null {
  return (
    points.find(
      (point) => pending >= point.changes && sinceLastSaveSec >= point.seconds - soonSec,
    ) ?? null
  );
}

// How long the next try waits after `tries` tries that failed.
export function bgsaveRetryWait(tries: number): number {
  if (tries <= 0) return BGSAVE_RETRY_FIRST_MS;
  return BGSAVE_RETRY_BACKOFF_MS[Math.min(tries, BGSAVE_RETRY_BACKOFF_MS.length) - 1];
}

const minutesText = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
};

// INFO reports whole seconds, so 0 is a snapshot that took less than one.
const durationText = (seconds: number) =>
  seconds < 1
    ? 'under a second'
    : seconds < 120
      ? `${Math.round(seconds)} s`
      : `${Math.round(seconds / 60)} minutes`;

const timeText = (unixSec: number) => new Date(unixSec * 1000).toISOString();

// A node at an address, as the node reads dial it.
const nodeAt = (address: string): SlotMoveNode => ({
  id: address,
  role: 'master',
  state: 'healthy',
  slots: [],
  address,
});

interface SnapshotRead {
  runId: string;
  role: string;
  // The replicas a primary lists in INFO replication, as ip:port.
  replicas: string[];
  // On a replica: the primary it follows, as host:port, and whether its link to it is up.
  follows: string | null;
  linkUp: boolean;
  // It loads its dataset after a restart: a primary lists no replica until it is done.
  loading: boolean;
  status: string;
  inProgress: boolean;
  // An RDB child runs: inProgress without an AOF rewrite.
  rdbSaving: boolean;
  clusterEnabled: boolean;
  lastSaveAt: number;
  pending: number;
  lastSaveDurationSec: number;
  // The server's clock, in seconds; ours when it does not report it.
  serverNow: number;
}

type RetryJudgement =
  | {
      ok: true;
      read: SnapshotRead;
      // Null when CONFIG GET could not be read: the writes are taken as refused, and when
      // the server retries by itself is not known.
      savePoints: { seconds: number; changes: number }[] | null;
      // The node's cluster node id, which locks and slot moves go by; its address when
      // standalone.
      nodeId: string;
    }
  // `replicas`: the replicas of a primary held back for them, which are retried first.
  | { ok: false; blocker: ActionBlocker; replicas?: string[] };

const blocked = (kind: ActionBlocker['kind'], detail: string): RetryJudgement => ({
  ok: false,
  blocker: { kind, detail },
});

// The replicas of an INFO replication reply: slaveN:ip=…,port=…,state=…
const replicasOf = (info: Record<string, string>): string[] =>
  Object.entries(info)
    .filter(([field]) => /^slave\d+$/.test(field))
    .flatMap(([, value]) => {
      const parts = new Map(
        value.split(',').map((part) => part.split('=') as [string, string | undefined]),
      );
      const ip = parts.get('ip');
      const port = parts.get('port');
      return ip && port ? [`${ip}:${port}`] : [];
    });

export class BgsaveRetryKind implements ActionKindHandler {
  readonly kind = 'bgsave_retry' as const;
  readonly label = 'Retry a failed snapshot';
  readonly description =
    "Sends BGSAVE to a primary that refuses writes with MISCONF because its last snapshot failed, so that writes are accepted again once the snapshot succeeds; first to each replica of it whose snapshot failed too, which would stop on the primary's next write.";
  readonly anonymousApprove = false;
  readonly modeCeiling = 'auto' as const;
  // The node's cluster can be fine, and a standalone node has none; the node must answer,
  // which the checks require.
  readonly gateChecks = { clusterState: false, allNodesReachable: false };

  private readonly refused: RefusedCommands;
  private readonly supportCache = new SupportCache<ActionKindSupport>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: BgsaveRetryDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.refused = new RefusedCommands(this.now);
  }

  support(connectionId: string): Promise<ActionKindSupport> {
    return this.supportCache.read(connectionId, this.now(), async () => {
      const { support } = this.deps;
      const shared = support.shared(connectionId);
      const issues: ActionSupportIssue[] = [];
      // A managed service on a private address is known only from INFO server.
      let server: Record<string, string> | null | undefined;
      if (shared.connected) {
        if (shared.agent) {
          issues.push({
            reason: 'needs_node_access',
            detail:
              'This kind reads INFO and CONFIG GET on the node to find what to propose, which a read-only agent cannot do.',
          });
        }
        const mode = support.serverMode(connectionId);
        if (mode === 'sentinel' || mode === 'proxy') {
          issues.push({
            reason: 'not_cluster',
            detail: `This connection points at ${mode === 'sentinel' ? 'a Sentinel' : 'valkey-proxy'}, which takes no snapshots; BetterDB retries them on the connections of the data nodes.`,
          });
        } else if (!shared.agent) {
          const { host, port } = support.connectionOf(connectionId);
          const call = await this.deps.cluster
            .callNode(connectionId, nodeAt(`${host}:${port}`), ['INFO', 'server'])
            .catch(() => null);
          server = call?.status === 'replied' ? infoOf(call.reply) : null;
          if (server === null) {
            // Without it a managed service on a private address cannot be ruled out.
            issues.push({
              reason: 'server_version',
              detail: 'The server version of the node could not be read.',
            });
          }
        }
        const refused = this.refused.issueOf(connectionId);
        if (refused) issues.push(refused);
      }
      return judgeActionSupport(support.shared(connectionId, server ? [server] : []), {
        anonymousApprove: false,
        flag: {
          on: support.flag(PERSISTENCE_ACTIONS_FLAG),
          name: PERSISTENCE_ACTIONS_FLAG,
          detail: `Set ${PERSISTENCE_ACTIONS_FLAG}=true to let BetterDB retry a failed snapshot.`,
        },
        issues,
      });
    });
  }

  // A command to a node; a refusal is kept as an ACL issue.
  private async call(
    connectionId: string,
    address: string,
    args: readonly string[],
    runId?: string,
  ): Promise<NodeCommandCall> {
    const call = await this.deps.cluster.callNode(connectionId, nodeAt(address), args, runId);
    if (call.status === 'reply_error') {
      this.refused.note(
        connectionId,
        args[0] === 'CONFIG' ? args.slice(0, 2).join(' ') : args[0],
        call.message,
      );
      this.supportCache.clear(connectionId);
    }
    return call;
  }

  // INFO on the node, the sections the checks need.
  private async readSnapshot(
    connectionId: string,
    address: string,
  ): Promise<{ read: SnapshotRead; role: string } | { problem: string }> {
    const call = await this.call(connectionId, address, ['INFO']);
    const info = call.status === 'replied' ? infoOf(call.reply) : null;
    if (!info) {
      return {
        problem: `Could not read INFO on ${address}${'message' in call ? ` (${call.message})` : ''}.`,
      };
    }
    const number = (field: string) => {
      const value = Number(info[field]);
      return Number.isFinite(value) ? value : null;
    };
    const serverUsec = number('server_time_usec');
    const lastSaveAt = number('rdb_last_save_time');
    if (!info.run_id || !info.rdb_last_bgsave_status || lastSaveAt === null) {
      return { problem: `INFO on ${address} does not report its snapshots.` };
    }
    return {
      role: info.role ?? '',
      read: {
        runId: info.run_id,
        role: info.role ?? '',
        replicas: replicasOf(info),
        follows:
          info.master_host && info.master_port ? `${info.master_host}:${info.master_port}` : null,
        linkUp: info.master_link_status === 'up',
        loading: info.loading === '1',
        status: info.rdb_last_bgsave_status,
        inProgress: info.rdb_bgsave_in_progress === '1' || info.aof_rewrite_in_progress === '1',
        rdbSaving: info.rdb_bgsave_in_progress === '1',
        clusterEnabled: info.cluster_enabled === '1',
        lastSaveAt,
        pending: number('rdb_changes_since_last_save') ?? 0,
        lastSaveDurationSec: Math.max(0, number('rdb_last_bgsave_time_sec') ?? 0),
        serverNow: serverUsec !== null ? serverUsec / 1e6 : this.now() / 1000,
      },
    };
  }

  // The settings that decide whether a failed snapshot refuses writes, and on a replica whether
  // it crashes on its primary's next write. Null for each one that could not be read.
  private async readSettings(
    connectionId: string,
    address: string,
    replica: boolean,
  ): Promise<{ stopWrites: string | null; save: string | null; ignoreErrors: string | null }> {
    // Not through call(): a refused CONFIG GET only leaves the setting unknown, which the
    // checks allow for, and must not hold the kind at Observe.
    const get = async (name: string) => {
      const call = await this.deps.cluster.callNode(connectionId, nodeAt(address), [
        'CONFIG',
        'GET',
        name,
      ]);
      return call.status === 'replied' ? configValue(call.reply, name) : null;
    };
    return {
      stopWrites: await get('stop-writes-on-bgsave-error'),
      save: await get('save'),
      ignoreErrors: replica ? await get('replica-ignore-disk-write-errors') : null,
    };
  }

  // Why the replica's failed snapshot is harmless, or null when it crashes the replica on its
  // primary's next write: with stop-writes-on-bgsave-error and save points set, Valkey and Redis
  // stop a replica that cannot persist the writes it applies, unless
  // replica-ignore-disk-write-errors is yes. Unknown settings count as the defaults.
  private static harmless(settings: {
    stopWrites: string | null;
    save: string | null;
    ignoreErrors: string | null;
  }): string | null {
    if (settings.stopWrites === 'no') return 'stop-writes-on-bgsave-error is no';
    if (settings.save !== null && savePointsOf(settings.save).length === 0) {
      return 'it has no save points';
    }
    if (settings.ignoreErrors === 'yes') return 'replica-ignore-disk-write-errors is yes';
    return null;
  }

  // The replicas of a primary that would crash on its next write, or why that is not known.
  private async crashingReplicas(
    connectionId: string,
    replicas: readonly string[],
  ): Promise<string[] | { problem: string }> {
    const crashing: string[] = [];
    for (const address of replicas) {
      const read = await this.readSnapshot(connectionId, address);
      if ('problem' in read) return read;
      if (read.read.status !== 'err') continue;
      const settings = await this.readSettings(connectionId, address, true);
      if (BgsaveRetryKind.harmless(settings) === null) crashing.push(address);
    }
    return crashing;
  }

  // Whether the node still has a failed snapshot that refuses writes, or on a replica of
  // `primary` that would crash it, and may be sent BGSAVE now, on fresh reads. `runId` is the
  // node judged before: another one at the address is not it.
  private async judge(
    connectionId: string,
    address: string,
    expected: { runId?: string; primary?: string } = {},
  ): Promise<RetryJudgement> {
    const read = await this.readSnapshot(connectionId, address);
    if ('problem' in read) return blocked('unknown', read.problem);
    const { read: node, role } = read;
    const replica = expected.primary !== undefined;
    if (expected.runId !== undefined && node.runId !== expected.runId) {
      return blocked('stale', `${address} restarted, or another node answers there now.`);
    }
    if (role !== (replica ? 'slave' : 'master')) {
      return blocked('stale', `${address} is not a ${replica ? 'replica' : 'primary'} now.`);
    }
    if (node.status !== 'err') {
      return blocked('stale', `The last snapshot on ${address} succeeded.`);
    }
    if (node.inProgress) {
      return blocked('unknown', `A snapshot or an AOF rewrite is running on ${address}.`);
    }
    const settings = await this.readSettings(connectionId, address, replica);
    if (replica) {
      const harmless = BgsaveRetryKind.harmless(settings);
      if (harmless) {
        return blocked('stale', `${address} does not stop on its primary's writes: ${harmless}.`);
      }
    } else if (settings.stopWrites === 'no') {
      return blocked(
        'stale',
        `${address} accepts writes: stop-writes-on-bgsave-error is no, so the failed snapshot does not refuse them.`,
      );
    }
    const savePoints = settings.save === null ? null : savePointsOf(settings.save);
    if (!replica && savePoints?.length === 0) {
      return blocked(
        'stale',
        `${address} accepts writes: it has no save points, so the failed snapshot does not refuse them.`,
      );
    }
    if (savePoints) {
      const due = savePointDue(savePoints, node.pending, node.serverNow - node.lastSaveAt);
      if (due) {
        return blocked(
          'unknown',
          `${address} tries a snapshot by itself within a minute (save point ${due.seconds} ${due.changes}).`,
        );
      }
    }
    if (this.deps.cluster.forkRiskCritical(connectionId, address)) {
      return blocked(
        'unknown',
        `The fork memory check of ${address} is at CRITICAL: a snapshot may get the server killed.`,
      );
    }
    if (!replica) {
      // Writes accepted again reach the replicas: one that cannot persist them stops.
      const crashing = await this.crashingReplicas(connectionId, node.replicas);
      if ('problem' in crashing) return blocked('unknown', crashing.problem);
      if (crashing.length > 0) {
        return {
          ok: false,
          blocker: {
            kind: 'unknown',
            detail: `The last snapshot on ${crashing.join(', ')}, a replica of ${address}, failed too: it would stop on the first write ${address} accepts again (Valkey and Redis stop a replica that cannot persist the writes it applies). BetterDB retries the replica's snapshot first.`,
          },
          replicas: crashing,
        };
      }
    }
    let nodeId = address;
    if (node.clusterEnabled) {
      // On a socket that shows the run_id just read: behind a VIP another socket may reach
      // another node.
      const myId = await this.call(connectionId, address, ['CLUSTER', 'MYID'], node.runId);
      if (myId.status !== 'replied' || typeof myId.reply !== 'string' || !myId.reply) {
        return blocked('unknown', `Could not read CLUSTER MYID on ${address}.`);
      }
      nodeId = myId.reply;
    }
    return { ok: true, read: node, savePoints, nodeId };
  }

  // Tries since the node's last snapshot that succeeded that sent BGSAVE, and when the last
  // one ended. A try that sent nothing does not count.
  private async triesOf(
    connectionId: string,
    address: string,
    read: SnapshotRead,
  ): Promise<{ tries: number; lastEndedAt: number | null }> {
    const { items } = await this.deps.storage.listActions(connectionId, {
      kinds: [this.kind],
      states: ['succeeded', 'failed'],
      limit: 50,
    });
    const tries = items.filter((action) => {
      const payload = action.payload as BgsaveRetryPayload;
      return (
        payload.address === address &&
        payload.runId === read.runId &&
        payload.lastSaveAt === read.lastSaveAt &&
        (action.result?.nodes ?? []).some((node) => node.status !== 'not_sent')
      );
    });
    // A try that left its snapshot running ended when the snapshot did: the read says how long
    // the last one took, set whether it succeeded or failed, and judge() reads no child running.
    const ends = tries.map((action) => {
      const ended = action.endedAt ?? action.createdAt;
      const left = (action.result?.nodes ?? []).some((node) =>
        node.message?.startsWith(BGSAVE_STILL_SAVING),
      );
      return left
        ? Math.max(ended, (action.startedAt ?? action.createdAt) + read.lastSaveDurationSec * 1000)
        : ended;
    });
    return { tries: tries.length, lastEndedAt: ends.length > 0 ? Math.max(...ends) : null };
  }

  async discover(connectionId: string): Promise<ActionDraft[]> {
    const now = this.now();
    const seen = new Set<string>();
    const drafts: ActionDraft[] = [];
    for (const finding of this.deps.cluster.failedSnapshots(connectionId)) {
      if (seen.has(finding.nodeAddr)) continue;
      seen.add(finding.nodeAddr);
      if (now - finding.since < BGSAVE_RETRY_FIRST_MS) continue;
      const judged = await this.judge(connectionId, finding.nodeAddr);
      if (judged.ok) {
        const draft = await this.draftAfterWait(connectionId, finding, judged, finding.nodeAddr);
        if (draft) drafts.push(draft);
        continue;
      }
      // The primary waits for its replicas that would stop: their snapshots go first.
      for (const replica of judged.replicas ?? []) {
        if (seen.has(replica)) continue;
        seen.add(replica);
        const judgedReplica = await this.judge(connectionId, replica, {
          primary: finding.nodeAddr,
        });
        if (!judgedReplica.ok) continue;
        const draft = await this.draftAfterWait(
          connectionId,
          finding,
          judgedReplica,
          replica,
          finding.nodeAddr,
        );
        if (draft) drafts.push(draft);
      }
    }
    return drafts;
  }

  // The draft for the node, or null while the wait after its last try lasts.
  private async draftAfterWait(
    connectionId: string,
    finding: FailedSnapshotHeld,
    judged: Extract<RetryJudgement, { ok: true }>,
    address: string,
    primary?: string,
  ): Promise<ActionDraft | null> {
    const { tries, lastEndedAt } = await this.triesOf(connectionId, address, judged.read);
    if (lastEndedAt !== null && this.now() - lastEndedAt < bgsaveRetryWait(tries)) return null;
    return primary === undefined
      ? this.draftOf(connectionId, finding, judged, tries + 1)
      : this.replicaDraftOf(connectionId, finding, judged, tries + 1, address, primary);
  }

  // Said when the fork memory check may read lower than it is; see forkRiskOnSharedHost.
  private sharedHostNote(connectionId: string, address: string): string {
    return this.deps.cluster.forkRiskOnSharedHost?.(connectionId, address)
      ? ` ${BGSAVE_FORK_CHECK_ON_HOST_NOTE}`
      : '';
  }

  private draftOf(
    connectionId: string,
    finding: FailedSnapshotHeld,
    judged: Extract<RetryJudgement, { ok: true }>,
    attempt: number,
  ): ActionDraft {
    const { read, savePoints } = judged;
    const address = finding.nodeAddr;
    const payload: BgsaveRetryPayload = {
      address,
      runId: read.runId,
      since: finding.since,
      lastSaveAt: read.lastSaveAt,
      attempt,
    };
    const sinceSave = read.serverNow - read.lastSaveAt;
    // When the server would try by itself: the first save point it can reach. One that needs
    // more writes than are pending never comes, as the writes are refused.
    const reachable = (savePoints ?? []).filter((point) => read.pending >= point.changes);
    const own =
      savePoints === null
        ? 'BetterDB could not read its save points, so when it would try again by itself is not known. '
        : reachable.length === 0
          ? `It tries again by itself only when a save point is due, and none can be: each needs more writes than the ${read.pending} pending, and writes are refused. `
          : `It tries again by itself only when a save point is due, in about ${durationText(Math.max(0, Math.min(...reachable.map((point) => point.seconds)) - sinceSave))}. `;
    return {
      findingKey: `bgsave:${address}:${read.runId}:${read.lastSaveAt}:${attempt}`,
      title: `Retry the snapshot on ${address}`,
      reason:
        `The last snapshot on ${address} failed, and it has refused writes with MISCONF since BetterDB first read it at ${new Date(finding.since).toISOString()}. ` +
        `Its last snapshot that succeeded was at ${timeText(read.lastSaveAt)}. ` +
        own +
        'BGSAVE starts one now: the server forks and writes the snapshot in the background' +
        (read.lastSaveDurationSec > 0
          ? `, which took ${durationText(read.lastSaveDurationSec)} last time`
          : '') +
        '. If it succeeds, writes are accepted at once. If the disk still fails, it fails as before and nothing else changes' +
        (attempt > 1 ? `; this is try ${attempt} since the last good snapshot` : '') +
        '.' +
        this.sharedHostNote(connectionId, address),
      nodeIds: [judged.nodeId],
      commands: [{ nodeId: judged.nodeId, address, command: BGSAVE_RETRY_COMMAND }],
      payload,
    };
  }

  private replicaDraftOf(
    connectionId: string,
    finding: FailedSnapshotHeld,
    judged: Extract<RetryJudgement, { ok: true }>,
    attempt: number,
    address: string,
    primary: string,
  ): ActionDraft {
    const { read } = judged;
    const payload: BgsaveRetryPayload = {
      address,
      runId: read.runId,
      since: finding.since,
      lastSaveAt: read.lastSaveAt,
      attempt,
      primaryAddress: primary,
      ...(read.follows !== null && { follows: read.follows }),
    };
    return {
      // With the primary: once the replica follows another whose snapshot failed too, the open
      // proposal names the old one and has to be replaced.
      findingKey: `bgsave:${address}:${read.runId}:${read.lastSaveAt}:${attempt}:${primary}`,
      title: `Retry the snapshot on ${address}, a replica of ${primary}`,
      reason:
        `${primary} has refused writes with MISCONF since BetterDB first read it at ${new Date(finding.since).toISOString()}, because its last snapshot failed. ` +
        `The last snapshot on its replica ${address} failed too, last succeeding at ${timeText(read.lastSaveAt)}. ` +
        `Once ${primary} accepts writes again, ${address} stops on the first one it applies: Valkey and Redis stop a replica that cannot persist its primary's writes (unless replica-ignore-disk-write-errors is yes). ` +
        `So BetterDB retries the snapshot of ${address} first, and of ${primary} once no replica of it would stop. ` +
        'BGSAVE starts one now: the server forks and writes the snapshot in the background' +
        (read.lastSaveDurationSec > 0
          ? `, which took ${durationText(read.lastSaveDurationSec)} last time`
          : '') +
        '. If the disk still fails, it fails as before and nothing else changes' +
        (attempt > 1 ? `; this is try ${attempt} since the last good snapshot` : '') +
        '.' +
        this.sharedHostNote(connectionId, address),
      nodeIds: [judged.nodeId],
      commands: [{ nodeId: judged.nodeId, address, command: BGSAVE_RETRY_COMMAND }],
      payload,
    };
  }

  // Why a proposal for the replica at `address` of the primary at `primaryAddress` does not
  // hold now, or null while that primary lists the replica, as when it was proposed: the
  // replica's own master_host may be another name for the same node.
  private async movedFrom(
    connectionId: string,
    address: string,
    primaryAddress: string,
    followed: string | undefined,
    replica: SnapshotRead,
  ): Promise<RetryJudgement | null> {
    const primary = await this.readSnapshot(connectionId, primaryAddress);
    if ('problem' in primary) {
      // A primary that cannot be read is the usual one after a failover, and would hold the
      // proposal until it expires: a replica whose link is up to another address than when it
      // was proposed follows another node.
      if (
        replica.linkUp &&
        replica.follows !== null &&
        followed !== undefined &&
        replica.follows !== followed
      ) {
        return blocked(
          'stale',
          `${address} follows ${replica.follows} now, and ${primaryAddress} cannot be read.`,
        );
      }
      return blocked('unknown', primary.problem);
    }
    if (primary.role !== 'master') {
      return blocked('stale', `${address} is not a replica of ${primaryAddress} now.`);
    }
    if (primary.read.replicas.includes(address)) return null;
    // Not listed is not moved: a primary lists no replica while it loads after a restart, and
    // none whose link is down for a moment. A replica with its link up to this primary would
    // be listed, so only then has it moved.
    if (primary.read.loading) {
      return blocked(
        'unknown',
        `${primaryAddress} is loading its dataset and lists no replica yet.`,
      );
    }
    // The link can stay down for as long as the primary's own snapshot fails: it answers the
    // replica's PING with MISCONF. The address the replica follows then says whether it moved.
    if (!replica.linkUp) {
      if (replica.follows === null || followed === undefined) {
        return blocked(
          'unknown',
          `${primaryAddress} does not list ${address}, whose link to its primary is down.`,
        );
      }
      if (replica.follows === followed) return null;
      return blocked('stale', `${address} follows ${replica.follows} now.`);
    }
    return blocked('stale', `${address} is not a replica of ${primaryAddress} now.`);
  }

  private async judgeNow(action: Action): Promise<RetryJudgement> {
    const payload = action.payload as BgsaveRetryPayload;
    const judged = await this.judge(action.connectionId, payload.address, {
      runId: payload.runId,
      primary: payload.primaryAddress,
    });
    if (judged.ok && action.nodeIds[0] !== undefined && judged.nodeId !== action.nodeIds[0]) {
      return blocked('stale', `${payload.address} is another cluster node now.`);
    }
    if (judged.ok && payload.primaryAddress !== undefined) {
      const moved = await this.movedFrom(
        action.connectionId,
        payload.address,
        payload.primaryAddress,
        payload.follows,
        judged.read,
      );
      if (moved) return moved;
    }
    if (judged.ok && judged.read.lastSaveAt !== payload.lastSaveAt) {
      return blocked(
        'stale',
        `A snapshot on ${payload.address} succeeded since this was proposed.`,
      );
    }
    return judged;
  }

  async validate(action: Action): Promise<ActionBlocker[]> {
    let judged: RetryJudgement;
    try {
      judged = await this.judgeNow(action);
    } catch {
      return [{ kind: 'unknown', detail: 'Could not read the node.' }];
    }
    return judged.ok ? [] : [judged.blocker];
  }

  // After an interrupted run: a snapshot succeeded since the one the action was proposed for.
  async inPlace(action: Action): Promise<boolean | null> {
    const payload = action.payload as BgsaveRetryPayload;
    try {
      const read = await this.readSnapshot(action.connectionId, payload.address);
      if ('problem' in read || read.read.runId !== payload.runId) return null;
      return read.read.status === 'ok' && read.read.lastSaveAt > payload.lastSaveAt;
    } catch {
      return null;
    }
  }

  async execute(action: Action, context: ActionRunContext): Promise<ActionResult> {
    const payload = action.payload as BgsaveRetryPayload;
    const { address } = payload;
    const results: ActionNodeResult[] = [];
    const replica = payload.primaryAddress !== undefined;
    const before = replica ? 'last snapshot failed' : 'last snapshot failed, writes refused';
    const record = async (
      status: ActionNodeStatus,
      message: string | null,
      after: string | null,
    ) => {
      const result: ActionNodeResult = {
        nodeId: address,
        address,
        status,
        message,
        before,
        after,
        at: context.now(),
      };
      results.splice(0, results.length, result);
      await context.note(result);
    };
    const ended = (verified: boolean, warnings: string[] = []): ActionResult => ({
      nodes: results,
      verified,
      warnings,
    });

    let judged: RetryJudgement;
    try {
      judged = await this.judgeNow(action);
    } catch (err) {
      await record(
        'not_sent',
        `Could not read ${address} (${err instanceof Error ? err.message : String(err)}); nothing was sent.`,
        null,
      );
      return ended(false);
    }
    if (!judged.ok) {
      await record('not_sent', `${judged.blocker.detail} Nothing was sent.`, null);
      return ended(false);
    }

    await record('maybe_sent', ACTION_SENDING_NOTE, null);
    // On the socket of the node judged: behind a VIP another socket may reach another node.
    const call = await this.call(
      action.connectionId,
      address,
      [BGSAVE_RETRY_COMMAND],
      judged.read.runId,
    );
    if (call.status === 'reply_error') {
      // A child that started since the check: the server refused, so nothing was sent.
      if (/another child process|already in progress/i.test(call.message)) {
        await record('not_sent', `${call.message} BGSAVE did not start.`, before);
        return ended(false);
      }
      await record('failed', call.message, before);
      return ended(false);
    }
    if (call.status === 'not_sent') {
      await record('not_sent', call.message, null);
      return ended(false);
    }
    // Sent: an answer, or none in time, after which the snapshot may still have started.
    const startedAt = this.now();
    const watchMs = BGSAVE_RETRY_WATCH_MS;
    // The server answered that the snapshot started, or a read showed it running.
    let saving = call.status === 'replied';
    await record(
      'done',
      call.status === 'replied'
        ? 'BGSAVE started; waiting for the snapshot to end.'
        : `${call.message}. Waiting for the snapshot to end.`,
      null,
    );
    let notedAt = startedAt;
    let unread: string | null = null;
    let stopped = false;
    for (;;) {
      await this.sleep(BGSAVE_RETRY_WATCH_EVERY_MS);
      const elapsed = this.now() - startedAt;
      const read = await this.readSnapshot(action.connectionId, address).catch((err: unknown) => ({
        problem: err instanceof Error ? err.message : String(err),
      }));
      if ('problem' in read) {
        unread = read.problem;
      } else if (read.read.runId !== payload.runId) {
        await record('done', `${address} restarted while the snapshot ran.`, null);
        return ended(false, [
          `${address} restarted; BetterDB could not tell whether the snapshot succeeded.`,
        ]);
      } else if (!read.read.inProgress) {
        if (read.read.status === 'ok' && read.read.lastSaveAt > payload.lastSaveAt) {
          await record(
            'done',
            replica
              ? `Snapshot saved in ${durationText(read.read.lastSaveDurationSec)}; it can apply the writes of ${payload.primaryAddress} again.`
              : `Snapshot saved in ${durationText(read.read.lastSaveDurationSec)}; writes are accepted again.`,
            replica ? 'snapshot saved' : 'snapshot saved, writes accepted',
          );
          return ended(true);
        }
        if (read.read.status === 'err') {
          await record(
            'failed',
            `The snapshot failed again; check the node's log and its disk. BetterDB tries again in ${minutesText(bgsaveRetryWait(payload.attempt))} at the earliest.`,
            before,
          );
          return ended(false);
        }
        unread = null;
      } else {
        unread = null;
        if (read.read.rdbSaving) saving = true;
      }
      // A stopping API ends the watch as its time running out does: the snapshot goes on, and
      // the next check after the restart reads how it ended.
      stopped = context.stopping?.() === true;
      if (elapsed >= watchMs || stopped) break;
      if (this.now() - notedAt >= BGSAVE_RETRY_NOTE_EVERY_MS) {
        notedAt = this.now();
        await record(
          'done',
          `BGSAVE sent; still saving after ${durationText(elapsed / 1000)}.`,
          null,
        );
      }
    }
    const watched = this.now() - startedAt;
    if (stopped) {
      await record(
        'done',
        saving
          ? `${BGSAVE_STILL_SAVING} ${durationText(watched / 1000)}; BetterDB stopped watching because it is shutting down, and the next check after it starts reads how the snapshot ended.`
          : `Still saving after ${durationText(watched / 1000)}; BetterDB stopped watching because it is shutting down.`,
        null,
      );
      return ended(false, [
        `The snapshot on ${address} had not ended after ${durationText(watched / 1000)} when BetterDB stopped watching to shut down.`,
        ...(unread ? [`${unread} ${BGSAVE_LAST_READ_FAILED}`] : []),
      ]);
    }
    if (saving) {
      // A snapshot was seen running, and the run does not see how it ends: not verified, also
      // when the last read failed. countsAgainstAuto decides whether it counts against Auto.
      await record(
        'done',
        `${BGSAVE_STILL_SAVING} ${durationText(watchMs / 1000)}; BetterDB stops watching so other actions can run, and the next check reads how it ended.`,
        null,
      );
      return ended(false, [
        `The snapshot on ${address} had not ended after ${durationText(watchMs / 1000)}${judged.read.lastSaveDurationSec > 0 ? `; the last one took ${durationText(judged.read.lastSaveDurationSec)}` : ''}.`,
        ...(unread ? [`${unread} ${BGSAVE_LAST_READ_FAILED}`] : []),
      ]);
    }
    await record('done', `Still saving after ${durationText(watchMs / 1000)}.`, null);
    return ended(false, [
      unread
        ? `${unread} BetterDB could not confirm that the snapshot succeeded.`
        : `The snapshot on ${address} had not ended after ${durationText(watchMs / 1000)}.`,
    ]);
  }

  revert(): ActionDraft | null {
    return null;
  }

  // A run that left its snapshot running is not verified, but the snapshot may well have
  // succeeded. It counts against Auto only once a later try ran for the same failed snapshot
  // of the same node, which shows that it failed: slow snapshots that succeed, on any number
  // of nodes, never drop Auto.
  countsAgainstAuto(action: Action, ended: readonly Action[]): boolean | null {
    const left = (action.result?.nodes ?? []).some((node) =>
      node.message?.startsWith(BGSAVE_STILL_SAVING),
    );
    if (!left) return null;
    const payload = action.payload as BgsaveRetryPayload;
    // When the last read failed, the fork may have got the server killed: it comes back with
    // another run_id and its snapshot status reset, so any later try on the address counts it.
    const unread = (action.result?.warnings ?? []).some((warning) =>
      warning.endsWith(BGSAVE_LAST_READ_FAILED),
    );
    return ended.some((other) => {
      const later = other.payload as BgsaveRetryPayload;
      return (
        other.id !== action.id &&
        (other.startedAt ?? other.createdAt) > (action.startedAt ?? action.createdAt) &&
        later.address === payload.address &&
        (unread || (later.runId === payload.runId && later.lastSaveAt === payload.lastSaveAt))
      );
    });
  }

  replaces(existing: Action, draft: ActionDraft): boolean {
    return (
      existing.findingKey !== draft.findingKey &&
      (existing.payload as BgsaveRetryPayload).address ===
        (draft.payload as BgsaveRetryPayload).address
    );
  }
}
