import type { ActionNodeResult, PrimaryDemotePayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import {
  PRIMARY_DEMOTE_HOLD_MS,
  PrimaryDemoteKind,
  type PrimaryDemoteClusterPort,
} from '../kinds/primary-demote.kind';
import { migrationCancelAction } from './action-fixtures';

// Hex ids: CLUSTER NODES migration markers only parse with them.
const EMPTY = 'a'.repeat(40);
const OWNER = 'b'.repeat(40);
const REPLICA = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const TARGET = 'e'.repeat(40);

const NOW = 1_000_000;

const node = (
  id: string,
  role: 'master' | 'replica',
  address: string,
  state: SlotMoveNode['state'] = 'healthy',
): SlotMoveNode => ({ id, role, state, slots: [], address: `${address}@16379` });

const NODES: SlotMoveNode[] = [
  node(EMPTY, 'master', '10.0.0.2:6379'),
  node(OWNER, 'master', '10.0.0.8:6379'),
  node(REPLICA, 'replica', '10.0.0.6:6379'),
  node(OTHER, 'master', '10.0.0.3:6379'),
];

interface Lines {
  emptyFlags?: string;
  emptyMaster?: string;
  emptySlots?: string;
  emptyEpoch?: number;
  ownerFlags?: string;
  ownerEpoch?: number;
  ownerMarkers?: string;
  // Whether the empty node lists the owner at all.
  ownerKnown?: boolean;
  extra?: string;
}

// What `self` sees in CLUSTER NODES, in the valkey#2261 state read on Valkey 9.2.2: the empty
// node gave up slots 0-5460 to the owner and stayed a primary in its shard.
function view(self: string, lines: Lines = {}): string {
  const mine = (id: string, flags: string) => (id === self ? `myself,${flags}` : flags);
  return [
    `${EMPTY} 10.0.0.2:6379@16379 ${mine(EMPTY, lines.emptyFlags ?? 'master')} ${lines.emptyMaster ?? '-'} 0 0 ${lines.emptyEpoch ?? 1} connected${lines.emptySlots ? ` ${lines.emptySlots}` : ''}`,
    ...(self !== EMPTY || lines.ownerKnown !== false
      ? [
          `${OWNER} 10.0.0.8:6379@16379 ${mine(OWNER, lines.ownerFlags ?? 'master')} - 0 0 ${lines.ownerEpoch ?? 8} connected 0-5460${self === OWNER && lines.ownerMarkers ? ` ${lines.ownerMarkers}` : ''}`,
        ]
      : []),
    `${REPLICA} 10.0.0.6:6379@16379 ${mine(REPLICA, 'slave')} ${OWNER} 0 0 8 connected`,
    `${OTHER} 10.0.0.3:6379@16379 ${mine(OTHER, 'master')} - 0 0 2 connected 5461-16383`,
    ...(lines.extra ? [lines.extra] : []),
  ].join('\n');
}

// CLUSTER SHARDS as the server sends it: one shard with two nodes of role master.
const SHARDS_2261 = [
  [
    'slots',
    [0, 5460],
    'nodes',
    [
      ['id', OWNER, 'role', 'master', 'replication-offset', 5000],
      ['id', REPLICA, 'role', 'replica', 'replication-offset', 5000],
      ['id', EMPTY, 'role', 'master', 'replication-offset', 0],
    ],
    'id',
    'shard-1',
  ],
  ['slots', [5461, 16383], 'nodes', [['id', OTHER, 'role', 'master']], 'id', 'shard-2'],
];

const FOLLOWING = { emptyFlags: 'slave', emptyMaster: OWNER };

function setup(
  options: {
    lines?: Lines;
    views?: Record<string, string | null>;
    findings?: ReturnType<PrimaryDemoteClusterPort['emptyShardPrimaries']>;
    jobs?: { sourceNodeId: string; targetNodeId: string }[];
    jobsRead?: string[];
    nodes?: SlotMoveNode[];
    shards?: unknown[];
    keyspace?: string;
    // master_link_status after the command; 'up' by default.
    link?: string;
    script?: (args: readonly string[], nodeId: string) => NodeCommandCall | undefined;
  } = {},
) {
  const lines = { ...options.lines };
  const views: Record<string, string | null> = {
    [EMPTY]: view(EMPTY, lines),
    [OWNER]: view(OWNER, lines),
    [REPLICA]: view(REPLICA, lines),
    [OTHER]: view(OTHER, lines),
    ...options.views,
  };
  const findings = options.findings ?? [
    {
      nodeId: EMPTY,
      address: '10.0.0.2:6379@16379',
      ownerId: OWNER,
      ownerAddress: '10.0.0.8:6379@16379',
      shardId: 'shard-1',
      nodeEpoch: 1,
      ownerEpoch: 8,
      since: NOW - PRIMARY_DEMOTE_HOLD_MS,
    },
  ];
  let clock = NOW;
  const sent: Array<[string, string]> = [];
  const cluster: jest.Mocked<PrimaryDemoteClusterPort> = {
    emptyShardPrimaries: jest.fn((_connectionId: string) => findings),
    isRaftCluster: jest.fn((_connectionId: string) => false),
    readSlotMoves: jest.fn(async (_connectionId: string) => ({
      report: {
        jobViews: options.jobs ?? [],
        finishedJobs: [],
        failed: [],
        ...(options.jobsRead ? { complete: false, jobsReadNodeIds: options.jobsRead } : {}),
      },
      nodes: options.nodes ?? NODES,
    })),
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
      if (args[1] === 'SHARDS') return { status: 'replied', reply: options.shards ?? SHARDS_2261 };
      if (args[0] === 'INFO' && args[1] === 'keyspace') {
        return { status: 'replied', reply: `# Keyspace\r\n${options.keyspace ?? ''}` };
      }
      if (args[0] === 'INFO' && args[1] === 'replication') {
        return {
          status: 'replied',
          reply: `# Replication\r\nrole:slave\r\nmaster_link_status:${options.link ?? 'up'}\r\n`,
        };
      }
      if (args[1] === 'REPLICATE') {
        // The node takes the owner as its primary right away.
        views[EMPTY] = view(EMPTY, { ...lines, ...FOLLOWING });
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
  const kind = new PrimaryDemoteKind({
    cluster,
    support,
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
  return { kind, cluster, sent, views, findings, context, notes };
}

const replicates = (sent: Array<[string, string]>) =>
  sent.filter(([, command]) => command.startsWith('CLUSTER REPLICATE'));

async function proposed(kind: PrimaryDemoteKind) {
  const [draft] = await kind.discover('conn-1');
  return migrationCancelAction({
    connectionId: 'conn-1',
    kind: 'primary_demote',
    findingKey: draft.findingKey,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
  });
}

describe('PrimaryDemoteKind', () => {
  it('needs sign-in, may run on Auto, has no revert, and does not need every node reachable', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(false);
    expect(kind.modeCeiling).toBe('auto');
    expect(kind.gateChecks).toEqual({ clusterState: false, allNodesReachable: false });
    expect(kind.revert()).toBeNull();
  });

  describe('discover', () => {
    it('proposes making the empty primary a replica of the owner of its shard', async () => {
      const { kind } = setup();
      const [draft] = await kind.discover('conn-1');
      expect(draft.title).toBe('Make 10.0.0.2:6379 a replica of 10.0.0.8:6379');
      expect(draft.reason).toContain('Its configEpoch is 1, lower than 8 of 10.0.0.8:6379.');
      expect(draft.reason).toContain('valkey#2261');
      expect(draft.reason).toContain('refuses the command on a node that owns slots or holds keys');
      expect(draft.reason).toContain('full sync');
      expect(draft.reason).toContain('There is no revert');
      expect(draft.nodeIds).toEqual([EMPTY, OWNER]);
      expect(draft.commands.map((each) => [each.nodeId, each.command])).toEqual([
        [EMPTY, `CLUSTER REPLICATE ${OWNER}`],
      ]);
      expect(draft.payload).toEqual({
        nodeId: EMPTY,
        address: '10.0.0.2:6379',
        ownerId: OWNER,
        ownerAddress: '10.0.0.8:6379',
        shardId: 'shard-1',
        nodeEpoch: 1,
        ownerEpoch: 8,
      });
      expect(draft.findingKey).toMatch(new RegExp(`^demote:${EMPTY}:${OWNER}:[0-9a-f]{12}$`));
    });

    it('waits 30 seconds from the first sighting of the pair', async () => {
      const early = setup();
      early.findings[0].since = NOW - PRIMARY_DEMOTE_HOLD_MS + 1;
      expect(await early.kind.discover('conn-1')).toEqual([]);
      expect(early.cluster.readSlotMoves).not.toHaveBeenCalled();
      const held = setup();
      expect(await held.kind.discover('conn-1')).toHaveLength(1);
    });

    it('gives a new key when the members change', async () => {
      const [first] = await setup().kind.discover('conn-1');
      const [second] = await setup({
        nodes: [...NODES, node('f'.repeat(40), 'replica', '10.0.0.4:6379')],
      }).kind.discover('conn-1');
      expect(first.findingKey).not.toBe(second.findingKey);
    });

    it.each<[string, Parameters<typeof setup>[0]]>([
      ['the two epochs are equal', { lines: { emptyEpoch: 8 } }],
      ['the empty node has the higher epoch', { lines: { emptyEpoch: 9 } }],
      ['the node holds keys', { keyspace: 'db0:keys=3,expires=0,avg_ttl=0\r\n' }],
      [
        'the node has a replica of its own',
        {
          lines: {
            extra: `${'f'.repeat(40)} 10.0.0.9:6379@16379 slave ${EMPTY} 0 0 1 connected`,
          },
        },
      ],
      ["the node's own view lacks the owner", { lines: { ownerKnown: false } }],
      ['the node answers as another node', { views: { [EMPTY]: view(OTHER) } }],
      ['the owner answers as another node', { views: { [OWNER]: view(OTHER) } }],
      ['the node cannot be read', { views: { [EMPTY]: null } }],
      ['the node owns slots', { lines: { emptySlots: '0-10' } }],
      ['the node is a replica now', { lines: FOLLOWING }],
      ['the owner is migrating a slot', { lines: { ownerMarkers: `[100->-${TARGET}]` } }],
      [
        'a slot migration of the owner is running',
        { jobs: [{ sourceNodeId: OWNER, targetNodeId: OTHER }] },
      ],
      ['the slot migrations of the owner could not be read', { jobsRead: [OTHER] }],
      [
        'the node is marked failed',
        { nodes: [node(EMPTY, 'master', '10.0.0.2:6379', 'failed'), ...NODES.slice(1)] },
      ],
      [
        'the node marks the owner failed',
        {
          views: {
            [EMPTY]: view(EMPTY).replace(' master - 0 0 8', ' master,fail - 0 0 8'),
          },
        },
      ],
      [
        'the two are not in one shard',
        {
          shards: [
            ['slots', [0, 5460], 'nodes', [['id', OWNER, 'role', 'master']], 'id', 'shard-1'],
            ['slots', [], 'nodes', [['id', EMPTY, 'role', 'master']], 'id', 'shard-3'],
          ],
        },
      ],
      ['the detector reports nothing', { findings: [] }],
    ])('proposes nothing when %s', async (_name, options) => {
      const { kind, sent } = setup(options);
      expect(await kind.discover('conn-1')).toEqual([]);
      expect(replicates(sent)).toEqual([]);
    });

    it('lets a failed read reach the proposer', async () => {
      const { kind, cluster } = setup();
      cluster.readSlotMoves.mockRejectedValue(new Error('no direct access'));
      await expect(kind.discover('conn-1')).rejects.toThrow('no direct access');
    });

    it('remembers a refused CLUSTER NODES as an ACL issue', async () => {
      const { kind } = setup({
        script: (args, id) =>
          id === EMPTY && args[1] === 'NODES'
            ? {
                status: 'reply_error',
                message: "NOPERM this user has no permissions to run the 'cluster|nodes' command",
              }
            : undefined,
      });
      expect(await kind.discover('conn-1')).toEqual([]);
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });
  });

  describe('validate', () => {
    it('passes while the picture is the same', async () => {
      const { kind } = setup();
      expect(await kind.validate(await proposed(kind))).toEqual([]);
    });

    it('waits, not expires, while the detector does not report the pair', async () => {
      const { kind, findings } = setup();
      const action = await proposed(kind);
      findings.length = 0;
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail: `The empty primary check does not report ${EMPTY.slice(0, 8)} in the shard of ${OWNER.slice(0, 8)} right now.`,
        },
      ]);
    });

    it('waits while the pair has been seen for less than 30 seconds', async () => {
      const { kind, findings } = setup();
      const action = await proposed(kind);
      findings[0].since = NOW - 1_000;
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail: '10.0.0.2:6379 has been an empty primary for less than 30 seconds.',
        },
      ]);
    });

    it('goes stale when the node holds keys', async () => {
      const { kind, cluster } = setup();
      const action = await proposed(kind);
      cluster.callNode.mockImplementation(async (_connectionId, target, args) =>
        args[1] === 'keyspace'
          ? { status: 'replied', reply: '# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0\r\n' }
          : {
              status: 'replied',
              reply: args[1] === 'SHARDS' ? SHARDS_2261 : view(target.id),
            },
      );
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: '10.0.0.2:6379 holds keys.' },
      ]);
    });

    it('goes stale when the epochs are no longer ordered', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[EMPTY] = view(EMPTY, { emptyEpoch: 8 });
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: '10.0.0.2:6379 has configEpoch 8, not lower than 8 of 10.0.0.8:6379.',
        },
      ]);
    });

    it('goes stale once the node is a replica', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[EMPTY] = view(EMPTY, FOLLOWING);
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: '10.0.0.2:6379 is a replica now.' },
      ]);
    });

    it('holds while a migration touches the owner', async () => {
      const { kind, cluster } = setup();
      const action = await proposed(kind);
      cluster.readSlotMoves.mockResolvedValue({
        report: {
          jobViews: [{ sourceNodeId: OTHER, targetNodeId: OWNER }],
          finishedJobs: [],
          failed: [],
        },
        nodes: NODES,
      });
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          nodeId: OWNER,
          detail: 'A slot migration of 10.0.0.8:6379 is running.',
        },
      ]);
    });

    it('holds when a reply comes from another node than the one asked', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[OWNER] = view(OTHER);
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          nodeId: OWNER,
          detail: `10.0.0.8:6379 answered as node ${OTHER.slice(0, 8)}, not ${OWNER.slice(0, 8)}.`,
        },
      ]);
    });
  });

  describe('execute', () => {
    it('sends CLUSTER REPLICATE to the node only and verifies it follows the owner in sync', async () => {
      const { kind, sent, context, notes } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result).toEqual({
        verified: true,
        warnings: [],
        nodes: [
          expect.objectContaining({
            nodeId: EMPTY,
            address: '10.0.0.2:6379',
            status: 'done',
            message: 'Following 10.0.0.8:6379, in sync.',
            before: 'primary with no slots',
            after: 'replica of 10.0.0.8:6379',
          }),
        ],
      });
      expect(replicates(sent)).toEqual([[EMPTY, `CLUSTER REPLICATE ${OWNER}`]]);
      // Nothing but reads goes to the owner.
      expect(sent.filter(([id]) => id === OWNER).map(([, command]) => command)).toEqual(
        expect.arrayContaining(['CLUSTER NODES', 'CLUSTER SHARDS']),
      );
      expect(
        sent.filter(
          ([id, command]) =>
            id === OWNER && command !== 'CLUSTER NODES' && command !== 'CLUSTER SHARDS',
        ),
      ).toEqual([]);
      expect(notes[0].message).toBe('The command was sent; its answer is not recorded yet.');
      expect(await kind.inPlace(action)).toBe(true);
    });

    it('is verified while the replica is still syncing a minute later', async () => {
      const { kind, context, sent } = setup({ link: 'down' });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(true);
      expect(result.nodes[0]).toMatchObject({
        status: 'done',
        message: 'Following 10.0.0.8:6379, still syncing.',
      });
      // Once a second for a minute: the reads stop there.
      const reads = sent.filter(([id, command]) => id === EMPTY && command === 'INFO replication');
      expect(reads.length).toBeGreaterThan(50);
      expect(reads.length).toBeLessThanOrEqual(61);
    });

    it('reads the link status only after a read from the node that shows it following', async () => {
      let replicated = false;
      let links = 0;
      const { kind, context, sent } = setup({
        script: (args, nodeId) => {
          if (args[1] === 'REPLICATE') replicated = true;
          // After the first look at the link, the node can no longer be read, while the
          // address answers that the link is up.
          if (replicated && nodeId === EMPTY && args[1] === 'NODES' && links > 0) {
            return { status: 'not_sent', message: 'unreachable' };
          }
          if (args[0] === 'INFO' && args[1] === 'replication') {
            links += 1;
            return {
              status: 'replied',
              reply: `# Replication\r\nmaster_link_status:${links === 1 ? 'down' : 'up'}\r\n`,
            };
          }
          return undefined;
        },
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(true);
      expect(result.nodes[0]).toMatchObject({
        status: 'done',
        message: 'Following 10.0.0.8:6379, still syncing.',
      });
      expect(sent.filter(([, command]) => command === 'INFO replication')).toHaveLength(1);
    });

    it('is not verified when the node does not follow the owner within a minute', async () => {
      const { kind, context } = setup({
        script: (args) =>
          args[1] === 'REPLICATE' ? { status: 'replied', reply: 'OK' } : undefined,
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.verified).toBe(false);
      expect(result.warnings).toEqual([
        '10.0.0.2:6379 did not show as a replica of 10.0.0.8:6379 within 60 seconds.',
      ]);
    });

    it('stops at a refusal and shows it as Valkey gave it', async () => {
      const refusal = 'ERR To set a master the node must be empty and without assigned slots.';
      const { kind, context, sent } = setup({
        script: (args) =>
          args[1] === 'REPLICATE' ? { status: 'reply_error', message: refusal } : undefined,
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result).toEqual({
        verified: false,
        warnings: [],
        nodes: [expect.objectContaining({ status: 'failed', message: refusal })],
      });
      expect(replicates(sent)).toHaveLength(1);
      // The run stops there: the node is not read again.
      const afterSend = sent.slice(sent.findIndex(([, command]) => command.includes('REPLICATE')));
      expect(afterSend).toHaveLength(1);
      expect((await kind.support('conn-1')).issues).toEqual([]);
    });

    it('remembers a refused CLUSTER REPLICATE as an ACL issue', async () => {
      const { kind, context } = setup({
        script: (args) =>
          args[1] === 'REPLICATE'
            ? {
                status: 'reply_error',
                message:
                  "NOPERM this user has no permissions to run the 'cluster|replicate' command",
              }
            : undefined,
      });
      const result = await kind.execute(await proposed(kind), context);
      expect(result.nodes[0].status).toBe('failed');
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });

    it('sends nothing once the node holds keys', async () => {
      const action = await proposed(setup().kind);
      const { kind, context, sent } = setup({ keyspace: 'db3:keys=7,expires=0,avg_ttl=0\r\n' });
      const result = await kind.execute(action, context);
      expect(result.nodes[0]).toMatchObject({
        status: 'not_sent',
        message: '10.0.0.2:6379 holds keys. Nothing was sent.',
      });
      expect(replicates(sent)).toEqual([]);
    });

    it('sends nothing while the detector does not report the pair', async () => {
      const { kind, context, sent, findings } = setup();
      const action = await proposed(kind);
      findings.length = 0;
      const result = await kind.execute(action, context);
      expect(result.nodes[0].status).toBe('not_sent');
      expect(replicates(sent)).toEqual([]);
    });

    it('cannot say whether the change is in place when the node cannot be read', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[EMPTY] = null;
      expect(await kind.inPlace(action)).toBeNull();
    });
  });

  it('replaces an open proposal for the same node with another picture', async () => {
    const { kind } = setup();
    const action = await proposed(kind);
    const [same] = await kind.discover('conn-1');
    expect(kind.replaces(action, same)).toBe(false);
    const [other] = await setup({
      nodes: [...NODES, node('f'.repeat(40), 'replica', '10.0.0.4:6379')],
    }).kind.discover('conn-1');
    expect(kind.replaces(action, other)).toBe(true);
    expect(
      kind.replaces(action, {
        ...other,
        payload: { ...(other.payload as PrimaryDemotePayload), nodeId: 'x' },
      }),
    ).toBe(false);
  });
});
