import type { ActionNodeResult, PlacementAction } from '@betterdb/shared';
import type { SlotMigrationFinding } from '../../anomaly-detection/slot-migration-detector';
import type { RunReport } from '../../anomaly-detection/slot-rebalance-run';
import type { SlotMoveCall, SlotMoveNode } from '../../placement/placement-runner';
import {
  MigrationCancelKind,
  type ActionSupportSource,
  type MigrationCancelClusterPort,
} from '../kinds/migration-cancel.kind';
import { migrationCancelAction } from './action-fixtures';

function finding(overrides: Partial<SlotMigrationFinding> = {}): SlotMigrationFinding {
  const { jobName = 'job-1', ...rest } = overrides;
  const base: SlotMigrationFinding = {
    kind: 'stuck',
    signature: jobName ? `stuck:job:${jobName}` : 'stuck:legacy:n4>n2',
    atomic: true,
    slots: '0-99',
    sourceNodeId: 'n1',
    sourceAddress: '10.0.0.1:6379',
    targetNodeId: 'n2',
    targetAddress: '10.0.0.2:6379',
    quietMs: 12 * 60_000,
    ...rest,
  };
  return rest.importFailing ? { ...base, jobName } : base;
}

const source: SlotMoveNode = {
  id: 'n1',
  role: 'master',
  state: 'healthy',
  slots: [[0, 99]],
  address: '10.0.0.1:6379',
};

function report(
  jobs: Array<{ name: string; source?: string; target?: string }>,
  finished: string[] = [],
): RunReport {
  return {
    jobViews: jobs.map((job) => ({
      jobName: job.name,
      sourceNodeId: job.source ?? 'n1',
      targetNodeId: job.target ?? 'n2',
    })),
    finishedJobs: finished,
    failed: [],
    jobsReadNodeIds: ['n1', 'n2'],
  };
}

function setup(
  overrides: Partial<MigrationCancelClusterPort> = {},
  placements: PlacementAction[] = [],
) {
  const cluster: jest.Mocked<MigrationCancelClusterPort> = {
    stuckSlotMigrations: jest.fn().mockReturnValue([]),
    isSlotMigrationStuck: jest.fn().mockReturnValue(true),
    readSlotMoves: jest
      .fn()
      .mockResolvedValue({ report: report([{ name: 'job-1' }]), nodes: [source] }),
    cancelSlotMigrations: jest.fn().mockResolvedValue({ status: 'sent' }),
    readPlacementPrimaries: jest.fn().mockResolvedValue([
      {
        address: '10.0.0.1:6379',
        server: { dbType: 'valkey', version: '9.0.0' },
        migrateSlotsCommand: true,
      },
    ]),
    ...overrides,
  } as jest.Mocked<MigrationCancelClusterPort>;
  const support: ActionSupportSource = {
    shared: () => ({
      connected: true,
      managedProvider: null,
      agent: false,
      memoryStorage: false,
      signIn: true,
    }),
    clusterEnabled: () => true,
    flag: () => true,
  };
  const sleep = jest.fn().mockResolvedValue(undefined);
  const kind = new MigrationCancelKind({
    cluster,
    storage: { listOpenPlacementActions: jest.fn().mockResolvedValue(placements) },
    support,
    sleep,
    now: () => 5,
  });
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => 7,
    note: async (result: ActionNodeResult) => {
      const at = notes.findIndex((each) => each.nodeId === result.nodeId);
      if (at === -1) notes.push(result);
      else notes[at] = result;
    },
  };
  return { kind, cluster, sleep, notes, context };
}

