import type { Action, ActionNodeResult, ConfigTunePayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import type { ConfigClusterPort } from '../kinds/config-rollout';
import {
  COB_LIMIT_CAP_BYTES,
  CONFIG_TUNE_HOLD_MS,
  ConfigTuneKind,
  raisedReplicaLimit,
  replicaBufferParameter,
  replicaLimitOf,
} from '../kinds/config-tune.kind';
import { migrationCancelAction } from './action-fixtures';

const MIB = 1024 * 1024;
const NOW = 10_000_000;

const node = (id: string, role: 'master' | 'replica'): SlotMoveNode => ({
  id,
  role,
  state: 'healthy',
  slots: [],
  address: `10.0.0.${id.slice(1)}:6379`,
});

const NODES = [node('n1', 'master'), node('n2', 'master'), node('n3', 'replica')];

const cobValue = (hard: number, soft: number, seconds = 60) =>
  `normal 0 0 0 slave ${hard} ${soft} ${seconds} pubsub 33554432 8388608 60`;

function setup(
  options: {
    values?: Record<string, string>;
    since?: number | null;
    // The last poll that saw the pressure.
    lastAt?: number;
    versions?: Record<string, string>;
    memory?: { maxmemory: number; used: number; replicas: number };
    actions?: Action[];
    ignores?: string[];
    // How often the hold saw a pressured replica cut off.
    cutOffs?: number;
    // The limit the detector judged the pressure against.
    heldLimit?: { hard: number; soft: number; seconds: number };
    // CLUSTER NODES as one node sees it; null when it cannot be read.
    clusterNodes?: string | null;
  } = {},
) {
  const values: Record<string, string> = {
    n1: cobValue(256 * MIB, 64 * MIB),
    n2: cobValue(256 * MIB, 64 * MIB),
    n3: cobValue(256 * MIB, 64 * MIB),
    ...options.values,
  };
  const memory = options.memory ?? { maxmemory: 4096 * MIB, used: 1024 * MIB, replicas: 1 };
  const sent: Array<[string, string]> = [];
  const cluster: jest.Mocked<ConfigClusterPort> = {
    readSlotMoves: jest
      .fn()
      .mockResolvedValue({ report: { jobViews: [], finishedJobs: [], failed: [] }, nodes: NODES }),
    callNode: jest.fn(async (_connectionId, target, args): Promise<NodeCommandCall> => {
      sent.push([target.id, args.join(' ')]);
      if (args[0] === 'INFO' && args[1] === 'server') {
        return {
          status: 'replied',
          reply: `# Server\r\nvalkey_version:${options.versions?.[target.id] ?? '8.1.0'}\r\n`,
        };
      }
      if (args[0] === 'INFO') {
        return {
          status: 'replied',
          reply: `# Memory\r\nused_memory:${memory.used}\r\nmaxmemory:${memory.maxmemory}\r\n# Replication\r\nconnected_slaves:${memory.replicas}\r\n`,
        };
      }
      if (args[1] === 'NODES') {
        return options.clusterNodes === null
          ? { status: 'not_sent', message: 'unreachable' }
          : { status: 'replied', reply: options.clusterNodes ?? '' };
      }
      if (args[1] === 'GET') {
        return { status: 'replied', reply: ['client-output-buffer-limit', values[target.id]] };
      }
      if (args[1] === 'SET') {
        const [, hard, soft, seconds] = args[3].split(' ');
        values[target.id] = cobValue(Number(hard), Number(soft), Number(seconds));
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
  const since = options.since === undefined ? NOW - CONFIG_TUNE_HOLD_MS : options.since;
  const findings = {
    cobPressure: jest.fn((_connectionId: string) =>
      since === null
        ? []
        : [
            {
              nodeAddr: '10.0.0.1:6379',
              since,
              lastAt: options.lastAt ?? NOW,
              cutOffs: options.cutOffs ?? 2,
              limit: options.heldLimit ?? { hard: 256 * MIB, soft: 64 * MIB, seconds: 60 },
            },
          ],
    ),
  };
  const storage = {
    listActions: jest.fn(async () => ({ items: options.actions ?? [], nextCursor: null })),
    listActionIgnores: jest.fn(async () =>
      (options.ignores ?? []).map((key) => ({
        connectionId: 'conn-1',
        kind: 'config_tune' as const,
        key,
        createdAt: 0,
        createdBy: null,
      })),
    ),
  };
  const kind = new ConfigTuneKind({ cluster, findings, support, storage, now: () => NOW });
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => NOW,
    note: async (result: ActionNodeResult) => {
      notes.push(result);
    },
  };
  return { kind, cluster, sent, values, findings, storage, context };
}

const proposed = async (kind: ConfigTuneKind) => {
  const [draft] = await kind.discover('conn-1');
  return migrationCancelAction({
    connectionId: 'conn-1',
    kind: 'config_tune',
    findingKey: draft.findingKey,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
  });
};

describe('replica output buffer limit', () => {
  it('reads the replica class out of the whole value, under either name', () => {
    expect(replicaLimitOf(cobValue(268435456, 67108864))).toEqual({
      hard: 268435456,
      soft: 67108864,
      seconds: 60,
    });
    expect(replicaLimitOf('normal 0 0 0 replica 1 2 3')).toEqual({ hard: 1, soft: 2, seconds: 3 });
    expect(replicaLimitOf('normal 0 0 0 pubsub 1 2 3')).toBeNull();
    expect(replicaBufferParameter.read(['client-output-buffer-limit', cobValue(10, 5)])).toBe(
      '10 5 60',
    );
  });

  it('sets only the replica class', () => {
    expect(replicaBufferParameter.setArgs('10 5 60')).toEqual([
      'CONFIG',
      'SET',
      'client-output-buffer-limit',
      'replica 10 5 60',
    ]);
  });

  it.each([
    ['doubles both limits', [256 * MIB, 64 * MIB, 60], [512 * MIB, 128 * MIB, 60]],
    [
      'caps the hard limit at 1 GiB',
      [768 * MIB, 64 * MIB, 60],
      [COB_LIMIT_CAP_BYTES, 128 * MIB, 60],
    ],
    [
      'keeps soft under hard',
      [600 * MIB, 600 * MIB, 60],
      [COB_LIMIT_CAP_BYTES, COB_LIMIT_CAP_BYTES, 60],
    ],
    [
      'never lowers a hard limit already over the cap',
      [2 * COB_LIMIT_CAP_BYTES, 64 * MIB, 60],
      [2 * COB_LIMIT_CAP_BYTES, 128 * MIB, 60],
    ],
    [
      'never lowers a soft limit over the raised hard one',
      [256 * MIB, 768 * MIB, 60],
      [512 * MIB, 768 * MIB, 60],
    ],
    [
      'raises the soft limit alone once hard is at the cap',
      [COB_LIMIT_CAP_BYTES, 64 * MIB, 60],
      [COB_LIMIT_CAP_BYTES, 128 * MIB, 60],
    ],
  ])('%s', (_name, [hard, soft, seconds], [rHard, rSoft, rSeconds]) => {
    expect(raisedReplicaLimit({ hard, soft, seconds })).toEqual({
      hard: rHard,
      soft: rSoft,
      seconds: rSeconds,
    });
  });

  it('raises nothing that is unlimited or already at the cap', () => {
    expect(raisedReplicaLimit({ hard: 0, soft: 0, seconds: 0 })).toBeNull();
    expect(
      raisedReplicaLimit({ hard: COB_LIMIT_CAP_BYTES, soft: COB_LIMIT_CAP_BYTES, seconds: 60 }),
    ).toBeNull();
  });
});

describe('ConfigTuneKind', () => {
  it('needs sign-in and checks cluster state and every node', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(false);
    expect(kind.gateChecks).toEqual({ clusterState: true, allNodesReachable: true });
  });

  describe('discover', () => {
    it('proposes doubling the replica limit on every node, with the numbers', async () => {
      const { kind } = setup();
      const [draft] = await kind.discover('conn-1');
      const target = `${512 * MIB} ${128 * MIB} 60`;
      expect(draft.title).toBe('Raise the replica output buffer limit to 512 MiB on 3 nodes');
      expect(draft.commands).toEqual(
        NODES.map((each) => ({
          nodeId: each.id,
          address: each.address,
          command: `CONFIG SET client-output-buffer-limit "replica ${target}"`,
        })),
      );
      expect(draft.payload).toMatchObject({
        tuneId: 'cob_replica',
        target,
        persist: false,
        evidence: { hard: 256 * MIB, soft: 64 * MIB, raisedHard: 512 * MIB, raisedSoft: 128 * MIB },
      });
      expect(draft.reason).toContain('10.0.0.1:6379');
      expect(draft.reason).toContain('256 MiB hard and 64 MiB soft for 60 s');
      expect(draft.reason).toContain('raises it to 512 MiB hard and 128 MiB soft');
    });

    it('names only the soft limit, and needs room only for it, when the hard one is at the cap', async () => {
      const cap = COB_LIMIT_CAP_BYTES;
      const { kind } = setup({
        values: Object.fromEntries(NODES.map((each) => [each.id, cobValue(cap, 128 * MIB)])),
        heldLimit: { hard: cap, soft: 128 * MIB, seconds: 60 },
        // 512 MiB free: short of the 1 GiB hard limit, enough for a 256 MiB soft one.
        memory: { maxmemory: 2048 * MIB, used: 1536 * MIB, replicas: 1 },
      });
      const [draft] = await kind.discover('conn-1');
      expect(draft.title).toBe('Raise the replica soft output buffer limit to 256 MiB on 3 nodes');
      expect(draft.reason).toContain('raises the soft limit to 256 MiB');
      expect(draft.reason).toContain('the hard limit stays');
      expect(draft.payload).toMatchObject({ target: `${cap} ${256 * MIB} 60` });
    });

    it('needs room for the soft limit held on every replica when only it rises', async () => {
      const cap = COB_LIMIT_CAP_BYTES;
      const { kind } = setup({
        values: Object.fromEntries(NODES.map((each) => [each.id, cobValue(cap, 128 * MIB)])),
        heldLimit: { hard: cap, soft: 128 * MIB, seconds: 60 },
        memory: { maxmemory: 2048 * MIB, used: 1900 * MIB, replicas: 1 },
      });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it.each([
      ['pressure not held for 10 minutes', { since: NOW - CONFIG_TUNE_HOLD_MS + 1 }],
      [
        'pressure that stopped before 10 minutes, still listed after',
        { since: NOW - CONFIG_TUNE_HOLD_MS - 60_000, lastAt: NOW - CONFIG_TUNE_HOLD_MS + 60_000 },
      ],
      ['no pressure', { since: null }],
      ['nodes that disagree', { values: { n2: cobValue(128 * MIB, 64 * MIB) } }],
      [
        'an unlimited replica limit',
        { values: Object.fromEntries(NODES.map((each) => [each.id, cobValue(0, 0, 0)])) },
      ],
      ['different server versions', { versions: { n2: '8.0.2' } }],
      ['no maxmemory', { memory: { maxmemory: 0, used: 1024, replicas: 1 } }],
      [
        'too little room for the buffers',
        { memory: { maxmemory: 2048 * MIB, used: 1800 * MIB, replicas: 1 } },
      ],
      ['proposals switched off', { ignores: ['cob_replica'] }],
      ['pressure that never got a replica cut off more than once', { cutOffs: 1 }],
      ['the replicas of each primary cannot be listed', { clusterNodes: null }],
      [
        'pressure judged against another limit than the nodes hold',
        { heldLimit: { hard: 128 * MIB, soft: 64 * MIB, seconds: 60 } },
      ],
      [
        'too little room for every replica the cluster lists, though one is not connected',
        {
          memory: { maxmemory: 2048 * MIB, used: 1200 * MIB, replicas: 1 },
          clusterNodes: [
            'n1 10.0.0.1:6379@16379 myself,master - 0 0 1 connected 0-8191',
            'r1 10.0.0.4:6379@16379 slave n1 0 0 1 connected',
            'r2 10.0.0.5:6379@16379 slave n1 0 0 1 connected',
          ].join('\n'),
        },
      ],
    ] as const)('proposes nothing with %s', async (_name, options) => {
      const { kind } = setup(options as Parameters<typeof setup>[0]);
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('names each primary once, by address', async () => {
      const { kind, findings } = setup();
      const limit = { hard: 256 * MIB, soft: 64 * MIB, seconds: 60 };
      findings.cobPressure.mockReturnValue([
        { nodeAddr: '10.0.0.1:6379', since: 0, lastAt: NOW, cutOffs: 2, limit },
        { nodeAddr: '10.0.0.1:6379@16379', since: 0, lastAt: NOW, cutOffs: 2, limit },
        { nodeAddr: '10.0.0.2:6379', since: 0, lastAt: NOW, cutOffs: 2, limit },
      ]);
      const [draft] = await kind.discover('conn-1');
      expect(draft.reason).toContain('A replica of 10.0.0.1:6379, 10.0.0.2:6379 has been cut off');
    });

    it('waits a day after a raise ran', async () => {
      const ran = migrationCancelAction({
        kind: 'config_tune',
        state: 'succeeded',
        endedAt: NOW - 1000,
        revertOf: null,
      });
      const { kind } = setup({ actions: [ran] });
      expect(await kind.discover('conn-1')).toEqual([]);
    });
  });

  describe('validate', () => {
    it('passes while the picture is the same', async () => {
      const { kind } = setup();
      expect(await kind.validate(await proposed(kind))).toEqual([]);
    });

    it('goes stale once the pressure is gone', async () => {
      const { kind, findings } = setup();
      const action = await proposed(kind);
      findings.cobPressure.mockReturnValue([]);
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: 'The replica output buffers are no longer held at the limit.' },
      ]);
    });

    it('waits while the pressure came back less than 10 minutes ago', async () => {
      const { kind, findings } = setup();
      const action = await proposed(kind);
      findings.cobPressure.mockReturnValue([
        {
          nodeAddr: '10.0.0.1:6379',
          since: NOW - 1000,
          lastAt: NOW,
          cutOffs: 2,
          limit: { hard: 256 * MIB, soft: 64 * MIB, seconds: 60 },
        },
      ]);
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'unknown',
          detail:
            'The replicas have not been in a full-sync loop at this limit for 10 minutes since it came back.',
        },
      ]);
    });

    it('goes stale when the limit changed since', async () => {
      const { kind, values } = setup();
      const action = await proposed(kind);
      for (const each of NODES) values[each.id] = cobValue(300 * MIB, 64 * MIB);
      expect(await kind.validate(action)).toEqual([
        { kind: 'stale', detail: 'client-output-buffer-limit changed since this was proposed.' },
      ]);
    });

    it('goes stale while a drift fix for the same parameter is open', async () => {
      const { kind, storage } = setup();
      const action = await proposed(kind);
      storage.listActions.mockResolvedValue({
        items: [
          migrationCancelAction({
            kind: 'config_set',
            state: 'proposed',
            payload: {
              source: 'drift',
              parameter: 'client-output-buffer-limit',
              target: 'x',
              persist: false,
              nodes: [],
            },
          }),
        ],
        nextCursor: null,
      });
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: 'A config drift fix for client-output-buffer-limit is open on this cluster.',
        },
      ]);
    });
  });

  describe('execute and revert', () => {
    it('sets the replica class on every node, primaries first, and reads it back', async () => {
      const { kind, sent, context, values } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(true);
      expect(
        sent.filter(([, command]) => command.startsWith('CONFIG SET')).map(([id]) => id),
      ).toEqual(['n1', 'n2', 'n3']);
      expect(values.n3).toBe(cobValue(512 * MIB, 128 * MIB));
      expect(await kind.inPlace(action)).toBe(true);
    });

    it('stops at a node whose limit changed after the proposal was checked', async () => {
      const { kind, context, values, sent } = setup();
      const action = await proposed(kind);
      values.n2 = cobValue(300 * MIB, 64 * MIB);
      const result = await kind.execute(action, context);
      expect(result.verified).toBe(false);
      expect(result.nodes.map((each) => each.status)).toEqual(['done', 'failed']);
      expect(
        sent.filter(([, command]) => command.startsWith('CONFIG SET')).map(([id]) => id),
      ).toEqual(['n1']);
    });

    it('reverts to the limit each node had, with the command it sends', async () => {
      const { kind, context } = setup();
      const action = await proposed(kind);
      const result = await kind.execute(action, context);
      const draft = kind.revert({ ...action, state: 'succeeded', result } as Action);
      expect(draft?.commands[0].command).toBe(
        `CONFIG SET client-output-buffer-limit "replica ${256 * MIB} ${64 * MIB} 60"`,
      );
      expect((draft?.payload as ConfigTunePayload).undoneWritten).toEqual({
        n1: false,
        n2: false,
        n3: false,
      });
    });
  });

  it('offers to stop proposing the replica limit', async () => {
    const { kind } = setup();
    const action = await proposed(kind);
    expect(kind.ignoreKeyOf(action)).toBe('cob_replica');
    expect(kind.ignoreLabelOf('cob_replica')).toBe('Replica output buffer limit');
  });
});
