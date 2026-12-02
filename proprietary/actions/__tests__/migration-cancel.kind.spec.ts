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
  return {
    kind: 'stuck',
    signature: 's',
    atomic: true,
    slots: '0-99',
    sourceNodeId: 'n1',
    sourceAddress: '10.0.0.1:6379',
    targetNodeId: 'n2',
    targetAddress: '10.0.0.2:6379',
    quietMs: 12 * 60_000,
    jobName: 'job-1',
    ...overrides,
  };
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
    readSlotMoves: jest.fn().mockResolvedValue({ report: report([]), nodes: [source] }),
    cancelSlotMigrations: jest.fn().mockResolvedValue({ status: 'sent' }),
    readPlacementPrimaries: jest
      .fn()
      .mockResolvedValue([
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
    note: async (result: ActionNodeResult) => void notes.push(result),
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

    it('refuses when another migration runs on the source', async () => {
      const { kind } = setup({
        readSlotMoves: jest.fn().mockResolvedValue({
          report: report([{ name: 'job-1' }, { name: 'job-x', source: 'n3', target: 'n1' }]),
          nodes: [],
        }),
      });
      const blockers = await kind.validate(migrationCancelAction());
      expect(blockers).toEqual([
        {
          kind: 'other_jobs',
          nodeId: 'n1',
          detail:
            'CLUSTER CANCELSLOTMIGRATIONS stops every migration on this node, and 1 other migration(s) are running there.',
        },
      ]);
    });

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
      cluster.readSlotMoves.mockResolvedValue({ report: report([]), nodes: [source] });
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
        .mockResolvedValueOnce({ report: report([]), nodes: [source] })
        .mockRejectedValue(new Error('down'));
      expect(await unread.kind.execute(migrationCancelAction(), unread.context)).toMatchObject({
        verified: false,
        warnings: ['Could not confirm the migration stopped.'],
      });
    });

    it('sends nothing when the source is gone', async () => {
      const { kind, cluster, context } = setup();
      cluster.readSlotMoves.mockResolvedValue({ report: report([]), nodes: [] });
      const result = await kind.execute(migrationCancelAction(), context);
      expect(result.nodes[0].status).toBe('not_sent');
      expect(cluster.cancelSlotMigrations).not.toHaveBeenCalled();
    });

    it('reports an ACL refusal in its support after a NOPERM', async () => {
      const { kind, cluster, context } = setup({
        cancelSlotMigrations: jest
          .fn()
          .mockResolvedValue({ status: 'reply_error', message: 'NOPERM no' }),
      });
      cluster.readSlotMoves.mockResolvedValue({ report: report([]), nodes: [source] });
      await kind.execute(migrationCancelAction(), context);
      const support = await kind.support('seed');
      expect(support.issues.map((issue) => issue.reason)).toEqual(['acl']);
      expect(support.maxMode).toBe('observe');
    });
  });

  describe('support', () => {
    it('needs Valkey 9 on every primary and says why Redis is out', async () => {
      const valkey8 = setup({
        readPlacementPrimaries: jest
          .fn()
          .mockResolvedValue([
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
        readPlacementPrimaries: jest
          .fn()
          .mockResolvedValue([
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

    it('allows Approve on a supported cluster', async () => {
      expect(await setup().kind.support('seed')).toEqual({ issues: [], maxMode: 'approve' });
    });
  });

  it('cannot be reverted', () => {
    expect(setup().kind.revert()).toBeNull();
  });
});
