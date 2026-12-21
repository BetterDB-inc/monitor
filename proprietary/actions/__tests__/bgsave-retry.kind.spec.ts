import type { Action, ActionNodeResult, BgsaveRetryPayload } from '@betterdb/shared';
import type { FailedSnapshotHeld, NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import {
  BGSAVE_RETRY_FIRST_MS,
  BGSAVE_RETRY_WATCH_MS,
  BgsaveRetryKind,
  bgsaveRetryWait,
  savePointDue,
  savePointsOf,
  type BgsaveRetrySupportSource,
} from '../kinds/bgsave-retry.kind';
import { migrationCancelAction } from './action-fixtures';

const NOW = 1_800_000_000_000;
const ADDRESS = '10.0.0.3:6379';
const RUN_ID = 'a'.repeat(40);
// The last snapshot that succeeded: 10 minutes before NOW.
const LAST_SAVE = NOW / 1000 - 600;

interface NodeState {
  runId: string;
  role: string;
  status: 'ok' | 'err';
  inProgress: boolean;
  aofRewrite: boolean;
  lastSaveAt: number;
  pending: number;
  lastSaveDurationSec: number;
  stopWrites: string;
  save: string;
  configRefused: boolean;
  // What the next BGSAVE does: start a snapshot that ends ok or err after `saveMs`, or be
  // refused with `refusal`.
  bgsave: { ends: 'ok' | 'err'; saveMs: number } | { refusal: string };
}

interface Options {
  node?: Partial<NodeState>;
  finding?: Partial<FailedSnapshotHeld>;
  findings?: FailedSnapshotHeld[];
  history?: Action[];
  mode?: ReturnType<BgsaveRetrySupportSource['serverMode']>;
  agent?: boolean;
  infoUnreadable?: boolean;
}

function setup(options: Options = {}) {
  let clock = NOW;
  const node: NodeState = {
    runId: RUN_ID,
    role: 'master',
    status: 'err',
    inProgress: false,
    aofRewrite: false,
    lastSaveAt: LAST_SAVE,
    pending: 3,
    lastSaveDurationSec: 1,
    stopWrites: 'yes',
    save: '3600 1 300 100 60 10000',
    configRefused: false,
    bgsave: { ends: 'ok', saveMs: 7_000 },
    ...options.node,
  };
  let saveEndsAt: number | null = null;
  let saveEnds: 'ok' | 'err' = 'ok';
  // A snapshot that started ends when the clock passes its end.
  const settle = () => {
    if (saveEndsAt !== null && clock >= saveEndsAt) {
      node.inProgress = false;
      node.status = saveEnds;
      node.lastSaveDurationSec = 7;
      if (saveEnds === 'ok') {
        node.lastSaveAt = Math.floor(clock / 1000);
        node.pending = 0;
      }
      saveEndsAt = null;
    }
  };
  const info = () =>
    [
      '# Server',
      `run_id:${node.runId}`,
      `server_time_usec:${clock * 1000}`,
      '# Persistence',
      `rdb_changes_since_last_save:${node.pending}`,
      `rdb_bgsave_in_progress:${node.inProgress ? 1 : 0}`,
      `rdb_last_save_time:${node.lastSaveAt}`,
      `rdb_last_bgsave_status:${node.status}`,
      `rdb_last_bgsave_time_sec:${node.lastSaveDurationSec}`,
      `aof_rewrite_in_progress:${node.aofRewrite ? 1 : 0}`,
      '# Replication',
      `role:${node.role}`,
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
            forkRiskCritical: false,
            ...options.finding,
          },
        ],
    ),
    callNode: jest.fn(
      async (
        _connectionId: string,
        target: SlotMoveNode,
        args: readonly string[],
      ): Promise<NodeCommandCall> => {
        settle();
        const command = args.join(' ');
        sent.push(`${target.address} ${command}`);
        if (args[0] === 'INFO') {
          if (options.infoUnreadable)
            return { status: 'not_sent', message: 'connect ECONNREFUSED' };
          return { status: 'replied', reply: info() };
        }
        if (args[0] === 'CONFIG') {
          if (node.configRefused) {
            return {
              status: 'reply_error',
              message: "NOPERM User monitor has no permissions to run the 'config|get' command",
            };
          }
          const name = args[2];
          return {
            status: 'replied',
            reply: [name, name === 'save' ? node.save : node.stopWrites],
          };
        }
        if (args[0] === 'BGSAVE') {
          if ('refusal' in node.bgsave)
            return { status: 'reply_error', message: node.bgsave.refusal };
          node.inProgress = true;
          saveEnds = node.bgsave.ends;
          saveEndsAt = clock + node.bgsave.saveMs;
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
    node,
    sent,
    notes,
    context,
    advance: (ms: number) => {
      clock += ms;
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

    it('takes writes as refused when CONFIG GET is refused', async () => {
      const [draft] = await setup({ node: { configRefused: true } }).kind.discover('conn-1');
      expect(draft.reason).toContain('could not read its save points');
    });

    it('waits while a child runs, a fork is risky, or the server is about to try itself', async () => {
      for (const options of [
        { node: { inProgress: true } },
        { node: { aofRewrite: true } },
        { finding: { forkRiskCritical: true } },
        { node: { lastSaveAt: NOW / 1000 - 3550 } },
      ]) {
        const { kind } = setup(options);
        expect(await kind.discover('conn-1')).toEqual([]);
      }
    });

    it('proposes one per node, also when two reads report it', async () => {
      const finding: FailedSnapshotHeld = {
        nodeAddr: ADDRESS,
        since: NOW - BGSAVE_RETRY_FIRST_MS,
        lastAt: NOW,
        forkRiskCritical: false,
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

    it('ends unverified when the snapshot is still running at the end of the watch', async () => {
      const { kind, notes, context } = setup({
        node: { bgsave: { ends: 'ok', saveMs: BGSAVE_RETRY_WATCH_MS * 2 } },
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(false);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({ status: 'done', message: 'Still saving after 10 minutes.' }),
      );
      // Progress is noted while it waits, so the run is not taken for one a restart stopped.
      expect(
        notes.filter((note) => note.message?.startsWith('BGSAVE sent; still saving')).length,
      ).toBeGreaterThan(10);
    });

    it('watches three times as long as the last snapshot took when that is longer', async () => {
      const { kind, context } = setup({
        node: { lastSaveDurationSec: 400, bgsave: { ends: 'ok', saveMs: 15 * 60_000 } },
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(true);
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
