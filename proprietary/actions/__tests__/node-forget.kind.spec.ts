import type { ActionNodeResult, NodeForgetPayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { GhostMember } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import {
  NODE_FORGET_HOLD_MS,
  NODE_FORGET_RECHECK_MS,
  NodeForgetKind,
  type NodeForgetClusterPort,
} from '../kinds/node-forget.kind';
import { migrationCancelAction } from './action-fixtures';

const GHOST = 'ghost0000000000000000000000000000000000aa';
const LIVE = 'live00000000000000000000000000000000000aa';
const ENDPOINT = '10.0.0.1:6379';

const node = (
  id: string,
  role: 'master' | 'replica',
  address: string,
  state: SlotMoveNode['state'] = 'healthy',
): SlotMoveNode => ({ id, role, state, slots: [], address });

// The live nodes of a 3-node cluster, plus the ghost's own entry at the live twin's address.
const NODES: SlotMoveNode[] = [
  node(LIVE, 'master', ENDPOINT),
  node('n2', 'master', '10.0.0.2:6379'),
  node('n3', 'replica', '10.0.0.3:6379'),
  node(GHOST, 'master', ENDPOINT, 'failed'),
];

interface Line {
  id: string;
  address: string;
  flags: string;
  master?: string;
  slots?: string;
}

const line = (each: Line) =>
  `${each.id} ${each.address}@16379 ${each.flags} ${each.master ?? '-'} 0 0 1 connected${each.slots ? ` ${each.slots}` : ''}`;

// What `self` sees in CLUSTER NODES: every live node, and the ghost unless `forgotten`.
function view(self: string, ghost: Partial<Line> | null = {}): string {
  const lines: Line[] = [
    { id: LIVE, address: ENDPOINT, flags: 'master', slots: '0-5460' },
    { id: 'n2', address: '10.0.0.2:6379', flags: 'master', slots: '5461-16383' },
    { id: 'n3', address: '10.0.0.3:6379', flags: 'slave', master: 'n2' },
  ].map((each) => (each.id === self ? { ...each, flags: `myself,${each.flags}` } : each));
  if (ghost) lines.push({ id: GHOST, address: ENDPOINT, flags: 'master,fail', ...ghost });
  return lines.map(line).join('\n');
}

const finding = (overrides: Partial<GhostMember> = {}): GhostMember => ({
  reason: 'stale_twin',
  endpoint: ENDPOINT,
  ghostIds: [GHOST],
  liveId: LIVE,
  liveFlags: ['master'],
  collidingIds: [],
  selfReplicatingIds: [],
  stableIds: [GHOST, LIVE],
  ...overrides,
});

type Script = (args: readonly string[], nodeId: string) => NodeCommandCall | undefined;

function setup(
  options: {
    views?: Record<string, string | null>;
    script?: Script;
    since?: number;
    raft?: boolean | null;
    findings?: GhostMember[];
    onSleep?: (views: Record<string, string | null>) => void;
  } = {},
) {
  let clock = 1_000_000;
  // Which nodes still list the ghost; CLUSTER FORGET takes it off the node it is sent to.
  const views: Record<string, string | null> = {
    [LIVE]: view(LIVE),
    n2: view('n2'),
    n3: view('n3'),
    ...options.views,
  };
  const sent: Array<[string, string]> = [];
  const cluster: jest.Mocked<NodeForgetClusterPort> = {
    ghostMembers: jest.fn((_connectionId: string) =>
      (options.findings ?? [finding()]).map((each) => ({
        finding: each,
        since: options.since ?? clock - NODE_FORGET_HOLD_MS,
      })),
    ),
    isRaftCluster: jest.fn((_connectionId: string) =>
      options.raft === undefined ? false : options.raft,
    ),
    readSlotMoves: jest
      .fn()
      .mockResolvedValue({ report: { jobViews: [], finishedJobs: [], failed: [] }, nodes: NODES }),
    callNode: jest.fn(async (_connectionId, target, args): Promise<NodeCommandCall> => {
      sent.push([target.id, args.join(' ')]);
      const scripted = options.script?.(args, target.id);
      if (scripted) return scripted;
      if (args[1] === 'NODES') {
        const reply = views[target.id];
        return reply === null
          ? { status: 'not_sent', message: 'unreachable' }
          : { status: 'replied', reply };
      }
      if (args[1] === 'FORGET') {
        views[target.id] = view(target.id, null);
        return { status: 'replied', reply: 'OK' };
      }
      return { status: 'replied', reply: 'OK' };
    }),
  };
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
  const sleeps: number[] = [];
  const kind = new NodeForgetKind({
    cluster,
    support,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      options.onSleep?.(views);
    },
  });
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => clock,
    note: async (result: ActionNodeResult) => {
      notes.push(result);
    },
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  return { kind, cluster, sent, views, notes, context, sleeps, advance };
}

