import type { ActionNodeResult, SlotStateResetPayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { PlacementPrimaryRead } from '../../placement/placement-support';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import {
  slotRangesText,
  SlotStateResetKind,
  type SlotStateResetClusterPort,
} from '../kinds/slot-state-reset.kind';
import { migrationCancelAction } from './action-fixtures';

// Hex ids: CLUSTER NODES migration markers only parse with them.
const PRIMARY = 'b'.repeat(40);
const REPLICA = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const TARGET = 'e'.repeat(40);

const node = (
  id: string,
  role: 'master' | 'replica',
  address: string,
  state: SlotMoveNode['state'] = 'healthy',
): SlotMoveNode => ({ id, role, state, slots: [], address: `${address}@16379` });

const NODES: SlotMoveNode[] = [
  node(PRIMARY, 'master', '10.0.0.1:6379'),
  node(REPLICA, 'replica', '10.0.0.2:6379'),
  node(OTHER, 'master', '10.0.0.3:6379'),
];

interface Lines {
  replicaMarkers?: string;
  primaryMarkers?: string;
  replicaFlags?: string;
  replicaMaster?: string;
  primarySlots?: string;
}

// What `self` sees in CLUSTER NODES. Migration markers are node-local: only a node's own line
// carries them.
function view(self: string, lines: Lines = {}): string {
  const mine = (id: string, flags: string) => (id === self ? `myself,${flags}` : flags);
  return [
    `${PRIMARY} 10.0.0.1:6379@16379 ${mine(PRIMARY, 'master')} - 0 0 1 connected ${lines.primarySlots ?? '0-8191'}${self === PRIMARY && lines.primaryMarkers ? ` ${lines.primaryMarkers}` : ''}`,
    `${REPLICA} 10.0.0.2:6379@16379 ${mine(REPLICA, lines.replicaFlags ?? 'slave')} ${lines.replicaMaster ?? PRIMARY} 0 0 1 connected${self === REPLICA && lines.replicaMarkers ? ` ${lines.replicaMarkers}` : ''}`,
    `${OTHER} 10.0.0.3:6379@16379 ${mine(OTHER, 'master')} - 0 0 1 connected 8192-16383`,
  ].join('\n');
}

const STALE = `[100->-${TARGET}] [101->-${TARGET}] [105-<-${TARGET}]`;

function setup(
  options: {
    lines?: Lines;
    views?: Record<string, string | null>;
    findings?: { replicaId: string; replicaAddress: string; slots: number[]; since: number }[];
    jobs?: { sourceNodeId: string; targetNodeId: string }[];
    nodes?: SlotMoveNode[];
    script?: (args: readonly string[], nodeId: string) => NodeCommandCall | undefined;
  } = {},
) {
  const lines = { replicaMarkers: STALE, ...options.lines };
  const views: Record<string, string | null> = {
    [PRIMARY]: view(PRIMARY, lines),
    [REPLICA]: view(REPLICA, lines),
    [OTHER]: view(OTHER, lines),
    ...options.views,
  };
  const findings = options.findings ?? [
    { replicaId: REPLICA, replicaAddress: '10.0.0.2:6379', slots: [100, 101, 105], since: 0 },
  ];
  const sent: Array<[string, string]> = [];
  const cluster: jest.Mocked<SlotStateResetClusterPort> = {
    replicaSlotFlags: jest.fn((_connectionId: string) => findings),
    isRaftCluster: jest.fn((_connectionId: string) => false),
    readClusterMembers: jest.fn(async (_connectionId: string) => options.nodes ?? NODES),
    readSlotMoves: jest.fn(async (_connectionId: string) => ({
      report: { jobViews: options.jobs ?? [], finishedJobs: [], failed: [] },
      nodes: [],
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
      if (args[1] === 'SETSLOT') {
        // Clearing every flagged slot leaves the replica's own line without markers.
        if (target.id === REPLICA && args[2] === '105') {
          views[REPLICA] = view(REPLICA, { ...lines, replicaMarkers: '' });
        }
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
  const kind = new SlotStateResetKind({ cluster, support, now: () => 1_000 });
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => 1_000,
    note: async (result: ActionNodeResult) => {
      notes.push(result);
    },
  };
  return { kind, cluster, sent, views, findings, context, notes };
}

const sets = (sent: Array<[string, string]>) =>
  sent.filter(([, command]) => command.startsWith('CLUSTER SETSLOT'));

async function proposed(kind: SlotStateResetKind) {
  const [draft] = await kind.discover('conn-1');
  return migrationCancelAction({
    connectionId: 'conn-1',
    kind: 'slot_state_reset',
    findingKey: draft.findingKey,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
  });
}

describe('slotRangesText', () => {
  it('folds consecutive slots into ranges', () => {
    expect(slotRangesText([105, 100, 101, 102, 7])).toBe('7, 100-102, 105');
  });
});

describe('SlotStateResetKind', () => {
  it('needs sign-in, has no revert, and does not need every node reachable', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(false);
    expect(kind.gateChecks).toEqual({ clusterState: false, allNodesReachable: false });
    expect(kind.revert()).toBeNull();
  });

  describe('discover', () => {
    it('proposes clearing each flagged slot on the replica only', async () => {
      const { kind } = setup();
      const [draft] = await kind.discover('conn-1');
      expect(draft.title).toBe('Clear stale slot flags on 10.0.0.2:6379');
      expect(draft.reason).toContain('100-101, 105');
      expect(draft.nodeIds).toEqual([REPLICA, PRIMARY]);
      expect(draft.commands.map((each) => [each.nodeId, each.command])).toEqual([
        [REPLICA, 'CLUSTER SETSLOT 100 STABLE'],
        [REPLICA, 'CLUSTER SETSLOT 101 STABLE'],
        [REPLICA, 'CLUSTER SETSLOT 105 STABLE'],
      ]);
      expect(draft.payload).toEqual({
        replicaId: REPLICA,
        replicaAddress: '10.0.0.2:6379',
        primaryId: PRIMARY,
        slots: [100, 101, 105],
      });
      expect(draft.findingKey).toMatch(
        new RegExp(`^slotreset:${REPLICA}:[0-9a-f]{12}:[0-9a-f]{12}$`),
      );
    });

    it('gives a new key when the members change', async () => {
      const [first] = await setup().kind.discover('conn-1');
      const [second] = await setup({
        nodes: [...NODES, node('f'.repeat(40), 'replica', '10.0.0.4:6379')],
      }).kind.discover('conn-1');
      expect(first.findingKey).not.toBe(second.findingKey);
    });

    it.each<[string, Parameters<typeof setup>[0]]>([
      ['the primary is still migrating', { lines: { primaryMarkers: `[200->-${TARGET}]` } }],
      [
        'a slot migration of the primary is running',
        { jobs: [{ sourceNodeId: PRIMARY, targetNodeId: OTHER }] },
      ],
      ['the primary does not own a flagged slot', { lines: { primarySlots: '0-99' } }],
      ['the node is a primary now', { lines: { replicaFlags: 'master', replicaMaster: '-' } }],
      ['the replica cannot be read', { views: { [REPLICA]: null } }],
      ['the replica answers as another node', { views: { [REPLICA]: view(OTHER) } }],
      [
        'the primary is marked failed',
        { nodes: [node(PRIMARY, 'master', '10.0.0.1:6379', 'failed'), NODES[1], NODES[2]] },
      ],
      ['no flags left', { lines: { replicaMarkers: '' } }],
      ['no finding', { findings: [] }],
    ])('proposes nothing when %s', async (_name, options) => {
      const { kind } = setup(options);
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('lets a failed read reach the proposer', async () => {
      const { kind, cluster } = setup();
      cluster.readClusterMembers.mockRejectedValue(new Error('no direct access'));
      await expect(kind.discover('conn-1')).rejects.toThrow('no direct access');
    });

    it('remembers a refused CLUSTER NODES as an ACL issue', async () => {
      const { kind } = setup({
        script: (args, id) =>
          id === REPLICA && args[1] === 'NODES'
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

    it('holds, not expires, while the detector does not report the replica', async () => {
      const { kind, findings } = setup();
      const action = await proposed(kind);
      findings.length = 0;
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail: `The replica slot state check does not report ${REPLICA.slice(0, 8)} right now.`,
        },
      ]);
    });

    it('goes stale when the replica flags more slots than proposed', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[REPLICA] = view(REPLICA, { replicaMarkers: `${STALE} [107->-${TARGET}]` });
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: '10.0.0.2:6379 also flags slots 107, which this does not cover.',
        },
      ]);
    });

    it('goes stale once the flags are gone', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[REPLICA] = view(REPLICA, { replicaMarkers: '' });
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: '10.0.0.2:6379 no longer flags these slots.' },
      ]);
    });

    it('holds while a migration of the shard is running', async () => {
      const { kind, cluster } = setup();
      const action = await proposed(kind);
      cluster.readSlotMoves.mockResolvedValue({
        report: {
          jobViews: [{ sourceNodeId: OTHER, targetNodeId: PRIMARY }],
          finishedJobs: [],
          failed: [],
        },
        nodes: [],
      });
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          nodeId: PRIMARY,
          detail: 'A slot migration of 10.0.0.1:6379 is running.',
        },
      ]);
    });
  });

  describe('execute', () => {
    it('clears every flagged slot on the replica and checks it right after', async () => {
      const { kind, sent, context, notes } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result).toEqual({
        verified: true,
        warnings: [],
        nodes: [
          expect.objectContaining({
            nodeId: REPLICA,
            status: 'done',
            message: 'Cleared slots 100-101, 105.',
          }),
        ],
      });
      expect(sets(sent)).toEqual([
        [REPLICA, 'CLUSTER SETSLOT 100 STABLE'],
        [REPLICA, 'CLUSTER SETSLOT 101 STABLE'],
        [REPLICA, 'CLUSTER SETSLOT 105 STABLE'],
      ]);
      expect(notes[0].status).toBe('maybe_sent');
      expect(await kind.inPlace(action)).toBe(true);
    });

    it('stops at a refused slot and remembers the refusal', async () => {
      const { kind, context, sent } = setup({
        script: (args) =>
          args[1] === 'SETSLOT' && args[2] === '101'
            ? {
                status: 'reply_error',
                message: "NOPERM this user has no permissions to run the 'cluster|setslot' command",
              }
            : undefined,
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.nodes[0]).toMatchObject({ status: 'failed' });
      expect(result.nodes[0].message).toContain('Slots 100 were cleared before it.');
      expect(sets(sent)).toHaveLength(2);
      expect((await kind.support('conn-1')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });

    it('sends nothing once the primary is migrating', async () => {
      const { kind, views, context, sent } = setup();
      const action = await proposed(kind);
      views[PRIMARY] = view(PRIMARY, { primaryMarkers: `[200->-${TARGET}]` });
      const result = await kind.execute(action, context);
      expect(result.nodes[0]).toMatchObject({ status: 'not_sent' });
      expect(result.nodes[0].message).toContain('is still migrating or importing slots 200');
      expect(sets(sent)).toEqual([]);
    });

    it('fails verification when the replica still flags a slot right after', async () => {
      const { kind, context } = setup({
        script: (args) => (args[1] === 'SETSLOT' ? { status: 'replied', reply: 'OK' } : undefined),
      });
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.warnings).toEqual([
        '10.0.0.2:6379 still flags slots 100-101, 105 right after.',
      ]);
    });

    it('cannot say whether the change is in place when the replica cannot be read', async () => {
      const { kind, views } = setup();
      const action = await proposed(kind);
      views[REPLICA] = null;
      expect(await kind.inPlace(action)).toBeNull();
    });
  });

  it('replaces an open proposal for the same replica with another picture', async () => {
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
        payload: { ...(other.payload as SlotStateResetPayload), replicaId: 'x' },
      }),
    ).toBe(false);
  });
});