describe('MigrationCancelKind', () => {
  it('opts in to installs without sign-in and skips the cluster health checks', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(true);
    expect(kind.gateChecks).toEqual({ clusterState: false, allNodesReachable: false });
  });

  describe('discover', () => {
    it('reads the job name of a real stuck finding from its signature', async () => {
      const { judgeSlotMigrations, ATOMIC_MIGRATION_STALL_MS } =
        await import('../../anomaly-detection/slot-migration-detector');
      const view = {
        slot: 0,
        slotRange: '0-99',
        sourceNodeId: 'n1',
        sourceAddress: '10.0.0.1:6379',
        targetNodeId: 'n2',
        targetAddress: '10.0.0.2:6379',
        state: 'migrating' as const,
        phase: 'streaming',
        lastUpdateAt: 1,
        jobName: 'job-real',
      };
      const report = {
        migrations: [view],
        complete: true,
        failed: [],
        finishedJobs: [],
        jobViews: [view],
        readNodeIds: ['n1', 'n2'],
        jobsReadNodeIds: ['n1', 'n2'],
        markersComplete: true,
        ownNodeOnly: false,
      };
      const first = judgeSlotMigrations(undefined, report, 0);
      const later = judgeSlotMigrations(first.watch, report, ATOMIC_MIGRATION_STALL_MS + 1);
      expect(later.stuck).toHaveLength(1);
      expect(later.stuck[0].jobName).toBeUndefined();
      const { kind } = setup({ stuckSlotMigrations: jest.fn().mockReturnValue(later.stuck) });
      const drafts = await kind.discover('seed');
      expect(drafts.map((draft) => draft.findingKey)).toEqual(['stuck:n1:job-real']);
    });

    it('makes one draft per source node from the atomic stuck migrations only', async () => {
      const { kind } = setup({
        stuckSlotMigrations: jest
          .fn()
          .mockReturnValue([
            finding({ jobName: 'job-b', slots: '100-199' }),
            finding({ jobName: 'job-a' }),
            finding({ sourceNodeId: 'n3', sourceAddress: '10.0.0.3:6379', jobName: 'job-c' }),
            finding({ atomic: false, sourceNodeId: 'n4', jobName: undefined }),
            finding({ importFailing: true, sourceNodeId: 'n5', jobName: 'job-r' }),
          ]),
      });
      const drafts = await kind.discover('seed');
      expect(drafts.map((draft) => draft.findingKey)).toEqual([
        'stuck:n1:job-a,job-b',
        'stuck:n3:job-c',
      ]);
      expect(drafts[0]).toMatchObject({
        title: 'Cancel the stuck slot migration on 10.0.0.1:6379',
        nodeIds: ['n1'],
        commands: [
          { nodeId: 'n1', address: '10.0.0.1:6379', command: 'CLUSTER CANCELSLOTMIGRATIONS' },
        ],
        payload: {
          sourceNodeId: 'n1',
          jobNames: ['job-a', 'job-b'],
          slotRanges: [
            [100, 199],
            [0, 99],
          ],
        },
      });
      expect(drafts[0].reason).toMatch(/^Slot migration stuck: /);
      expect(drafts[0].reason).not.toContain('To stop it');
    });

    it('skips a source an open slot move owns', async () => {
      const { kind } = setup({ stuckSlotMigrations: jest.fn().mockReturnValue([finding()]) }, [
        { clusterNodes: ['n1', 'n2'] } as PlacementAction,
      ]);
      expect(await kind.discover('seed')).toEqual([]);
    });
  });

  describe('validate', () => {
    it('is stale when none of its jobs is still running', async () => {
      const { kind } = setup({
        readSlotMoves: jest
          .fn()
          .mockResolvedValue({ report: report([{ name: 'job-1' }], ['job-1']), nodes: [] }),
      });
      expect((await kind.validate(migrationCancelAction())).map((each) => each.kind)).toEqual([
        'stale',
      ]);
    });

    it('refuses when the source is also the source of another migration', async () => {
      const { kind } = setup({
        readSlotMoves: jest.fn().mockResolvedValue({
          report: report([{ name: 'job-1' }, { name: 'job-x', source: 'n1', target: 'n3' }]),
          nodes: [],
        }),
      });
      const blockers = await kind.validate(migrationCancelAction());
      expect(blockers).toEqual([
        {
          kind: 'other_jobs',
          nodeId: 'n1',
          detail:
            'CLUSTER CANCELSLOTMIGRATIONS stops every migration this node is the source of, and it is the source of 1 other running migration(s).',
        },
      ]);
    });

    it('passes when another migration only imports into the source, since the cancel leaves it alone', async () => {
      const { kind } = setup({
        readSlotMoves: jest.fn().mockResolvedValue({
          report: report([{ name: 'job-1' }, { name: 'job-x', source: 'n3', target: 'n1' }]),
          nodes: [],
        }),
      });
      expect(await kind.validate(migrationCancelAction())).toEqual([]);
    });
  });

  describe('a job the target lists as finished', () => {
    const sourceStillMigrating = {
      report: {
        ...report([]),
        jobViews: [
          { jobName: 'job-1', sourceNodeId: 'n1', targetNodeId: 'n2', state: 'migrating' as const },
        ],
        finishedJobs: ['job-1'],
      },
      nodes: [],
    };

    it('still runs while the source lists it as migrating', async () => {
      const { kind } = setup({
        readSlotMoves: jest.fn().mockResolvedValue(sourceStillMigrating),
      });
      expect(await kind.validate(migrationCancelAction())).toEqual([]);
      expect(await kind.inPlace(migrationCancelAction())).toBe(false);
    });

    it('does not run when only the target still lists its import', async () => {
      const { kind } = setup({
        readSlotMoves: jest.fn().mockResolvedValue({
          report: {
            ...report([]),
            jobViews: [
              {
                jobName: 'job-1',
                sourceNodeId: 'n1',
                targetNodeId: 'n2',
                state: 'importing' as const,
              },
            ],
          },
          nodes: [],
        }),
      });
      expect((await kind.validate(migrationCancelAction()))[0].kind).toBe('stale');
    });
  });

  describe('inPlace', () => {
    it('is true once none of its jobs runs on the source, false while one does', async () => {
      const gone = setup({
        readSlotMoves: jest
          .fn()
          .mockResolvedValue({ report: report([{ name: 'job-1' }], ['job-1']), nodes: [] }),
      });
      expect(await gone.kind.inPlace(migrationCancelAction())).toBe(true);
      const running = setup({
        readSlotMoves: jest
          .fn()
          .mockResolvedValue({ report: report([{ name: 'job-1' }]), nodes: [] }),
        isSlotMigrationStuck: jest.fn().mockReturnValue(false),
      });
      expect(await running.kind.inPlace(migrationCancelAction())).toBe(false);
    });

    it('is unknown when the read fails or does not cover the source', async () => {
      const failing = setup({ readSlotMoves: jest.fn().mockRejectedValue(new Error('down')) });
      expect(await failing.kind.inPlace(migrationCancelAction())).toBeNull();
      const partial = setup({
        readSlotMoves: jest.fn().mockResolvedValue({
          report: { ...report([{ name: 'job-1' }]), jobsReadNodeIds: ['n2'] },
          nodes: [],
        }),
      });
      expect(await partial.kind.inPlace(migrationCancelAction())).toBeNull();
    });
  });

  describe('validate, continued', () => {
    it('is unknown when the read fails or does not cover the source', async () => {
      const failing = setup({ readSlotMoves: jest.fn().mockRejectedValue(new Error('down')) });
      expect((await failing.kind.validate(migrationCancelAction()))[0].kind).toBe('unknown');
      const partial = setup({
        readSlotMoves: jest.fn().mockResolvedValue({
          report: { ...report([{ name: 'job-1' }]), jobsReadNodeIds: ['n2'] },
          nodes: [],
        }),
      });
      expect((await partial.kind.validate(migrationCancelAction()))[0].kind).toBe('unknown');
    });

    it('is stale once the detector no longer sees the job as stuck', async () => {
      const running = { report: report([{ name: 'job-1' }]), nodes: [] };
      const resumed = setup({
        readSlotMoves: jest.fn().mockResolvedValue(running),
        isSlotMigrationStuck: jest.fn().mockReturnValue(false),
      });
      expect(await resumed.kind.validate(migrationCancelAction())).toEqual([
        { kind: 'stale', detail: 'The migration job-1 is making progress again.' },
      ]);
      const stillStuck = setup({
        readSlotMoves: jest.fn().mockResolvedValue(running),
        isSlotMigrationStuck: jest.fn().mockReturnValue(true),
      });
      expect(await stillStuck.kind.validate(migrationCancelAction())).toEqual([]);
      const unknown = setup({
        readSlotMoves: jest.fn().mockResolvedValue(running),
        isSlotMigrationStuck: jest.fn().mockReturnValue(null),
      });
      expect(await unknown.kind.validate(migrationCancelAction())).toEqual([
        {
          kind: 'unknown',
          nodeId: 'n1',
          detail: 'BetterDB has not confirmed yet that the migration job-1 is still stuck.',
        },
      ]);
    });

    it('is stale when one of several stuck jobs moves again, since the cancel would stop it', async () => {
      const { kind } = setup({
        readSlotMoves: jest
          .fn()
          .mockResolvedValue({ report: report([{ name: 'a' }, { name: 'b' }]), nodes: [] }),
        isSlotMigrationStuck: jest.fn((_id: string, name: string) => name === 'a'),
      });
      const action = migrationCancelAction({
        payload: { sourceNodeId: 'n1', sourceAddress: 'a', jobNames: ['a', 'b'], slotRanges: [] },
      });
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: 'The migration b is making progress again.' },
      ]);
    });

    it('reads a move that was stuck, moved again and then went unseen as not stuck', async () => {
      const { judgeSlotMigrations, isStuckSlotMigration, ATOMIC_MIGRATION_STALL_MS } =
        await import('../../anomaly-detection/slot-migration-detector');
      const view = (lastUpdateAt: number) => ({
        slot: 0,
        slotRange: '0-99',
        sourceNodeId: 'n1',
        sourceAddress: '10.0.0.1:6379',
        targetNodeId: 'n2',
        targetAddress: '10.0.0.2:6379',
        state: 'migrating' as const,
        phase: 'streaming',
        lastUpdateAt,
        jobName: 'job-x',
      });
      const read = (lastUpdateAt: number, seen: boolean) => ({
        migrations: seen ? [view(lastUpdateAt)] : [],
        complete: seen,
        failed: [],
        finishedJobs: [],
        jobViews: seen ? [view(lastUpdateAt)] : [],
        readNodeIds: seen ? ['n1', 'n2'] : [],
        jobsReadNodeIds: seen ? ['n1', 'n2'] : [],
        markersComplete: seen,
        ownNodeOnly: false,
      });
      const first = judgeSlotMigrations(undefined, read(1, true), 0);
      const stuck = judgeSlotMigrations(first.watch, read(1, true), ATOMIC_MIGRATION_STALL_MS + 1);
      expect(isStuckSlotMigration(stuck.watch, 'job-x')).toBe(true);
      const moving = judgeSlotMigrations(stuck.watch, read(2, true), ATOMIC_MIGRATION_STALL_MS + 2);
      expect(isStuckSlotMigration(moving.watch, 'job-x')).toBe(false);
      const unseen = judgeSlotMigrations(
        moving.watch,
        read(2, false),
        ATOMIC_MIGRATION_STALL_MS + 3,
      );
      expect(isStuckSlotMigration(unseen.watch, 'job-x')).not.toBe(true);
      expect(isStuckSlotMigration(unseen.watch, 'job-other')).toBeNull();
    });

    it('does not call a job stuck on the word of an event from before a restart', async () => {
      const { judgeSlotMigrations, isStuckSlotMigration, withAdoptedSlotMigrations } =
        await import('../../anomaly-detection/slot-migration-detector');
      const view = (lastUpdateAt: number) => ({
        slot: 0,
        slotRange: '0-99',
        sourceNodeId: 'n1',
        sourceAddress: '10.0.0.1:6379',
        targetNodeId: 'n2',
        targetAddress: '10.0.0.2:6379',
        state: 'migrating' as const,
        phase: 'streaming',
        lastUpdateAt,
        jobName: 'job-x',
      });
      const read = (lastUpdateAt: number) => ({
        migrations: [view(lastUpdateAt)],
        complete: true,
        failed: [],
        finishedJobs: [],
        jobViews: [view(lastUpdateAt)],
        readNodeIds: ['n1', 'n2'],
        jobsReadNodeIds: ['n1', 'n2'],
        markersComplete: true,
        ownNodeOnly: false,
      });
      const restarted = withAdoptedSlotMigrations(undefined, ['stuck:job:job-x']);
      expect(isStuckSlotMigration(restarted, 'job-x')).toBeNull();

      const first = judgeSlotMigrations(restarted, read(5), 1_000);
      expect(isStuckSlotMigration(first.watch, 'job-x')).toBeNull();

      const stillQuiet = judgeSlotMigrations(first.watch, read(5), 2_000);
      expect(isStuckSlotMigration(stillQuiet.watch, 'job-x')).toBe(true);

      const resumed = judgeSlotMigrations(first.watch, read(6), 2_000);
      expect(isStuckSlotMigration(resumed.watch, 'job-x')).toBe(false);
    });

    it('keeps a job from before a restart unknown until two reads share a view of it', async () => {
      const { judgeSlotMigrations, isStuckSlotMigration, withAdoptedSlotMigrations } =
        await import('../../anomaly-detection/slot-migration-detector');
      const read = (state: 'migrating' | 'importing', readNode: string) => {
        const view = {
          slot: 0,
          slotRange: '0-99',
          sourceNodeId: 'n1',
          sourceAddress: '10.0.0.1:6379',
          targetNodeId: 'n2',
          targetAddress: '10.0.0.2:6379',
          state,
          phase: 'streaming',
          lastUpdateAt: 5,
          jobName: 'job-x',
        };
        return {
          migrations: [view],
          complete: false,
          failed: [],
          finishedJobs: [],
          jobViews: [view],
          readNodeIds: [readNode],
          jobsReadNodeIds: [readNode],
          markersComplete: false,
          ownNodeOnly: false,
        };
      };
      const restarted = withAdoptedSlotMigrations(undefined, ['stuck:job:job-x']);
      const fromTarget = judgeSlotMigrations(restarted, read('importing', 'n2'), 1_000);
      expect(isStuckSlotMigration(fromTarget.watch, 'job-x')).toBeNull();
      const fromSource = judgeSlotMigrations(fromTarget.watch, read('migrating', 'n1'), 2_000);
      expect(isStuckSlotMigration(fromSource.watch, 'job-x')).toBeNull();
      const again = judgeSlotMigrations(fromSource.watch, read('migrating', 'n1'), 3_000);
      expect(isStuckSlotMigration(again.watch, 'job-x')).toBe(true);
    });

    it('passes when only its own jobs run on the source', async () => {
      const { kind } = setup({
        readSlotMoves: jest
          .fn()
          .mockResolvedValue({ report: report([{ name: 'job-1' }]), nodes: [] }),
      });
      expect(await kind.validate(migrationCancelAction())).toEqual([]);
    });
  });

  describe('execute', () => {
    it.each<[SlotMoveCall, string]>([
      [{ status: 'sent' }, 'done'],
      [{ status: 'not_sent', message: 'no connection' }, 'not_sent'],
      [{ status: 'maybe_sent', message: 'timed out' }, 'maybe_sent'],
      [{ status: 'reply_error', message: 'ERR nope' }, 'failed'],
    ])('maps a cancel that was %o to %s', async (call, status) => {
      const { kind, cluster, notes, context } = setup({
        cancelSlotMigrations: jest.fn().mockResolvedValue(call),
      });
      cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }]),
        nodes: [source],
      });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes.map((node) => node.status)).toEqual([status]);
      expect(notes).toEqual(result.nodes);
      expect(cluster.cancelSlotMigrations).toHaveBeenCalledTimes(1);
      expect(cluster.cancelSlotMigrations).toHaveBeenCalledWith('seed', source);
    });

    it('verifies by polling until its jobs are gone', async () => {
      const { kind, cluster, sleep, context } = setup();
      cluster.readSlotMoves
        .mockResolvedValueOnce({ report: report([{ name: 'job-1' }]), nodes: [source] })
        .mockResolvedValueOnce({ report: report([{ name: 'job-1' }]), nodes: [source] })
        .mockResolvedValueOnce({ report: report([{ name: 'job-1' }], ['job-1']), nodes: [source] });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result).toMatchObject({ verified: true, warnings: [] });
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledWith(1_000);
    });

    it('gives up after 30 seconds, and warns when it never could read', async () => {
      const running = setup();
      running.cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }]),
        nodes: [source],
      });
      expect(await running.kind.execute(migrationCancelAction(), running.context)).toMatchObject({
        verified: false,
        warnings: [],
      });
      expect(running.sleep).toHaveBeenCalledTimes(30);

      const unread = setup();
      unread.cluster.readSlotMoves
        .mockResolvedValueOnce({ report: report([{ name: 'job-1' }]), nodes: [source] })
        .mockRejectedValue(new Error('down'));
      expect(await unread.kind.execute(migrationCancelAction(), unread.context)).toMatchObject({
        verified: false,
        warnings: ['Could not confirm the migration stopped.'],
      });
    });

    it('stops verifying after 30 seconds of wall time, however slow the reads are', async () => {
      let now = 0;
      const { cluster } = setup();
      const kind = new MigrationCancelKind({
        cluster,
        storage: { listOpenPlacementActions: jest.fn().mockResolvedValue([]) },
        support: {
          shared: () => ({
            connected: true,
            managedProvider: null,
            agent: false,
            memoryStorage: false,
            signIn: true,
          }),
          clusterEnabled: () => true,
          flag: () => true,
        },
        sleep: jest.fn(async () => {
          now += 10_000;
        }),
        now: () => now,
      });
      cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }]),
        nodes: [source],
      });
      const result = await kind.execute(migrationCancelAction(), {
        now: () => now,
        note: async () => undefined,
      });
      expect(result.verified).toBe(false);
      expect(cluster.readSlotMoves.mock.calls.length).toBeLessThanOrEqual(5);
    });

    it('sends nothing when another migration started on the node since the check', async () => {
      const { kind, cluster, context } = setup();
      cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }, { name: 'job-new' }]),
        nodes: [source],
      });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes[0]).toMatchObject({ status: 'not_sent' });
      expect(result.nodes[0].message).toContain('became the source of 1 other migration(s)');
      expect(cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('records that the command is going out before sending it', async () => {
      const { kind, cluster, notes, context } = setup();
      cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }]),
        nodes: [source],
      });
      let seenAtSend: ActionNodeResult[] = [];
      cluster.cancelSlotMigrations.mockImplementation(async () => {
        seenAtSend = [...notes];
        throw new Error('the process died here');
      });
      await expect(kind.execute(migrationCancelAction(), context)).rejects.toThrow('died');
      expect(seenAtSend).toEqual([
        expect.objectContaining({
          nodeId: 'n1',
          status: 'maybe_sent',
          message: 'The command was sent; its answer is not recorded yet.',
        }),
      ]);
      expect(notes).toEqual(seenAtSend);
    });

    it('reads the migrations after its note, so one that starts during the note stops the cancel', async () => {
      const { kind, cluster } = setup();
      let noted = false;
      cluster.readSlotMoves.mockImplementation(async () => ({
        report: report(noted ? [{ name: 'job-1' }, { name: 'job-late' }] : [{ name: 'job-1' }]),
        nodes: [source],
      }));
      const result = await kind.execute(migrationCancelAction(), {
        now: () => 7,
        note: async () => {
          noted = true;
        },
      });
      expect(result.nodes[0]).toMatchObject({ status: 'not_sent' });
      expect(cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('sends nothing when its job finished or moves again after the gate', async () => {
      const finished = setup();
      finished.cluster.readSlotMoves.mockResolvedValue({ report: report([]), nodes: [source] });
      const gone = await finished.kind.execute(migrationCancelAction(), finished.context);
      expect(gone.nodes[0]).toMatchObject({
        status: 'not_sent',
        message: 'The stuck migration is no longer running; nothing was sent.',
      });
      expect(finished.cluster.cancelSlotMigrations).not.toHaveBeenCalled();

      const resumed = setup({ isSlotMigrationStuck: jest.fn().mockReturnValue(false) });
      const moving = await resumed.kind.execute(migrationCancelAction(), resumed.context);
      expect(moving.nodes[0]).toMatchObject({
        status: 'not_sent',
        message: 'The migration job-1 is making progress again; nothing was sent.',
      });
      expect(resumed.cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('sends nothing while the detector knows nothing about the job, as right after a restart', async () => {
      const { kind, cluster, context } = setup({
        isSlotMigrationStuck: jest.fn().mockReturnValue(null),
      });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes[0]).toMatchObject({
        status: 'not_sent',
        message:
          'BetterDB could not confirm that the migration job-1 is still stuck; nothing was sent.',
      });
      expect(cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('still sends when a new migration only imports into the node', async () => {
      const { kind, cluster, context } = setup();
      cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }, { name: 'job-new', source: 'n3', target: 'n1' }]),
        nodes: [source],
      });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes[0]).toMatchObject({ status: 'done' });
      expect(cluster.cancelSlotMigrations).toHaveBeenCalledTimes(1);
    });

    it('replaces an open proposal for the same node when its stuck jobs change', () => {
      const { kind } = setup();
      const draftFor = (sourceNodeId: string) => ({
        findingKey: `stuck:${sourceNodeId}:job-1,job-2`,
        title: 't',
        reason: 'r',
        nodeIds: [sourceNodeId],
        commands: [],
        payload: {
          sourceNodeId,
          sourceAddress: 'a',
          jobNames: ['job-1', 'job-2'],
          slotRanges: [],
        },
      });
      expect(kind.replaces(migrationCancelAction(), draftFor('n1'))).toBe(true);
      expect(kind.replaces(migrationCancelAction(), draftFor('n9'))).toBe(false);
      const unrelated = {
        ...draftFor('n1'),
        payload: { ...draftFor('n1').payload, jobNames: ['job-7'] },
      };
      expect(kind.replaces(migrationCancelAction(), unrelated)).toBe(false);
    });

    it('sends nothing when the migrations on the source cannot be read right before sending', async () => {
      const { kind, cluster, context } = setup();
      cluster.readSlotMoves.mockResolvedValue({
        report: { ...report([{ name: 'job-1' }]), jobsReadNodeIds: ['n2'] },
        nodes: [source],
      });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes[0]).toMatchObject({ status: 'not_sent' });
      expect(cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('sends nothing when the source is gone', async () => {
      const { kind, cluster, context } = setup();
      cluster.readSlotMoves.mockResolvedValue({ report: report([]), nodes: [] });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes[0].status).toBe('not_sent');
      expect(cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('checks the ACL again 10 minutes after a NOPERM', async () => {
      let now = 5;
      const cluster = {
        stuckSlotMigrations: jest.fn().mockReturnValue([]),
        isSlotMigrationStuck: jest.fn().mockReturnValue(true),
        readSlotMoves: jest
          .fn()
          .mockResolvedValue({ report: report([{ name: 'job-1' }]), nodes: [source] }),
        cancelSlotMigrations: jest
          .fn()
          .mockResolvedValue({ status: 'reply_error', message: 'NOPERM no' }),
        readPlacementPrimaries: jest.fn().mockResolvedValue([
          {
            address: 'a:1',
            server: { dbType: 'valkey', version: '9.0.0' },
            migrateSlotsCommand: true,
          },
        ]),
      };
      const kind = new MigrationCancelKind({
        cluster,
        storage: { listOpenPlacementActions: jest.fn().mockResolvedValue([]) },
        support: {
          shared: () => ({
            connected: true,
            managedProvider: null,
            agent: false,
            memoryStorage: false,
            signIn: true,
          }),
          clusterEnabled: () => true,
          flag: () => true,
        },
        sleep: jest.fn().mockResolvedValue(undefined),
        now: () => now,
      });
      await kind.execute(migrationCancelAction(), {
        now: () => now,
        note: async () => undefined,
      });
      expect((await kind.support('seed')).maxMode).toBe('observe');
      now += 10 * 60_000;
      expect(await kind.support('seed')).toEqual({ issues: [], maxMode: 'approve' });
    });

    it('reports an ACL refusal in its support after a NOPERM', async () => {
      const { kind, cluster, context } = setup({
        cancelSlotMigrations: jest
          .fn()
          .mockResolvedValue({ status: 'reply_error', message: 'NOPERM no' }),
      });
      cluster.readSlotMoves.mockResolvedValue({
        report: report([{ name: 'job-1' }]),
        nodes: [source],
      });
      await kind.execute(migrationCancelAction(), context);
      const support = await kind.support('seed');
      expect(support.issues.map((issue) => issue.reason)).toEqual(['acl']);
      expect(support.maxMode).toBe('observe');
    });
  });

  describe('support', () => {
    it('needs Valkey 9 on every primary and says why Redis is out', async () => {
      const valkey8 = setup({
        readPlacementPrimaries: jest.fn().mockResolvedValue([
          {
            address: 'a:1',
            server: { dbType: 'valkey', version: '8.1.0' },
            migrateSlotsCommand: true,
          },
        ]),
      });
      expect((await valkey8.kind.support('seed')).issues[0]).toMatchObject({
        reason: 'server_version',
      });
      const redis = setup({
        readPlacementPrimaries: jest.fn().mockResolvedValue([
          {
            address: 'a:1',
            server: { dbType: 'redis', version: '8.4.0' },
            migrateSlotsCommand: true,
          },
        ]),
      });
      expect((await redis.kind.support('seed')).issues[0].detail).toContain(
        'CLUSTER MIGRATION CANCEL',
      );
    });

    it('judges the primaries that answered, so a hung node does not switch the kind off', async () => {
      const oneHung = setup({
        readPlacementPrimaries: jest.fn().mockResolvedValue([
          {
            address: 'a:1',
            server: { dbType: 'valkey', version: '9.0.0' },
            migrateSlotsCommand: true,
          },
          { address: 'b:1', server: null, migrateSlotsCommand: null },
        ]),
      });
      expect(await oneHung.kind.support('seed')).toEqual({ issues: [], maxMode: 'approve' });
      const allHung = setup({
        readPlacementPrimaries: jest
          .fn()
          .mockResolvedValue([{ address: 'b:1', server: null, migrateSlotsCommand: null }]),
      });
      expect((await allHung.kind.support('seed')).issues[0]).toMatchObject({
        reason: 'server_version',
        detail: 'The server versions of the primaries could not be read.',
      });
    });

    it('allows Approve on a supported cluster', async () => {
      expect(await setup().kind.support('seed')).toEqual({ issues: [], maxMode: 'approve' });
    });
  });

  it('keeps a stuck finding the detector only holds or could not see on this read', async () => {
    const { stillStuckSlotMigrations } =
      await import('../../anomaly-detection/slot-migration-detector');
    const kept = finding({ jobName: 'job-held' });
    const gone = finding({ jobName: 'job-gone' });
    const fresh = finding({ jobName: 'job-new' });
    expect(
      stillStuckSlotMigrations([kept, gone], {
        stuck: [fresh],
        held: new Set([kept.signature]),
        unseen: new Set(),
      }),
    ).toEqual([fresh, kept]);
    expect(
      stillStuckSlotMigrations([kept], {
        stuck: [],
        held: new Set(),
        unseen: new Set([kept.signature]),
      }),
    ).toEqual([kept]);
    expect(
      stillStuckSlotMigrations(undefined, { stuck: [], held: new Set(), unseen: new Set() }),
    ).toEqual([]);
  });

  it('cannot be reverted', () => {
    expect(setup().kind.revert()).toBeNull();
  });
});