const forgets = (sent: Array<[string, string]>) =>
  sent.filter(([, command]) => command.startsWith('CLUSTER FORGET')).map(([id]) => id);

async function proposed(kind: NodeForgetKind) {
  const [draft] = await kind.discover('conn-1');
  return migrationCancelAction({
    connectionId: 'conn-1',
    kind: 'node_forget',
    findingKey: draft.findingKey,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
  });
}

describe('NodeForgetKind', () => {
  it('needs sign-in and every node reachable, and has no revert', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(false);
    expect(kind.gateChecks).toEqual({ clusterState: false, allNodesReachable: true });
    expect(kind.revert()).toBeNull();
  });

  it('caps support under Raft', async () => {
    const { kind } = setup({ raft: true });
    const support = await kind.support('conn-1');
    expect(support.issues.map((issue) => issue.reason)).toEqual(['raft']);
    expect(support.maxMode).toBe('observe');
  });

  describe('discover', () => {
    it('proposes forgetting the ghost on every live node that lists it', async () => {
      const { kind } = setup();
      const drafts = await kind.discover('conn-1');
      expect(drafts).toHaveLength(1);
      const [draft] = drafts;
      expect(draft.findingKey).toBe(`forget:${GHOST}`);
      expect(draft.title).toBe(`Forget ghost node ghost000 at ${ENDPOINT}`);
      expect(draft.reason).toContain(`${ENDPOINT} is node live0000 now, but 3 nodes still list`);
      expect(draft.nodeIds).toEqual(
        ['live00000000000000000000000000000000000aa', 'n2', 'n3'].sort(),
      );
      expect(draft.commands).toEqual([
        { nodeId: LIVE, address: ENDPOINT, command: `CLUSTER FORGET ${GHOST}` },
        { nodeId: 'n2', address: '10.0.0.2:6379', command: `CLUSTER FORGET ${GHOST}` },
        { nodeId: 'n3', address: '10.0.0.3:6379', command: `CLUSTER FORGET ${GHOST}` },
      ]);
      expect(draft.payload).toEqual({
        ghostId: GHOST,
        endpoint: ENDPOINT,
        liveId: LIVE,
        nodes: [
          { nodeId: LIVE, address: ENDPOINT },
          { nodeId: 'n2', address: '10.0.0.2:6379' },
          { nodeId: 'n3', address: '10.0.0.3:6379' },
        ],
      });
    });

    it('never dials the ghost, whose address is the live twin', async () => {
      const { kind, sent } = setup();
      await kind.discover('conn-1');
      expect(sent.map(([id]) => id)).not.toContain(GHOST);
    });

    it('waits until the finding has been held long enough', async () => {
      const { kind, cluster } = setup({ since: 1_000_000 - NODE_FORGET_HOLD_MS + 1 });
      expect(await kind.discover('conn-1')).toEqual([]);
      expect(cluster.readSlotMoves).not.toHaveBeenCalled();
    });

    it('covers only the nodes that still list the ghost', async () => {
      const { kind } = setup({ views: { n2: view('n2', null) } });
      const [draft] = await kind.discover('conn-1');
      expect(draft.commands.map((command) => command.nodeId)).toEqual([LIVE, 'n3']);
      expect(draft.nodeIds).toHaveLength(3);
      expect(draft.reason).toContain('2 nodes still list');
    });

    it.each([
      ['marked only as suspected', { n2: view('n2', { flags: 'master,fail?' }) }],
      ['owning slots', { n2: view('n2', { slots: '0-10' }) }],
      ['still followed by a replica', { n3: view('n3').replace(' n2 ', ` ${GHOST} `) }],
      [
        'forgotten everywhere',
        { [LIVE]: view(LIVE, null), n2: view('n2', null), n3: view('n3', null) },
      ],
      ['on a node that cannot be read', { n3: null }],
    ])('proposes nothing for a ghost %s', async (_name, views) => {
      const { kind } = setup({ views });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('accepts a ghost marked noaddr', async () => {
      const { kind } = setup({ views: { n2: view('n2', { flags: 'master,noaddr' }) } });
      expect(await kind.discover('conn-1')).toHaveLength(1);
    });

    it('proposes one action per ghost id of a finding', async () => {
      const other = 'ghost1111111111111111111111111111111111bb';
      const withTwo = (self: string) =>
        `${view(self)}\n${line({ id: other, address: ENDPOINT, flags: 'master,noaddr' })}`;
      const { kind } = setup({
        findings: [finding({ ghostIds: [GHOST, other] })],
        views: { [LIVE]: withTwo(LIVE), n2: withTwo('n2'), n3: withTwo('n3') },
      });
      const drafts = await kind.discover('conn-1');
      expect(drafts.map((draft) => draft.findingKey)).toEqual([
        `forget:${GHOST}`,
        `forget:${other}`,
      ]);
    });

    it('proposes nothing when the cluster cannot be read', async () => {
      const { kind, cluster } = setup();
      cluster.readSlotMoves.mockRejectedValue(new Error('no direct access'));
      expect(await kind.discover('conn-1')).toEqual([]);
    });
  });

  describe('validate', () => {
    it('passes while the picture is the same', async () => {
      const { kind } = setup();
      expect(await kind.validate(await proposed(kind))).toEqual([]);
    });

    it('goes stale when a node not covered starts listing the ghost', async () => {
      const { kind, views } = setup({ views: { n3: view('n3', null) } });
      const action = await proposed(kind);
      views.n3 = view('n3');
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: '10.0.0.3:6379 also lists ghost000, which this does not cover.',
        },
      ]);
    });

    it('goes stale when the ghost is gone', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      for (const id of [LIVE, 'n2', 'n3']) views[id] = view(id, null);
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: 'No node lists ghost000 any more.' },
      ]);
    });

    it('holds when a node cannot be read', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views.n2 = null;
      expect(await kind.validate(action)).toEqual([
        { kind: 'unknown', nodeId: 'n2', detail: 'Could not read CLUSTER NODES on 10.0.0.2:6379.' },
      ]);
    });

    it('holds when the cluster cannot be read', async () => {
      const { kind, cluster } = setup();
      const action = await proposed(kind);
      cluster.readSlotMoves.mockRejectedValue(new Error('down'));
      expect(await kind.validate(action)).toEqual([
        { kind: 'unknown', detail: 'Could not read the cluster nodes.' },
      ]);
    });
  });

  describe('execute', () => {
    it('forgets the ghost on every node and checks again after the ban', async () => {
      const { kind, sent, notes, context, sleeps } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result).toEqual({
        verified: true,
        warnings: [],
        nodes: [LIVE, 'n2', 'n3'].map((id) =>
          expect.objectContaining({ nodeId: id, status: 'done' }),
        ),
      });
      expect(forgets(sent)).toEqual([LIVE, 'n2', 'n3']);
      expect(notes.filter((note) => note.status === 'maybe_sent')).toHaveLength(3);
      expect(sleeps).toEqual([NODE_FORGET_RECHECK_MS]);
      expect(await kind.inPlace(action)).toBe(true);
    });

    it('skips a node that had already forgotten the ghost', async () => {
      const { kind, context } = setup({
        script: (args, id) =>
          id === 'n2' && args[1] === 'FORGET'
            ? { status: 'reply_error', message: `ERR Unknown node ${GHOST}` }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.nodes[1]).toMatchObject({
        status: 'skipped',
        message: 'The node had already forgotten ghost000.',
      });
      expect(result.nodes[2].status).toBe('done');
    });

    it("stops at a node that can't forget its primary", async () => {
      const { kind, sent, context } = setup({
        script: (args, id) =>
          id === LIVE && args[1] === 'FORGET'
            ? { status: 'reply_error', message: "ERR Can't forget my master!" }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.nodes).toEqual([
        expect.objectContaining({
          nodeId: LIVE,
          status: 'failed',
          message: "ERR Can't forget my master!",
        }),
      ]);
      expect(forgets(sent)).toEqual([LIVE]);
      expect((await kind.support('conn-1')).issues).toEqual([]);
    });

    it('stops at a refused command and remembers the refusal', async () => {
      const { kind, context } = setup({
        script: (args, id) =>
          id === 'n2' && args[1] === 'FORGET'
            ? {
                status: 'reply_error',
                message: "NOPERM this user has no permissions to run the 'cluster|forget' command",
              }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.nodes.map((each) => each.status)).toEqual(['done', 'failed']);
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });

    it('records a node that did not answer as maybe sent and stops', async () => {
      const { kind, sent, context } = setup({
        script: (args, id) =>
          id === LIVE && args[1] === 'FORGET'
            ? { status: 'maybe_sent', message: 'no answer' }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.nodes).toEqual([
        expect.objectContaining({ nodeId: LIVE, status: 'maybe_sent', message: 'no answer' }),
      ]);
      expect(forgets(sent)).toEqual([LIVE]);
    });

    it('stops when the 60-second window would run out', async () => {
      const { kind, sent, context, advance } = setup({
        script: (args, id) => {
          if (id === LIVE && args[1] === 'FORGET') advance(46_000);
          return undefined;
        },
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        [LIVE, 'done'],
        ['n2', 'not_sent'],
      ]);
      expect(result.nodes[1].message).toBe(
        'The 60 seconds in which every node must forget ghost000 would run out before this node; nothing was sent.',
      );
      expect(forgets(sent)).toEqual([LIVE]);
    });

    it('sends nothing when the read before sending took too long', async () => {
      const { kind, sent, context, cluster, advance } = setup();
      const action = await proposed(kind);
      cluster.readSlotMoves.mockImplementationOnce(async () => {
        advance(6_000);
        return { report: { jobViews: [], finishedJobs: [], failed: [] }, nodes: NODES };
      });
      const result = await kind.execute(action, context);
      expect(result.nodes.map((each) => each.status)).toEqual(['not_sent', 'not_sent', 'not_sent']);
      expect(forgets(sent)).toEqual([]);
    });

    it('sends nothing when the ghost became unsafe to forget', async () => {
      const { kind, sent, views, context } = setup();
      const action = await proposed(kind);
      views.n2 = view('n2', { slots: '0-10' });
      const result = await kind.execute(action, context);
      expect(result.nodes[0].message).toBe(
        '10.0.0.2:6379 shows ghost000 owning slots. Nothing was sent.',
      );
      expect(forgets(sent)).toEqual([]);
    });

    it('sends nothing when the cluster cannot be read', async () => {
      const { kind, cluster, context } = setup();
      const action = await proposed(kind);
      cluster.readSlotMoves.mockRejectedValueOnce(new Error('down'));
      const result = await kind.execute(action, context);
      expect(result.nodes[0].message).toBe(
        'Could not read the cluster nodes (down); nothing was sent.',
      );
    });

    it('fails verification when a node lists the ghost again after the ban', async () => {
      const { kind, views, context } = setup({
        // The ban ran out and a node that was not sent the command gossiped the id back to n3.
        onSleep: (current) => {
          current.n3 = view('n3');
        },
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(views.n3).toBe(view('n3'));
      expect(result.verified).toBe(false);
      expect(result.warnings).toEqual([
        '10.0.0.3:6379 lists ghost000 again: a node that was not sent CLUSTER FORGET still knew it and gossiped it back.',
      ]);
    });

    it('fails verification without waiting when a node still lists the ghost right after', async () => {
      const { kind, context, sleeps } = setup({
        script: (args, id) =>
          id === 'n2' && args[1] === 'FORGET' ? { status: 'replied', reply: 'OK' } : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.warnings[0]).toMatch(/^10\.0\.0\.2:6379 lists ghost000 again/);
      expect(sleeps).toEqual([]);
    });

    it('warns when the check after the sends cannot read a node', async () => {
      const { kind, views, context } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, {
        ...context,
        note: async (note) => {
          await context.note(note);
          if (note.nodeId === 'n3' && note.status === 'done') views.n2 = null;
        },
      });
      expect(result.verified).toBe(false);
      expect(result.warnings).toEqual(['Could not confirm that every node forgot ghost000.']);
    });
  });

  it('replaces an open proposal for the same ghost', async () => {
    const { kind } = setup();
    const action = await proposed(kind);
    const [draft] = await kind.discover('conn-1');
    expect(kind.replaces(action, draft)).toBe(true);
    expect(
      kind.replaces(action, {
        ...draft,
        payload: { ...(draft.payload as NodeForgetPayload), ghostId: 'other' },
      }),
    ).toBe(false);
  });
});
