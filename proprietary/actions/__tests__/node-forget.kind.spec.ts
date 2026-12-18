import type { ActionNodeResult, NodeForgetPayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { GhostMember } from '../../anomaly-detection/ghost-membership-detector';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { SharedSupportFacts } from '../action-support';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import {
  judgeGhost,
  NODE_FORGET_HOLD_MS,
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
  // A node outside the three above answers with its own line too.
  if (!lines.some((each) => each.id === self)) {
    lines.push({
      id: self,
      address: `10.0.0.${self.slice(1)}:6379`,
      flags: 'myself,slave',
      master: 'n2',
    });
  }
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
    nodes?: SlotMoveNode[];
    shared?: Partial<SharedSupportFacts>;
  } = {},
) {
  let clock = 1_000_000;
  // What the detector holds; a test empties it to drop the finding.
  const findings = options.findings ?? [finding()];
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
      findings.map((each) => ({
        finding: each,
        since: options.since ?? clock - NODE_FORGET_HOLD_MS,
      })),
    ),
    isRaftCluster: jest.fn((_connectionId: string) =>
      options.raft === undefined ? false : options.raft,
    ),
    readClusterMembers: jest.fn(async (_connectionId: string) => options.nodes ?? NODES),
    readPlacementPrimaries: jest.fn(
      async (_connectionId: string): Promise<PlacementPrimaryRead[] | null> => [],
    ),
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
      ...options.shared,
    }),
    clusterEnabled: () => true,
    flag: () => true,
  };
  const kind = new NodeForgetKind({ cluster, support, now: () => clock });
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
  return { kind, cluster, sent, views, notes, context, advance, findings };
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

  it('stops at Observe on an agent connection, which cannot read every node', async () => {
    const { kind } = setup({ shared: { agent: true } });
    const support = await kind.support('conn-1');
    expect(support.issues.map((issue) => issue.reason)).toEqual([
      'agent_connection',
      'needs_node_access',
    ]);
    expect(support.maxMode).toBe('observe');
  });

  it('passes the primaries INFO server to the managed-service check', async () => {
    const { cluster } = setup();
    const serverInfo = { redis_version: '7.2.4' };
    cluster.readPlacementPrimaries.mockResolvedValue([
      { serverInfo } as unknown as PlacementPrimaryRead,
    ]);
    const shared = jest.fn(() => ({
      connected: true,
      managedProvider: null,
      agent: false,
      memoryStorage: false,
      signIn: true,
    }));
    const withSpy = new NodeForgetKind({
      cluster,
      support: { shared, clusterEnabled: () => true, flag: () => true },
    });
    await withSpy.support('conn-1');
    expect(shared).toHaveBeenLastCalledWith('conn-1', [serverInfo]);
  });

  it('stops at Observe when the primaries cannot be read to rule out a managed service', async () => {
    const { kind, cluster } = setup();
    cluster.readPlacementPrimaries.mockRejectedValue(new Error('timeout'));
    const support = await kind.support('conn-1');
    expect(support.issues.map((issue) => issue.reason)).toEqual(['server_version']);
    expect(support.maxMode).toBe('observe');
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
      expect(draft.findingKey).toMatch(new RegExp(`^forget:${GHOST}:[0-9a-f]{12}:[0-9a-f]{12}$`));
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
        ghostIds: [GHOST],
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
      expect(cluster.readClusterMembers).not.toHaveBeenCalled();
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

    it('proposes nothing for a ghost marked only noaddr, as a moved live node is', async () => {
      const { kind } = setup({ views: { n2: view('n2', { flags: 'master,noaddr' }) } });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('proposes nothing while another member is marked failed', async () => {
      const { kind, sent } = setup({
        nodes: [...NODES, node('n4', 'replica', '10.0.0.4:6379', 'failed')],
      });
      expect(await kind.discover('conn-1')).toEqual([]);
      expect(sent.map(([id]) => id)).not.toContain('n4');
    });

    it('gives a new key when the members change, even with the same listers', async () => {
      const first = await setup().kind.discover('conn-1');
      const second = await setup({
        nodes: [...NODES, node('n4', 'replica', '10.0.0.4:6379')],
        views: { n4: view('n4', null) },
      }).kind.discover('conn-1');
      expect(first[0].commands).toEqual(second[0].commands);
      expect(first[0].findingKey).not.toBe(second[0].findingKey);
    });

    it('gives a new key when other nodes list the ghost', async () => {
      const first = await setup().kind.discover('conn-1');
      const second = await setup({ views: { n2: view('n2', null) } }).kind.discover('conn-1');
      expect(first[0].findingKey).not.toBe(second[0].findingKey);
    });

    it('proposes one action per ghost id of a finding', async () => {
      const other = 'ghost1111111111111111111111111111111111bb';
      const withTwo = (self: string) =>
        `${view(self)}\n${line({ id: other, address: ENDPOINT, flags: 'master,fail' })}`;
      const { kind } = setup({
        findings: [finding({ ghostIds: [GHOST, other] })],
        views: { [LIVE]: withTwo(LIVE), n2: withTwo('n2'), n3: withTwo('n3') },
      });
      const drafts = await kind.discover('conn-1');
      expect(drafts.map((draft) => (draft.payload as NodeForgetPayload).ghostId)).toEqual([
        GHOST,
        other,
      ]);
      expect(drafts.map((draft) => (draft.payload as NodeForgetPayload).ghostIds)).toEqual([
        [GHOST, other].sort(),
        [GHOST, other].sort(),
      ]);
    });

    it('never dials a second ghost at the same address while the seed marks it failed', async () => {
      const other = 'ghost1111111111111111111111111111111111bb';
      const withTwo = (self: string) =>
        `${view(self)}\n${line({ id: other, address: ENDPOINT, flags: 'master,fail' })}`;
      const { kind, sent } = setup({
        findings: [finding({ ghostIds: [GHOST, other] })],
        nodes: [...NODES, node(other, 'master', ENDPOINT, 'failed')],
        views: { [LIVE]: withTwo(LIVE), n2: withTwo('n2'), n3: withTwo('n3') },
      });
      expect(await kind.discover('conn-1')).toHaveLength(2);
      expect(sent.map(([id]) => id)).not.toContain(other);
    });

    it('holds while a ghost id is up in the seed view: it is read and answers as another node', async () => {
      const other = 'ghost1111111111111111111111111111111111bb';
      const { kind } = setup({
        findings: [finding({ ghostIds: [GHOST, other] })],
        nodes: [...NODES, node(other, 'master', ENDPOINT, 'suspect')],
        views: { [other]: view(LIVE) },
      });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('proposes nothing when no live node is at the address the ghost was found at', async () => {
      const { kind } = setup({ findings: [finding({ endpoint: '10.0.0.99:6379' })] });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('still proposes when a node shows the ghost without an address, as after meeting the new node', async () => {
      const { kind } = setup({
        views: { n2: view('n2', { address: ':0', flags: 'master,fail,noaddr' }) },
      });
      expect(await kind.discover('conn-1')).toHaveLength(1);
    });

    it('remembers a refused ban read as an ACL issue', async () => {
      const { kind, context } = setup({
        script: (args) =>
          args[1] === 'GET' && args[2] === 'cluster-blacklist-ttl'
            ? {
                status: 'reply_error',
                message: "NOPERM this user has no permissions to run the 'config|get' command",
              }
            : undefined,
      });
      const action = await proposed(kind);
      await kind.execute(action, context);
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });
    it('proposes nothing while a slot migration points at the ghost', () => {
      const lines = MetricsParser.parseClusterNodes(view('n2'));
      lines.find((each) => each.id === 'n2')!.migratingSlots = [
        { slot: 5461, targetNodeId: GHOST },
      ];
      const views = new Map([
        [LIVE, MetricsParser.parseClusterNodes(view(LIVE))],
        ['n2', lines],
        ['n3', MetricsParser.parseClusterNodes(view('n3'))],
      ]);
      const judged = judgeGhost(
        GHOST,
        {
          live: NODES.filter((each) => each.id !== GHOST),
          views,
          unreadable: new Map(),
          unlisted: [],
        },
        ENDPOINT,
      );
      expect(judged).toEqual({
        ok: false,
        blocker: {
          kind: 'stale',
          detail: '10.0.0.2:6379 has a slot migration open with ghost000. Close it first.',
        },
      });
    });
    it('proposes nothing while any node marks another member failed', async () => {
      const { kind } = setup({
        views: {
          n3: view('n3').replace('10.0.0.2:6379@16379 master ', '10.0.0.2:6379@16379 master,fail '),
        },
      });
      expect(await kind.discover('conn-1')).toEqual([]);
    });
    it('lets a failed read reach the proposer, which leaves open proposals alone', async () => {
      const { kind, cluster } = setup();
      cluster.readClusterMembers.mockRejectedValue(new Error('no direct access'));
      await expect(kind.discover('conn-1')).rejects.toThrow('no direct access');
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

    it('holds, not expires, while the detector does not report the ghost, as after a restart', async () => {
      const { kind, findings } = setup();
      const action = await proposed(kind);
      findings.length = 0;
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail:
            'The ghost membership check does not report ghost000 as a node replaced at its address right now.',
        },
      ]);
    });

    it('goes stale when a member left the cluster after the proposal', async () => {
      const { kind } = setup();
      const action = await proposed(kind);
      action.nodeIds = [...action.nodeIds, 'n9'];
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: 'n9 left the cluster after this was proposed.' },
      ]);
    });

    it('holds while a node answers as another node', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views.n2 = view('n3');
      expect(await kind.validate(action)).toEqual([
        { kind: 'unknown', nodeId: 'n2', detail: '10.0.0.2:6379 answered as node n3, not n2.' },
      ]);
    });

    it('holds while another node lists a member the node list does not have', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views.n3 = `${view('n3')}\n${line({ id: 'n9', address: '10.0.0.9:6379', flags: 'slave', master: 'n2' })}`;
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail:
            "Other nodes list n9, which the cluster's node list does not have yet, so BetterDB cannot check every node.",
        },
      ]);
    });

    it('goes stale when a node joined after the proposal', async () => {
      const { kind } = setup();
      const action = await proposed(kind);
      action.nodeIds = action.nodeIds.filter((id) => id !== 'n3');
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: '10.0.0.3:6379 joined the cluster after this was proposed.' },
      ]);
    });

    it('holds while another member is marked failed', async () => {
      const { kind, cluster } = setup();
      const action = await proposed(kind);
      cluster.readClusterMembers.mockResolvedValue([
        ...NODES,
        node('n4', 'replica', '10.0.0.4:6379', 'failed'),
      ]);
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          nodeId: 'n4',
          detail:
            '10.0.0.4:6379 is marked failed, so BetterDB cannot check whether it still lists ghost000.',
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
        {
          kind: 'unknown',
          nodeId: 'n2',
          detail: 'Could not read CLUSTER NODES on 10.0.0.2:6379 (unreachable).',
        },
      ]);
    });

    it('holds when the cluster cannot be read', async () => {
      const { kind, cluster } = setup();
      const action = await proposed(kind);
      cluster.readClusterMembers.mockRejectedValue(new Error('down'));
      expect(await kind.validate(action)).toEqual([
        { kind: 'unknown', detail: 'Could not read the cluster nodes.' },
      ]);
    });
  });

  describe('execute', () => {
    it('forgets the ghost on every node and reads every node right after', async () => {
      const { kind, sent, notes, context } = setup();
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

    it("records a node that can't forget its primary as failed; the others are still sent", async () => {
      const { kind, sent, context } = setup({
        script: (args, id) =>
          id === LIVE && args[1] === 'FORGET'
            ? { status: 'reply_error', message: "ERR Can't forget my master!" }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({
          nodeId: LIVE,
          status: 'failed',
          message: "ERR Can't forget my master!",
        }),
      );
      expect(forgets(sent)).toEqual([LIVE, 'n2', 'n3']);
      expect(result.nodes.slice(1).map((each) => each.status)).toEqual(['done', 'done']);
      expect((await kind.support('conn-1')).issues).toEqual([]);
    });

    it('sends nothing to a node that started listing the ghost after approval', async () => {
      const { kind, sent, views, context } = setup({ views: { n3: view('n3', null) } });
      const action = await proposed(kind);
      views.n3 = view('n3');
      const result = await kind.execute(action, context);
      expect(result.nodes.map((each) => each.status)).toEqual(['not_sent', 'not_sent']);
      expect(result.nodes[0].message).toBe(
        '10.0.0.3:6379 also lists ghost000, which this does not cover. Nothing was sent.',
      );
      expect(forgets(sent)).toEqual([]);
    });

    it('sends nothing once the detector no longer reports the ghost', async () => {
      const { kind, sent, findings, context } = setup();
      const action = await proposed(kind);
      findings.length = 0;
      const result = await kind.execute(action, context);
      expect(result.nodes.every((each) => each.status === 'not_sent')).toBe(true);
      expect(forgets(sent)).toEqual([]);
    });

    it('sends nothing when recording the sends ran past three quarters of the ban', async () => {
      const { kind, sent, context, advance } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, {
        ...context,
        note: async (note) => {
          await context.note(note);
          if (note.nodeId === 'n2' && note.status === 'maybe_sent') advance(46_000);
        },
      });
      expect(result.nodes.map((each) => each.status)).toEqual(['not_sent', 'not_sent', 'not_sent']);
      expect(result.nodes[0].message).toBe(
        'Recording the sends took too long to forget ghost000 on every node inside its 60-second ban; nothing was sent.',
      );
      expect(forgets(sent)).toEqual([]);
    });

    it('sends nothing when a node will not say how long its ban lasts', async () => {
      const { kind, sent, context } = setup({
        script: (args, id) =>
          args[1] === 'GET' && args[2] === 'cluster-blacklist-ttl' && id === 'n3'
            ? { status: 'reply_error', message: 'NOPERM' }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.nodes[0].message).toBe(
        'Could not read cluster-blacklist-ttl on 10.0.0.3:6379, so BetterDB cannot tell how long its ban lasts; nothing was sent.',
      );
      expect(forgets(sent)).toEqual([]);
    });

    it('remembers a refused CLUSTER NODES as an ACL issue', async () => {
      const { kind } = setup({
        script: (args, id) =>
          id === 'n2' && args[1] === 'NODES'
            ? {
                status: 'reply_error',
                message: "NOPERM this user has no permissions to run the 'cluster|nodes' command",
              }
            : undefined,
      });
      expect(await kind.discover('conn-1')).toEqual([]);
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });

    it('fits the sends inside a shorter cluster-blacklist-ttl', async () => {
      const { kind, sent, context, advance } = setup({
        script: (args, id) =>
          args[1] === 'GET' && args[2] === 'cluster-blacklist-ttl'
            ? { status: 'replied', reply: ['cluster-blacklist-ttl', id === 'n2' ? '8' : '60'] }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, {
        ...context,
        note: async (note) => {
          await context.note(note);
          if (note.nodeId === 'n3' && note.status === 'maybe_sent') advance(7_000);
        },
      });
      expect(result.nodes[0].message).toBe(
        'Recording the sends took too long to forget ghost000 on every node inside its 8-second ban; nothing was sent.',
      );
      expect(forgets(sent)).toEqual([]);
    });

    it('sends to every node at once, each after its note', async () => {
      const { kind, notes, sent, context } = setup();
      const action = await proposed(kind);
      await kind.execute(action, context);
      const firstSend = sent.findIndex(([, command]) => command.startsWith('CLUSTER FORGET'));
      expect(firstSend).toBeGreaterThan(-1);
      expect(
        notes.filter((note) => note.status === 'maybe_sent').map((note) => note.nodeId),
      ).toEqual([LIVE, 'n2', 'n3']);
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
      expect(result.nodes.map((each) => each.status)).toEqual(['done', 'failed', 'done']);
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });

    it('records a node that did not answer as maybe sent, the others still sent', async () => {
      const { kind, sent, context } = setup({
        script: (args, id) =>
          id === LIVE && args[1] === 'FORGET'
            ? { status: 'maybe_sent', message: 'no answer' }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({ nodeId: LIVE, status: 'maybe_sent', message: 'no answer' }),
      );
      expect(result.nodes.slice(1).map((each) => each.status)).toEqual(['done', 'done']);
      expect(forgets(sent)).toEqual([LIVE, 'n2', 'n3']);
    });

    it('records a planned node that no longer lists the ghost as skipped', async () => {
      const { kind, views, context, sent } = setup();
      const action = await proposed(kind);
      views.n3 = view('n3', null);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(true);
      expect(result.nodes.find((each) => each.nodeId === 'n3')).toMatchObject({
        status: 'skipped',
        message: 'The node no longer listed ghost000; nothing was sent.',
      });
      expect(forgets(sent)).toEqual([LIVE, 'n2']);
    });

    it('sends nothing when the read before sending took too long', async () => {
      const { kind, sent, context, cluster, advance } = setup();
      const action = await proposed(kind);
      cluster.readClusterMembers.mockImplementationOnce(async () => {
        advance(16_000);
        return NODES;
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
      cluster.readClusterMembers.mockRejectedValueOnce(new Error('down'));
      const result = await kind.execute(action, context);
      expect(result.nodes[0].message).toBe(
        'Could not read the cluster nodes (down); nothing was sent.',
      );
    });

    it('fails verification when a node still lists the ghost right after', async () => {
      const { kind, context } = setup({
        script: (args, id) =>
          id === 'n2' && args[1] === 'FORGET' ? { status: 'replied', reply: 'OK' } : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.warnings).toEqual([
        '10.0.0.2:6379 still lists ghost000 right after the sends: a node still knew it and gossiped it back.',
      ]);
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

    it('cannot say whether the change is in place when a node cannot be read', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views.n2 = null;
      expect(await kind.inPlace(action)).toBeNull();
    });
  });

  it('replaces an open proposal for the same ghost on other nodes', async () => {
    const { kind } = setup();
    const action = await proposed(kind);
    const [same] = await kind.discover('conn-1');
    expect(kind.replaces(action, same)).toBe(false);
    const [draft] = await setup({ views: { n2: view('n2', null) } }).kind.discover('conn-1');
    expect(kind.replaces(action, draft)).toBe(true);
    expect(
      kind.replaces(action, {
        ...draft,
        payload: { ...(draft.payload as NodeForgetPayload), ghostId: 'other' },
      }),
    ).toBe(false);
  });
});
