import type { Action, ActionNodeResult, BgsaveRetryPayload } from '@betterdb/shared';
import type { FailedSnapshotHeld, NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import {
  BGSAVE_FORK_CHECK_ON_HOST_NOTE,
  BGSAVE_LAST_READ_FAILED,
  BGSAVE_RETRY_FIRST_MS,
  BGSAVE_RETRY_WATCH_EVERY_MS,
  BGSAVE_RETRY_WATCH_MS,
  BgsaveRetryKind,
  bgsaveRetryWait,
  savePointDue,
  savePointsOf,
  type BgsaveRetrySupportSource,
} from '../kinds/bgsave-retry.kind';
import { BGSAVE_STILL_SAVING } from '@betterdb/shared';
import { ACTION_SENDING_NOTE } from '../action-kind';
import { migrationCancelAction } from './action-fixtures';

const NOW = 1_800_000_000_000;
const ADDRESS = '10.0.0.3:6379';
const RUN_ID = 'a'.repeat(40);
const REPLICA = '10.0.0.6:6379';
const REPLICA_RUN_ID = 'f'.repeat(40);
// The primary the replica follows after a failover.
const NEW_PRIMARY = '10.0.0.7:6379';
// The last snapshot that succeeded: 10 minutes before NOW.
const LAST_SAVE = NOW / 1000 - 600;

interface NodeState {
  runId: string;
  role: string;
  status: 'ok' | 'err';
  inProgress: boolean;
  aofRewrite: boolean;
  // It loads its dataset after a restart: a primary lists no replica until it is done.
  loading: boolean;
  lastSaveAt: number;
  pending: number;
  lastSaveDurationSec: number;
  stopWrites: string;
  save: string;
  ignoreErrors: string;
  configRefused: boolean;
  // Its cluster node id in cluster mode; null when standalone.
  clusterId: string | null;
  // What the next BGSAVE does: start a snapshot that ends ok or err after `saveMs`, or be
  // refused with `refusal`.
  bgsave: { ends: 'ok' | 'err'; saveMs: number; savedSec?: number } | { refusal: string };
}

interface Options {
  node?: Partial<NodeState>;
  // A replica the primary lists, at REPLICA.
  replica?: Partial<NodeState>;
  // The primary lists the replica, which does not answer.
  replicaDown?: boolean;
  // The primary does not answer from this clock time on.
  primaryFailsAt?: number;
  // The name the replica has for its primary, when it is not ADDRESS.
  primaryAlias?: string;
  finding?: Partial<FailedSnapshotHeld>;
  findings?: FailedSnapshotHeld[];
  history?: Action[];
  mode?: ReturnType<BgsaveRetrySupportSource['serverMode']>;
  agent?: boolean;
  infoUnreadable?: boolean;
  // Addresses whose fork memory check is at CRITICAL.
  forkRisk?: string[];
  // Addresses whose fork memory check is judged against a host memory that looks shared.
  sharedHost?: string[];
  // INFO fails from this clock time on.
  infoFailsAt?: number;
}

function setup(options: Options = {}) {
  let clock = NOW;
  const fresh = (overrides: Partial<NodeState> = {}): NodeState => ({
    runId: RUN_ID,
    role: 'master',
    status: 'err',
    inProgress: false,
    aofRewrite: false,
    loading: false,
    lastSaveAt: LAST_SAVE,
    pending: 3,
    lastSaveDurationSec: 1,
    stopWrites: 'yes',
    save: '3600 1 300 100 60 10000',
    ignoreErrors: 'no',
    clusterId: null,
    configRefused: false,
    bgsave: { ends: 'ok', saveMs: 7_000 },
    ...overrides,
  });
  const node = fresh(options.node);
  const nodes = new Map<string, NodeState>([[ADDRESS, node]]);
  const replica = options.replica
    ? fresh({ runId: REPLICA_RUN_ID, role: 'slave', ...options.replica })
    : null;
  if (replica) nodes.set(REPLICA, replica);
  if (options.replicaDown) nodes.delete(REPLICA);
  // The primary the replica follows, and whether its link to it is up. The primary lists the
  // replica while it follows it with the link up.
  let follows = options.primaryAlias ?? ADDRESS;
  const attached = follows;
  let linkUp = true;
  // A snapshot that started ends when the clock passes its end.
  const saves = new Map<NodeState, { endsAt: number; ends: 'ok' | 'err'; savedSec: number }>();
  const settle = () => {
    for (const [each, save] of saves) {
      if (clock < save.endsAt) continue;
      each.inProgress = false;
      each.status = save.ends;
      each.lastSaveDurationSec = save.savedSec;
      if (save.ends === 'ok') {
        each.lastSaveAt = Math.floor(clock / 1000);
        each.pending = 0;
      }
      saves.delete(each);
    }
  };
  const info = (each: NodeState) =>
    [
      '# Server',
      `run_id:${each.runId}`,
      `server_time_usec:${clock * 1000}`,
      '# Persistence',
      `loading:${each.loading ? 1 : 0}`,
      `rdb_changes_since_last_save:${each.pending}`,
      `rdb_bgsave_in_progress:${each.inProgress ? 1 : 0}`,
      `rdb_last_save_time:${each.lastSaveAt}`,
      `rdb_last_bgsave_status:${each.status}`,
      `rdb_last_bgsave_time_sec:${each.lastSaveDurationSec}`,
      `aof_rewrite_in_progress:${each.aofRewrite ? 1 : 0}`,
      '# Cluster',
      `cluster_enabled:${each.clusterId !== null ? 1 : 0}`,
      '# Replication',
      `role:${each.role}`,
      ...(each === replica
        ? [
            `master_host:${follows.split(':')[0]}`,
            `master_port:${follows.split(':')[1]}`,
            `master_link_status:${linkUp ? 'up' : 'down'}`,
          ]
        : []),
      ...(each === node && replica && follows === attached && linkUp && !node.loading
        ? [`slave0:ip=10.0.0.6,port=6379,state=online,offset=100,lag=0`]
        : []),
    ].join('\r\n');
  const sent: string[] = [];
  const cluster = {
    failedSnapshots: jest.fn(
      (): FailedSnapshotHeld[] =>
        options.findings ?? [
          {
            nodeAddr: ADDRESS,
            since: NOW - BGSAVE_RETRY_FIRST_MS,
            lastAt: NOW,
            ...options.finding,
          },
        ],
    ),
    forkRiskCritical: jest.fn((_connectionId: string, address: string) =>
      (options.forkRisk ?? []).includes(address),
    ),
    forkRiskOnSharedHost: jest.fn((_connectionId: string, address: string) =>
      (options.sharedHost ?? []).includes(address),
    ),
    callNode: jest.fn(
      async (
        _connectionId: string,
        target: SlotMoveNode,
        args: readonly string[],
        runId?: string,
      ): Promise<NodeCommandCall> => {
        settle();
        const command = args.join(' ');
        const each = nodes.get(target.address);
        if (!each) return { status: 'not_sent', message: 'connect ECONNREFUSED' };
        if (runId !== undefined && each.runId !== runId) {
          return { status: 'not_sent', message: `answered as run_id ${each.runId}` };
        }
        sent.push(`${target.address} ${command}`);
        if (args[0] === 'INFO') {
          if (
            options.infoUnreadable ||
            (options.infoFailsAt !== undefined && clock >= options.infoFailsAt) ||
            (each === node &&
              options.primaryFailsAt !== undefined &&
              clock >= options.primaryFailsAt)
          )
            return { status: 'not_sent', message: 'connect ECONNREFUSED' };
          return { status: 'replied', reply: info(each) };
        }
        if (args[0] === 'CONFIG') {
          if (each.configRefused) {
            return {
              status: 'reply_error',
              message: "NOPERM User monitor has no permissions to run the 'config|get' command",
            };
          }
          const name = args[2];
          const value =
            name === 'save'
              ? each.save
              : name === 'replica-ignore-disk-write-errors'
                ? each.ignoreErrors
                : each.stopWrites;
          return { status: 'replied', reply: [name, value] };
        }
        if (args[0] === 'CLUSTER' && args[1] === 'MYID') {
          return each.clusterId
            ? { status: 'replied', reply: each.clusterId }
            : { status: 'reply_error', message: 'ERR This instance has cluster support disabled' };
        }
        if (args[0] === 'BGSAVE') {
          if ('refusal' in each.bgsave)
            return { status: 'reply_error', message: each.bgsave.refusal };
          each.inProgress = true;
          saves.set(each, {
            endsAt: clock + each.bgsave.saveMs,
            ends: each.bgsave.ends,
            savedSec: each.bgsave.savedSec ?? 7,
          });
          return { status: 'replied', reply: 'Background saving started' };
        }
        return { status: 'replied', reply: 'OK' };
      },
    ),
  };
  const support: BgsaveRetrySupportSource = {
    shared: () => ({
      connected: true,
      managedProvider: null,
      agent: options.agent ?? false,
      memoryStorage: false,
      signIn: true,
    }),
    clusterEnabled: () => options.mode === 'cluster',
    flag: () => true,
    serverMode: () => (options.mode === undefined ? 'standalone' : options.mode),
    connectionOf: () => ({ host: '10.0.0.3', port: 6379 }),
  };
  const storage = {
    listActions: jest.fn(async () => ({ items: options.history ?? [], nextCursor: null })),
  };
  const kind = new BgsaveRetryKind({
    cluster,
    support,
    storage,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => clock,
    note: async (result: ActionNodeResult) => {
      notes.push(result);
    },
  };
  return {
    kind,
    cluster,
    node,
    replica,
    sent,
    notes,
    context,
    advance: (ms: number) => {
      clock += ms;
    },
    // The replica follows another primary, with its link up.
    reparent: () => {
      follows = NEW_PRIMARY;
      linkUp = true;
    },
    // The replica's link to its primary drops, or comes back.
    link: (up: boolean) => {
      linkUp = up;
    },
  };
}

async function proposed(kind: BgsaveRetryKind, overrides: Partial<Action> = {}): Promise<Action> {
  const [draft] = await kind.discover('conn-1');
  return migrationCancelAction({
    connectionId: 'conn-1',
    kind: 'bgsave_retry',
    findingKey: draft.findingKey,
    title: draft.title,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
    ...overrides,
  });
}

// A try that ran for the node and ended at `endedAt`.
const tried = (
  endedAt: number,
  status: ActionNodeResult['status'] = 'failed',
  payload: Partial<BgsaveRetryPayload> = {},
): Action =>
  migrationCancelAction({
    kind: 'bgsave_retry',
    state: 'failed',
    endedAt,
    payload: {
      address: ADDRESS,
      runId: RUN_ID,
      since: NOW - 3_600_000,
      lastSaveAt: LAST_SAVE,
      attempt: 1,
      ...payload,
    },
    result: {
      nodes: [
        {
          nodeId: ADDRESS,
          address: ADDRESS,
          status,
          message: null,
          before: null,
          after: null,
          at: endedAt,
        },
      ],
      verified: false,
      warnings: [],
    },
  });

const bgsaves = (sent: string[]) => sent.filter((command) => command.endsWith(' BGSAVE'));

describe('save points', () => {
  it('reads the pairs of a save value', () => {
    expect(savePointsOf('3600 1 300 100 60 10000')).toEqual([
      { seconds: 3600, changes: 1 },
      { seconds: 300, changes: 100 },
      { seconds: 60, changes: 10000 },
    ]);
    expect(savePointsOf('')).toEqual([]);
  });

  it('is due when enough writes are pending and the time is within a minute of passing', () => {
    const points = savePointsOf('3600 1 300 100');
    expect(savePointDue(points, 3, 600)).toBeNull();
    expect(savePointDue(points, 3, 3540)).toEqual({ seconds: 3600, changes: 1 });
    expect(savePointDue(points, 100, 240)).toEqual({ seconds: 300, changes: 100 });
    expect(savePointDue(points, 0, 7200)).toBeNull();
  });

  it('waits 2 minutes before the first try, then 5, 10, 20, 40 and 60 after each failed one', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((tries) => bgsaveRetryWait(tries) / 60_000)).toEqual([
      2, 5, 10, 20, 40, 60, 60,
    ]);
  });
});

describe('BgsaveRetryKind', () => {
  it('needs sign-in, may run on Auto, has no revert, and ignores the cluster gates', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(false);
    expect(kind.modeCeiling).toBe('auto');
    expect(kind.gateChecks).toEqual({ clusterState: false, allNodesReachable: false });
    expect(kind.revert()).toBeNull();
  });

  describe('support', () => {
    it('runs on standalone and in a cluster', async () => {
      expect((await setup().kind.support('conn-1')).maxMode).toBe('approve');
      expect((await setup({ mode: 'cluster' }).kind.support('conn-1')).maxMode).toBe('approve');
    });

    it('stops at Observe on a Sentinel, valkey-proxy or a read-only agent', async () => {
      for (const options of [
        { mode: 'sentinel' as const },
        { mode: 'proxy' as const },
        { agent: true },
      ]) {
        const support = await setup(options).kind.support('conn-1');
        expect(support.maxMode).toBe('observe');
      }
    });

    it('stops at Observe when the server cannot be read', async () => {
      const support = await setup({ infoUnreadable: true }).kind.support('conn-1');
      expect(support.issues.map((issue) => issue.reason)).toContain('server_version');
    });
  });

  describe('discover', () => {
    it('proposes BGSAVE on a primary that refuses writes for a failed snapshot', async () => {
      const { kind } = setup();
      const [draft] = await kind.discover('conn-1');
      expect(draft.title).toBe(`Retry the snapshot on ${ADDRESS}`);
      expect(draft.commands).toEqual([{ nodeId: ADDRESS, address: ADDRESS, command: 'BGSAVE' }]);
      expect(draft.payload).toEqual({
        address: ADDRESS,
        runId: RUN_ID,
        since: NOW - BGSAVE_RETRY_FIRST_MS,
        lastSaveAt: LAST_SAVE,
        attempt: 1,
      });
      expect(draft.findingKey).toBe(`bgsave:${ADDRESS}:${RUN_ID}:${LAST_SAVE}:1`);
      expect(draft.reason).toContain('refused writes with MISCONF');
      expect(draft.reason).toContain(new Date(LAST_SAVE * 1000).toISOString());
      // 3 writes pending reach the save point 3600 1 only, 50 minutes away.
      expect(draft.reason).toContain('in about 50 minutes');
      expect(draft.reason).toContain('If the disk still fails, it fails as before');
    });

    it('says when no save point can come, as the writes it needs are refused', async () => {
      const [draft] = await setup({ node: { pending: 0 } }).kind.discover('conn-1');
      expect(draft.reason).toContain('none can be');
    });

    it('waits 2 minutes from the first read of the failure', async () => {
      const early = setup({ finding: { since: NOW - BGSAVE_RETRY_FIRST_MS + 1 } });
      expect(await early.kind.discover('conn-1')).toEqual([]);
      expect(early.sent).toEqual([]);
    });

    it('proposes nothing where writes are not refused, or the snapshot succeeded', async () => {
      for (const node of [
        { stopWrites: 'no' },
        { save: '' },
        { status: 'ok' as const },
        { role: 'slave' },
      ]) {
        expect(await setup({ node }).kind.discover('conn-1')).toEqual([]);
      }
    });

    it('takes writes as refused when CONFIG GET is refused, and stays supported', async () => {
      const { kind } = setup({ node: { configRefused: true } });
      const [draft] = await kind.discover('conn-1');
      expect(draft.reason).toContain('could not read its save points');
      // A refused CONFIG GET only leaves the settings unknown: it does not hold the kind.
      expect((await kind.support('conn-1')).maxMode).toBe('approve');
    });

    it('waits while a child runs, a fork is risky, or the server is about to try itself', async () => {
      for (const options of [
        { node: { inProgress: true } },
        { node: { aofRewrite: true } },
        { forkRisk: [ADDRESS] },
        { node: { lastSaveAt: NOW / 1000 - 3550 } },
      ]) {
        const { kind } = setup(options);
        expect(await kind.discover('conn-1')).toEqual([]);
      }
    });

    describe('a fork memory check judged against a host memory that looks shared', () => {
      it('still proposes, and says the check may read lower than it is', async () => {
        const { kind, cluster } = setup({ sharedHost: [ADDRESS] });
        const [draft] = await kind.discover('conn-1');

        expect(draft.commands).toEqual([{ nodeId: ADDRESS, address: ADDRESS, command: 'BGSAVE' }]);
        expect(draft.reason.endsWith(` ${BGSAVE_FORK_CHECK_ON_HOST_NOTE}`)).toBe(true);
        expect(cluster.forkRiskOnSharedHost).toHaveBeenCalledWith('conn-1', ADDRESS);
      });

      it('sends BGSAVE as for any other node', async () => {
        const { kind, context, sent } = setup({ sharedHost: [ADDRESS] });
        const action = await proposed(kind);

        expect(await kind.validate(action)).toEqual([]);
        const result = await kind.execute(action, context);

        expect(result.verified).toBe(true);
        expect(bgsaves(sent)).toEqual([`${ADDRESS} BGSAVE`]);
      });

      it('says it for the replica the proposal is for, not for its primary', async () => {
        const [onReplica] = await setup({ replica: {}, sharedHost: [REPLICA] }).kind.discover(
          'conn-1',
        );
        const [onPrimary] = await setup({ replica: {}, sharedHost: [ADDRESS] }).kind.discover(
          'conn-1',
        );

        expect(onReplica.title).toContain(REPLICA);
        expect(onReplica.reason).toContain(BGSAVE_FORK_CHECK_ON_HOST_NOTE);
        expect(onPrimary.title).toContain(REPLICA);
        expect(onPrimary.reason).not.toContain(BGSAVE_FORK_CHECK_ON_HOST_NOTE);
      });

      it('adds nothing for a node judged against a known limit or a host of its own', async () => {
        const [draft] = await setup().kind.discover('conn-1');

        expect(draft.reason).not.toContain(BGSAVE_FORK_CHECK_ON_HOST_NOTE);
      });

      it('adds nothing when the cluster port does not answer the question', async () => {
        const { kind, cluster } = setup({ sharedHost: [ADDRESS] });
        delete (cluster as Partial<typeof cluster>).forkRiskOnSharedHost;
        const [draft] = await kind.discover('conn-1');

        expect(draft.reason).not.toContain(BGSAVE_FORK_CHECK_ON_HOST_NOTE);
      });

      it('still holds a node whose check is at CRITICAL', async () => {
        expect(
          await setup({ sharedHost: [ADDRESS], forkRisk: [ADDRESS] }).kind.discover('conn-1'),
        ).toEqual([]);
      });
    });

    it('proposes one per node, also when two reads report it', async () => {
      const finding: FailedSnapshotHeld = {
        nodeAddr: ADDRESS,
        since: NOW - BGSAVE_RETRY_FIRST_MS,
        lastAt: NOW,
      };
      expect(
        await setup({ findings: [finding, { ...finding }] }).kind.discover('conn-1'),
      ).toHaveLength(1);
    });

    it('backs off after each try that failed, and counts only tries since the last good snapshot', async () => {
      // One try ended 4 minutes ago: the next waits 5.
      expect(await setup({ history: [tried(NOW - 4 * 60_000)] }).kind.discover('conn-1')).toEqual(
        [],
      );
      const [second] = await setup({ history: [tried(NOW - 5 * 60_000)] }).kind.discover('conn-1');
      expect((second.payload as BgsaveRetryPayload).attempt).toBe(2);
      expect(second.reason).toContain('this is try 2');
      // Two tries: the next waits 10.
      const two = [tried(NOW - 20 * 60_000), tried(NOW - 9 * 60_000)];
      expect(await setup({ history: two }).kind.discover('conn-1')).toEqual([]);
      // A try before the last good snapshot, on another node, or one that sent nothing does
      // not count.
      for (const history of [
        [tried(NOW - 60_000, 'failed', { lastSaveAt: LAST_SAVE - 3600 })],
        [tried(NOW - 60_000, 'failed', { runId: 'b'.repeat(40) })],
        [tried(NOW - 60_000, 'failed', { address: '10.0.0.4:6379' })],
        [tried(NOW - 60_000, 'not_sent')],
      ]) {
        const [draft] = await setup({ history }).kind.discover('conn-1');
        expect((draft.payload as BgsaveRetryPayload).attempt).toBe(1);
      }
    });
  });

  describe('a try that left its snapshot running', () => {
    // Started 17 minutes ago; the run stopped watching 2 minutes in, and the snapshot failed
    // after 15 minutes.
    const left = (startedAgo: number) => {
      const action = tried(NOW - startedAgo + 2 * 60_000);
      action.startedAt = NOW - startedAgo;
      action.result!.nodes[0] = {
        ...action.result!.nodes[0],
        status: 'done',
        message: `${BGSAVE_STILL_SAVING} 2 minutes; BetterDB stops watching so other actions can run, and the next check reads how it ended.`,
      };
      return action;
    };

    it('counts against Auto only once a later try for the same failed snapshot ran', () => {
      const { kind } = setup();
      const first = { ...left(30 * 60_000), id: 'act:first' };
      // Alone, or followed by a try on another node (a replica, then its primary): the
      // snapshot may have succeeded.
      const other = {
        ...tried(NOW - 5 * 60_000, 'failed', { address: REPLICA, runId: REPLICA_RUN_ID }),
        id: 'act:other',
        startedAt: NOW - 6 * 60_000,
      };
      expect(kind.countsAgainstAuto(first, [first])).toBe(false);
      expect(kind.countsAgainstAuto(first, [first, other])).toBe(false);
      // A later try for the same snapshot shows that it failed.
      const again = { ...tried(NOW - 5 * 60_000), id: 'act:again', startedAt: NOW - 6 * 60_000 };
      expect(kind.countsAgainstAuto(first, [first, again])).toBe(true);
      // Any other run is left to the shared rule.
      expect(kind.countsAgainstAuto(again, [first, again])).toBeNull();
    });

    it('counts it on any later try on the node when its last read failed', () => {
      const { kind } = setup();
      // The fork may have killed the server: it came back with another run_id and failed again.
      const unread = { ...left(30 * 60_000), id: 'act:unread' };
      unread.result = {
        ...unread.result!,
        warnings: ['…', `connect ECONNREFUSED ${BGSAVE_LAST_READ_FAILED}`],
      };
      const afterRestart = {
        ...tried(NOW - 5 * 60_000, 'failed', {
          runId: 'b'.repeat(40),
          lastSaveAt: LAST_SAVE + 900,
        }),
        id: 'act:restart',
        startedAt: NOW - 6 * 60_000,
      };
      expect(kind.countsAgainstAuto(unread, [unread])).toBe(false);
      expect(kind.countsAgainstAuto(unread, [unread, afterRestart])).toBe(true);
      // A run whose last read succeeded still needs the same snapshot.
      expect(kind.countsAgainstAuto({ ...left(30 * 60_000), id: 'act:read' }, [afterRestart])).toBe(
        false,
      );
    });

    it('waits from when its snapshot ended, not from when the run stopped', async () => {
      const node = { lastSaveDurationSec: 15 * 60 };
      // The run ended 15 minutes ago, but the snapshot only 2 minutes ago: the 5 have not passed.
      expect(await setup({ node, history: [left(17 * 60_000)] }).kind.discover('conn-1')).toEqual(
        [],
      );
      const [next] = await setup({ node, history: [left(20 * 60_000)] }).kind.discover('conn-1');
      expect((next.payload as BgsaveRetryPayload).attempt).toBe(2);
    });
  });

  describe('a replica whose snapshot failed too', () => {
    it('is retried first, and the primary waits for it', async () => {
      const { kind } = setup({ replica: {} });
      const drafts = await kind.discover('conn-1');
      expect(drafts).toHaveLength(1);
      const [draft] = drafts;
      expect(draft.title).toBe(`Retry the snapshot on ${REPLICA}, a replica of ${ADDRESS}`);
      expect(draft.commands).toEqual([{ nodeId: REPLICA, address: REPLICA, command: 'BGSAVE' }]);
      expect(draft.payload).toEqual({
        address: REPLICA,
        runId: REPLICA_RUN_ID,
        since: NOW - BGSAVE_RETRY_FIRST_MS,
        lastSaveAt: LAST_SAVE,
        attempt: 1,
        primaryAddress: ADDRESS,
        follows: ADDRESS,
      });
      expect(draft.reason).toContain(`${REPLICA} stops on the first one it applies`);
      expect(draft.reason).toContain('replica-ignore-disk-write-errors');
    });

    it('holds an open proposal for the primary, naming the replica', async () => {
      const { kind, replica } = setup({ replica: { status: 'ok' } });
      const action = await proposed(kind);
      replica!.status = 'err';
      const [blocker] = await kind.validate(action);
      expect(blocker.kind).toBe('unknown');
      expect(blocker.detail).toContain(
        `The last snapshot on ${REPLICA}, a replica of ${ADDRESS}, failed too`,
      );
    });

    it('does not hold the primary when the replica would not stop', async () => {
      for (const replica of [
        { status: 'ok' as const },
        { ignoreErrors: 'yes' },
        { stopWrites: 'no' },
        { save: '' },
      ]) {
        const [draft] = await setup({ replica }).kind.discover('conn-1');
        expect(draft.title).toBe(`Retry the snapshot on ${ADDRESS}`);
      }
    });

    it('proposes nothing while a replica the primary lists cannot be read', async () => {
      expect(await setup({ replica: {}, replicaDown: true }).kind.discover('conn-1')).toEqual([]);
    });

    it('waits while the fork memory check of the replica is at CRITICAL', async () => {
      expect(await setup({ replica: {}, forkRisk: [REPLICA] }).kind.discover('conn-1')).toEqual([]);
    });

    it('backs off on the replica as on a primary', async () => {
      const history = [
        tried(NOW - 4 * 60_000, 'failed', { address: REPLICA, runId: REPLICA_RUN_ID }),
      ];
      expect(await setup({ replica: {}, history }).kind.discover('conn-1')).toEqual([]);
    });

    it('lets the primary be proposed once the replica saved', async () => {
      const { kind, context } = setup({ replica: {} });
      const replicaAction = await proposed(kind);
      const result = await kind.execute(replicaAction, context);
      expect(result.verified).toBe(true);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({
          message: `Snapshot saved in 7 s; it can apply the writes of ${ADDRESS} again.`,
          before: 'last snapshot failed',
          after: 'snapshot saved',
        }),
      );
      const [next] = await kind.discover('conn-1');
      expect(next.title).toBe(`Retry the snapshot on ${ADDRESS}`);
    });

    it('is stale once the node is no longer a replica', async () => {
      const { kind, replica } = setup({ replica: {} });
      const action = await proposed(kind);
      replica!.role = 'master';
      const [blocker] = await kind.validate(action);
      expect(blocker).toEqual({ kind: 'stale', detail: `${REPLICA} is not a replica now.` });
    });

    it('is stale once the replica follows another primary, and sends nothing', async () => {
      const { kind, context, sent, reparent } = setup({ replica: {} });
      const action = await proposed(kind);
      expect(await kind.validate(action)).toEqual([]);
      reparent();
      const stale = `${REPLICA} is not a replica of ${ADDRESS} now.`;
      expect(await kind.validate(action)).toEqual([{ kind: 'stale', detail: stale }]);
      const result = await kind.execute(action, context);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({ status: 'not_sent', message: `${stale} Nothing was sent.` }),
      );
      expect(bgsaves(sent)).toEqual([]);
    });

    // A primary whose snapshot failed answers the replica's PING with MISCONF, so a link that
    // dropped does not come back before the primary's own retry.
    it('holds while the link is down and the replica follows the same primary', async () => {
      const { kind, context, sent, link } = setup({ replica: {} });
      const action = await proposed(kind);
      link(false);
      expect(await kind.validate(action)).toEqual([]);
      await kind.execute(action, context);
      expect(bgsaves(sent)).toEqual([`${REPLICA} BGSAVE`]);
    });

    it('is stale once the replica follows another primary, also with its link down', async () => {
      const { kind, context, sent, link, reparent } = setup({ replica: {} });
      const action = await proposed(kind);
      reparent();
      link(false);
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: `${REPLICA} follows ${NEW_PRIMARY} now.` },
      ]);
      await kind.execute(action, context);
      expect(bgsaves(sent)).toEqual([]);
    });

    it('waits while the link is down on a proposal stored without what the replica followed', async () => {
      const { kind, context, sent, link } = setup({ replica: {} });
      const stored = await proposed(kind);
      const { follows: _follows, ...payload } = stored.payload as BgsaveRetryPayload;
      const action = { ...stored, payload };
      link(false);
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail: `${ADDRESS} does not list ${REPLICA}, whose link to its primary is down.`,
        },
      ]);
      await kind.execute(action, context);
      expect(bgsaves(sent)).toEqual([]);
      link(true);
      expect(await kind.validate(action)).toEqual([]);
    });

    it('waits through a restart of its primary, and holds once it is attached again', async () => {
      const { kind, node, link } = setup({ replica: {} });
      const action = await proposed(kind);
      const blockers = async () => (await kind.validate(action)).map((blocker) => blocker.kind);
      // The primary restarted: another run_id, its snapshot status reset, and no replica listed
      // while it loads. The replica reads its link as up until it notices.
      node.runId = 'b'.repeat(40);
      node.status = 'ok';
      node.loading = true;
      expect(await kind.validate(action)).toEqual([
        { kind: 'unknown', detail: `${ADDRESS} is loading its dataset and lists no replica yet.` },
      ]);
      link(false);
      expect(await blockers()).toEqual(['unknown']);
      // Loaded, and the replica is not attached yet: it still follows this primary.
      node.loading = false;
      expect(await blockers()).toEqual([]);
      link(true);
      expect(await blockers()).toEqual([]);
    });

    it('is stale once its primary is a replica itself', async () => {
      const { kind, node } = setup({ replica: {} });
      const action = await proposed(kind);
      node.role = 'slave';
      const [blocker] = await kind.validate(action);
      expect(blocker).toEqual({
        kind: 'stale',
        detail: `${REPLICA} is not a replica of ${ADDRESS} now.`,
      });
    });

    it('waits while its primary cannot be read', async () => {
      const { kind, context, sent, advance } = setup({ replica: {}, primaryFailsAt: NOW + 1 });
      const action = await proposed(kind);
      advance(1);
      const [blocker] = await kind.validate(action);
      expect(blocker.kind).toBe('unknown');
      expect(blocker.detail).toContain(`Could not read INFO on ${ADDRESS}`);
      await kind.execute(action, context);
      expect(bgsaves(sent)).toEqual([]);
    });

    it('is stale once the replica follows another primary and the old one cannot be read', async () => {
      const { kind, context, sent, advance, reparent, link } = setup({
        replica: {},
        primaryFailsAt: NOW + 1,
      });
      const action = await proposed(kind);
      advance(1);
      reparent();
      // Still syncing from the new primary: not known yet.
      link(false);
      const [blocker] = await kind.validate(action);
      expect(blocker.kind).toBe('unknown');
      expect(blocker.detail).toContain(`Could not read INFO on ${ADDRESS}`);
      link(true);
      const stale = `${REPLICA} follows ${NEW_PRIMARY} now, and ${ADDRESS} cannot be read.`;
      expect(await kind.validate(action)).toEqual([{ kind: 'stale', detail: stale }]);
      const result = await kind.execute(action, context);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({ status: 'not_sent', message: `${stale} Nothing was sent.` }),
      );
      expect(bgsaves(sent)).toEqual([]);
    });

    it('waits while its primary cannot be read and the replica knows it by another name', async () => {
      const { kind, context, sent, advance, reparent } = setup({
        replica: {},
        primaryAlias: 'primary.example:6379',
        primaryFailsAt: NOW + 1,
      });
      const action = await proposed(kind);
      advance(1);
      const [blocker] = await kind.validate(action);
      expect(blocker.kind).toBe('unknown');
      expect(blocker.detail).toContain(`Could not read INFO on ${ADDRESS}`);
      await kind.execute(action, context);
      expect(bgsaves(sent)).toEqual([]);
      reparent();
      const [moved] = await kind.validate(action);
      expect(moved.kind).toBe('stale');
    });

    it('is proposed again for the primary it moved to, in place of the open proposal', async () => {
      const { kind, cluster } = setup({ replica: {} });
      const action = await proposed(kind);
      expect((await kind.discover('conn-1'))[0].findingKey).toBe(action.findingKey);
      // The new primary lists the replica, and its snapshot failed too.
      const call = cluster.callNode.getMockImplementation()!;
      cluster.callNode.mockImplementation((id, target, ...rest) =>
        call(id, target.address === NEW_PRIMARY ? { ...target, address: ADDRESS } : target, ...rest),
      );
      cluster.failedSnapshots.mockReturnValue([
        { nodeAddr: NEW_PRIMARY, since: NOW - BGSAVE_RETRY_FIRST_MS, lastAt: NOW },
      ]);
      const [draft] = await kind.discover('conn-1');
      expect(draft.payload).toMatchObject({ address: REPLICA, primaryAddress: NEW_PRIMARY });
      expect(draft.findingKey).not.toBe(action.findingKey);
      expect(kind.replaces(action, draft)).toBe(true);
    });

    it('waits on a proposal stored without the primary the replica followed', async () => {
      const { kind, advance, reparent } = setup({ replica: {}, primaryFailsAt: NOW + 1 });
      const action = await proposed(kind);
      const { follows: _follows, ...payload } = action.payload as BgsaveRetryPayload;
      advance(1);
      reparent();
      const [blocker] = await kind.validate({ ...action, payload });
      expect(blocker.kind).toBe('unknown');
    });

    it('waits while neither its primary can be read nor the link of the replica is up', async () => {
      const { kind, advance, link } = setup({ replica: {}, primaryFailsAt: NOW + 1 });
      const action = await proposed(kind);
      advance(1);
      link(false);
      const [blocker] = await kind.validate(action);
      expect(blocker.kind).toBe('unknown');
      expect(blocker.detail).toContain(`Could not read INFO on ${ADDRESS}`);
    });

    it('still runs once the primary accepts writes again', async () => {
      const { kind, context, node, sent } = setup({ replica: {} });
      const action = await proposed(kind);
      node.status = 'ok';
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(true);
      expect(bgsaves(sent)).toEqual([`${REPLICA} BGSAVE`]);
    });
  });

  describe('in a cluster', () => {
    const ID = 'c'.repeat(40);
    const REPLICA_ID = 'd'.repeat(40);

    it('names the node by its cluster node id, which locks and slot moves go by', async () => {
      const [draft] = await setup({ node: { clusterId: ID } }).kind.discover('conn-1');
      expect(draft.nodeIds).toEqual([ID]);
      expect(draft.commands).toEqual([{ nodeId: ID, address: ADDRESS, command: 'BGSAVE' }]);
      const [replicaDraft] = await setup({
        node: { clusterId: ID },
        replica: { clusterId: REPLICA_ID },
      }).kind.discover('conn-1');
      expect(replicaDraft.nodeIds).toEqual([REPLICA_ID]);
    });

    it('is stale when another cluster node answers at the address', async () => {
      const { kind, node } = setup({ node: { clusterId: ID } });
      const action = await proposed(kind);
      node.clusterId = 'e'.repeat(40);
      const [blocker] = await kind.validate(action);
      expect(blocker).toEqual({ kind: 'stale', detail: `${ADDRESS} is another cluster node now.` });
    });

    it('reads CLUSTER MYID on a socket that shows the run_id just read', async () => {
      const { kind, cluster } = setup({ node: { clusterId: ID } });
      await kind.discover('conn-1');
      const myIds = cluster.callNode.mock.calls.filter(([, , args]) => args[1] === 'MYID');
      expect(myIds.length).toBeGreaterThan(0);
      for (const call of myIds) expect(call[3]).toBe(RUN_ID);
    });

    it('waits while CLUSTER MYID cannot be read', async () => {
      const { kind, node } = setup({ node: { clusterId: ID } });
      const action = await proposed(kind);
      node.clusterId = '';
      const [blocker] = await kind.validate(action);
      expect(blocker).toEqual({
        kind: 'unknown',
        detail: `Could not read CLUSTER MYID on ${ADDRESS}.`,
      });
    });
  });

  describe('validate', () => {
    it('is stale once the snapshot succeeded, the node restarted, or writes are accepted', async () => {
      const cases: Array<(node: NodeState) => void> = [
        (node) => {
          node.status = 'ok';
          node.lastSaveAt += 60;
        },
        (node) => {
          node.runId = 'b'.repeat(40);
        },
        (node) => {
          node.stopWrites = 'no';
        },
      ];
      for (const change of cases) {
        const { kind, node } = setup();
        const action = await proposed(kind);
        change(node);
        const [blocker] = await kind.validate(action);
        expect(blocker.kind).toBe('stale');
      }
    });

    it('waits while a snapshot runs', async () => {
      const { kind, node } = setup();
      const action = await proposed(kind);
      node.inProgress = true;
      const [blocker] = await kind.validate(action);
      expect(blocker).toEqual({
        kind: 'unknown',
        detail: `A snapshot or an AOF rewrite is running on ${ADDRESS}.`,
      });
    });
  });

  describe('execute', () => {
    it('sends BGSAVE and is verified once the snapshot succeeded', async () => {
      const { kind, sent, notes, context } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(bgsaves(sent)).toEqual([`${ADDRESS} BGSAVE`]);
      expect(result.verified).toBe(true);
      expect(result.nodes).toEqual([
        expect.objectContaining({
          status: 'done',
          message: 'Snapshot saved in 7 s; writes are accepted again.',
          after: 'snapshot saved, writes accepted',
        }),
      ]);
      expect(notes[0]).toEqual(expect.objectContaining({ status: 'maybe_sent' }));
      expect(sent.filter((command) => !/INFO|CONFIG|BGSAVE/.test(command))).toEqual([]);
    });

    it('says a snapshot that took less than a second did', async () => {
      const { kind, context } = setup({
        node: { bgsave: { ends: 'ok', saveMs: 1_000, savedSec: 0 } },
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.nodes[0].message).toBe(
        'Snapshot saved in under a second; writes are accepted again.',
      );
    });

    it('fails when the snapshot fails again, and says when the next try comes', async () => {
      const { kind, context } = setup({ node: { bgsave: { ends: 'err', saveMs: 2_000 } } });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(false);
      expect(result.nodes[0].status).toBe('failed');
      expect(result.nodes[0].message).toContain('The snapshot failed again');
      expect(result.nodes[0].message).toContain('in 5 minutes');
    });

    it('sends nothing when a child started since the check', async () => {
      const { kind, context } = setup({
        node: {
          bgsave: {
            refusal: "ERR Another child process is active (AOF?): can't BGSAVE right now.",
          },
        },
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.nodes[0].status).toBe('not_sent');
    });

    it('sends nothing when the check no longer holds', async () => {
      const { kind, node, sent, context } = setup();
      const action = await proposed(kind);
      node.status = 'ok';
      const result = await kind.execute(action, context);
      expect(result.nodes[0].status).toBe('not_sent');
      expect(bgsaves(sent)).toEqual([]);
    });

    it('keeps a snapshot seen running as left running when the last read fails', async () => {
      const { kind, context } = setup({
        node: { bgsave: { ends: 'ok', saveMs: 15 * 60_000 } },
        infoFailsAt: NOW + BGSAVE_RETRY_WATCH_MS - 10_000,
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(false);
      expect(result.nodes[0].message?.startsWith(BGSAVE_STILL_SAVING)).toBe(true);
      expect(result.warnings[1]).toContain('could not read the node at the end of the watch');
    });

    it('stops watching after 2 minutes and leaves a running snapshot to the next check', async () => {
      const { kind, notes, context } = setup({
        node: { lastSaveDurationSec: 400, bgsave: { ends: 'ok', saveMs: 15 * 60_000 } },
      });
      const started = context.now();
      const result = await kind.execute(await proposed(kind), context);
      // The runner runs one action at a time: a long watch would hold every other one.
      expect(context.now() - started).toBeLessThanOrEqual(BGSAVE_RETRY_WATCH_MS + 5_000);
      // Not seen to end: not verified, so the runner ends it Failed.
      expect(result.verified).toBe(false);
      expect(result.nodes[0].message).toBe(
        `${BGSAVE_STILL_SAVING} 2 minutes; BetterDB stops watching so other actions can run, and the next check reads how it ended.`,
      );
      expect(result.warnings).toEqual([
        `The snapshot on ${ADDRESS} had not ended after 2 minutes; the last one took 7 minutes.`,
      ]);
      // Progress is noted while it waits, so the run is not taken for one a restart stopped.
      expect(
        notes.filter((note) => note.message?.startsWith('BGSAVE sent; still saving')).length,
      ).toBeGreaterThanOrEqual(3);
    });

    it('stops watching when the API is stopping, still saving, and does not count against Auto', async () => {
      const { kind, context } = setup({
        node: { bgsave: { ends: 'ok', saveMs: 15 * 60_000 } },
      });
      const action = await proposed(kind);
      const started = context.now();
      const result = await kind.execute(action, { ...context, stopping: () => true });
      expect(result.verified).toBe(false);
      const message = result.nodes[0].message ?? '';
      expect(message.startsWith(BGSAVE_STILL_SAVING)).toBe(true);
      expect(message).toContain('shutting down');
      // One read, not a full watch.
      expect((context.now() - started) / BGSAVE_RETRY_WATCH_EVERY_MS).toBeLessThan(
        BGSAVE_RETRY_WATCH_MS / BGSAVE_RETRY_WATCH_EVERY_MS / 4,
      );
      const ran = { ...action, state: 'failed' as const, startedAt: started, result };
      expect(kind.countsAgainstAuto(ran, [ran])).toBe(false);
    });

    it('sends BGSAVE only on a socket that reaches the node judged', async () => {
      const { kind, node, sent, context } = setup();
      const action = await proposed(kind);
      // Behind a VIP, the socket of the send lands on another node.
      const judged = node.runId;
      const result = await kind.execute(action, {
        ...context,
        note: async (each) => {
          await context.note(each);
          if (each.message === ACTION_SENDING_NOTE) node.runId = 'e'.repeat(40);
        },
      });
      expect(bgsaves(sent)).toEqual([]);
      expect(result.nodes[0].status).toBe('not_sent');
      expect(judged).toBe(RUN_ID);
    });

    it('does not claim success when the node restarted while saving', async () => {
      const { kind, node, context, advance } = setup({
        node: { bgsave: { ends: 'ok', saveMs: 60_000 } },
      });
      const action = await proposed(kind);
      const run = kind.execute(action, {
        ...context,
        note: async (result) => {
          await context.note(result);
          if (result.message?.startsWith('BGSAVE started')) node.runId = 'c'.repeat(40);
        },
      });
      advance(0);
      const result = await run;
      expect(result.verified).toBe(false);
      expect(result.warnings[0]).toContain('restarted');
    });
  });

  describe('inPlace', () => {
    it('is true once a snapshot succeeded since the proposal', async () => {
      const { kind, node } = setup();
      const action = await proposed(kind);
      expect(await kind.inPlace(action)).toBe(false);
      node.status = 'ok';
      node.lastSaveAt += 30;
      expect(await kind.inPlace(action)).toBe(true);
      node.runId = 'd'.repeat(40);
      expect(await kind.inPlace(action)).toBeNull();
    });
  });

  it('replaces an open proposal for the same node with a newer try', async () => {
    const { kind } = setup();
    const action = await proposed(kind);
    const [again] = await setup({ history: [tried(NOW - 5 * 60_000)] }).kind.discover('conn-1');
    expect(kind.replaces(action, again)).toBe(true);
  });
});
