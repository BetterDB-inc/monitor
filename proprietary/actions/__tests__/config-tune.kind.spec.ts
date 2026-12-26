import type { Action, ActionNodeResult, ConfigTunePayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import type { ConfigClusterPort } from '../kinds/config-rollout';
import {
  ACTIVE_DEFRAG_HOLD_MS,
  COB_LIMIT_CAP_BYTES,
  CONFIG_TUNE_HOLD_MS,
  ConfigTuneKind,
  raisedBacklogSize,
  raisedMaxclients,
  raisedReplicaLimit,
  raisedReplyThreshold,
  replicaBufferParameter,
  replicaLimitOf,
} from '../kinds/config-tune.kind';
import { MANAGED_TUNE_NOTE } from '../kinds/config-set.kind';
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
    // A Kubernetes operator runs the connection.
    managed?: boolean;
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
    largeReplyPressure: jest.fn((_connectionId: string) => []),
    clientRefusals: jest.fn((_connectionId: string) => []),
    backlogPressure: jest.fn((_connectionId: string) => []),
    fragmentedNodes: jest.fn((_connectionId: string) => []),
    cpuCritical: jest.fn((_connectionId: string) => false),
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
  const managed = {
    managedBy: () =>
      options.managed ? { kind: 'hyperspike' as const, namespace: 'valkey', name: 'vk' } : null,
  };
  const kind = new ConfigTuneKind({ cluster, findings, support, storage, managed, now: () => NOW });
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
        payload: {
          tuneId: 'cob_replica',
          parameter: 'client-output-buffer-limit',
          target: '',
          persist: false,
          nodes: [],
          evidence: {},
        },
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

    it('never runs CONFIG REWRITE where an operator runs the connection', async () => {
      const { kind, sent, context } = setup({ managed: true });
      const action = await proposed(kind);
      expect((kind.withApproval(action, { persist: true }) as ConfigTunePayload).persist).toBe(
        false,
      );
      const result = await kind.execute(
        { ...action, payload: { ...(action.payload as ConfigTunePayload), persist: true } },
        context,
      );
      expect(result.verified).toBe(true);
      expect(sent.some(([, command]) => command === 'CONFIG REWRITE')).toBe(false);
      expect(result.warnings).toEqual([MANAGED_TUNE_NOTE]);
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

describe('formulas for the large-reply threshold and maxclients', () => {
  it.each([
    ['the smallest power of two above the largest reply', 1 * MIB, 300_011, null],
    ['the smallest power of two above the largest reply', 128 * 1024, 300_011, 512 * 1024],
    ['strictly above a reply that is a power of two', 128 * 1024, 512 * 1024, 1 * MIB],
    ['at most 64 MiB', 1 * MIB, 200 * MIB, 64 * MIB],
    ['nothing once at the cap', 64 * MIB, 200 * MIB, null],
    ['nothing while the log is off', -1, 300_011, null],
  ])('raises the threshold to %s', (_name, current, worst, raised) => {
    expect(raisedReplyThreshold(current, worst)).toBe(raised);
  });

  it.each([
    ['half again, rounded up to a hundred', 10_000, 10_000, 15_000],
    ['rounded up to a hundred', 1_001, 1_001, 1_600],
    ['at most twice the baseline', 15_000, 10_000, 20_000],
    ['nothing at twice the baseline', 20_000, 10_000, null],
  ])('raises maxclients %s', (_name, current, baseline, raised) => {
    expect(raisedMaxclients(current, baseline)).toBe(raised);
  });
});

describe('ConfigTuneKind, plain limits', () => {
  function plainSetup(
    options: {
      values?: Record<string, Record<string, string>>;
      reply?: { thresholdBytes?: number; worstBytes?: number } | null;
      refusals?: { maxClients?: number; refused?: number } | null;
      actions?: Action[];
      ignores?: string[];
    } = {},
  ) {
    const values: Record<string, Record<string, string>> = {
      n1: { 'commandlog-reply-larger-than': String(128 * 1024), maxclients: '10000' },
      n2: { 'commandlog-reply-larger-than': String(128 * 1024), maxclients: '10000' },
      n3: { 'commandlog-reply-larger-than': String(128 * 1024), maxclients: '10000' },
      ...options.values,
    };
    const sent: Array<[string, string]> = [];
    const cluster: jest.Mocked<ConfigClusterPort> = {
      readSlotMoves: jest.fn().mockResolvedValue({
        report: { jobViews: [], finishedJobs: [], failed: [] },
        nodes: NODES,
      }),
      callNode: jest.fn(async (_connectionId, target, args): Promise<NodeCommandCall> => {
        sent.push([target.id, args.join(' ')]);
        if (args[0] === 'INFO') {
          return { status: 'replied', reply: '# Server\r\nvalkey_version:9.1.0\r\n' };
        }
        if (args[1] === 'GET') {
          const value = values[target.id][args[2]];
          return { status: 'replied', reply: value === undefined ? [] : [args[2], value] };
        }
        if (args[1] === 'SET') {
          values[target.id][args[2]] = args[3];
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
    const findings = {
      cobPressure: jest.fn((_connectionId: string) => []),
      largeReplyPressure: jest.fn((_connectionId: string) =>
        options.reply === null
          ? []
          : [
              {
                nodeAddr: '10.0.0.1:6379',
                thresholdBytes: options.reply?.thresholdBytes ?? 128 * 1024,
                worstBytes: options.reply?.worstBytes ?? 300_011,
                commands: ['GET'],
                at: NOW,
              },
            ],
      ),
      clientRefusals: jest.fn((_connectionId: string) =>
        options.refusals === undefined || options.refusals === null
          ? []
          : [
              {
                nodeAddr: '10.0.0.2:6379',
                maxClients: options.refusals.maxClients ?? 10_000,
                refused: options.refusals.refused ?? 12,
                lastAt: NOW,
              },
            ],
      ),
      backlogPressure: jest.fn((_connectionId: string) => []),
      fragmentedNodes: jest.fn((_connectionId: string) => []),
      cpuCritical: jest.fn((_connectionId: string) => false),
    };
    const storage = {
      listActions: jest.fn(async (_connectionId: string, params: { states?: string[] }) => ({
        items: (options.actions ?? []).filter(
          (action) => !params.states || params.states.includes(action.state),
        ),
        nextCursor: null,
      })),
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
    return { kind, sent, values, findings, storage, context };
  }

  const tuneAction = (
    tuneId: ConfigTunePayload['tuneId'],
    current: string,
    overrides: Partial<Action> = {},
  ) =>
    migrationCancelAction({
      connectionId: 'conn-1',
      kind: 'config_tune',
      payload: {
        tuneId,
        parameter: tuneId === 'maxclients' ? 'maxclients' : 'commandlog-reply-larger-than',
        target: '0',
        persist: false,
        nodes: NODES.map((each) => ({ nodeId: each.id, address: each.address, current })),
        evidence: {},
      } satisfies ConfigTunePayload,
      ...overrides,
    });

  describe('large-reply log threshold', () => {
    it('proposes the next power of two above the largest reply on every node', async () => {
      const { kind } = plainSetup();
      const [draft] = await kind.discover('conn-1');
      expect(draft.title).toBe('Raise commandlog-reply-larger-than to 512 KiB on 3 nodes');
      expect(draft.payload).toMatchObject({
        tuneId: 'commandlog_reply',
        parameter: 'commandlog-reply-larger-than',
        target: String(512 * 1024),
        evidence: { threshold: 128 * 1024, worstReply: 300_011, raised: 512 * 1024 },
      });
      expect(draft.commands.map((each) => each.command)).toEqual(
        Array(3).fill(`CONFIG SET commandlog-reply-larger-than ${512 * 1024}`),
      );
      expect(draft.reason).toContain('GET keeps returning replies over');
      expect(draft.reason).toContain('Replies under the new threshold are no longer logged.');
    });

    it('proposes nothing for replies judged against another threshold', async () => {
      const { kind } = plainSetup({ reply: { thresholdBytes: 64 * 1024 } });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('proposes nothing while the nodes disagree', async () => {
      const { kind } = plainSetup({
        values: {
          n3: { 'commandlog-reply-larger-than': String(256 * 1024), maxclients: '10000' },
        },
      });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('proposes nothing on a server without the parameter', async () => {
      const { kind } = plainSetup({ values: { n2: { maxclients: '10000' } } });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('goes stale when larger replies give another target', async () => {
      const { kind, findings } = plainSetup();
      const [draft] = await kind.discover('conn-1');
      const action = tuneAction('commandlog_reply', String(128 * 1024), {
        payload: draft.payload,
      });
      expect(await kind.validate(action)).toEqual([]);
      findings.largeReplyPressure.mockReturnValue([
        {
          nodeAddr: '10.0.0.1:6379',
          thresholdBytes: 128 * 1024,
          worstBytes: 600_000,
          commands: ['GET'],
          at: NOW,
        },
      ]);
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: `The formula now gives ${1 * MIB} for commandlog-reply-larger-than, not ${512 * 1024}.`,
        },
      ]);
      findings.largeReplyPressure.mockReturnValue([]);
      expect(await kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: 'No command keeps crossing commandlog-reply-larger-than any more.',
        },
      ]);
    });

    it('sets the threshold on every node and reads it back', async () => {
      const { kind, values, context } = plainSetup();
      const [draft] = await kind.discover('conn-1');
      const result = await kind.execute(
        tuneAction('commandlog_reply', String(128 * 1024), { payload: draft.payload }),
        context,
      );
      expect(result.nodes.map((each) => each.status)).toEqual(['done', 'done', 'done']);
      expect(Object.values(values).map((each) => each['commandlog-reply-larger-than'])).toEqual(
        Array(3).fill(String(512 * 1024)),
      );
    });
  });

  describe('maxclients', () => {
    it('proposes half again only once connections were refused', async () => {
      expect(await plainSetup({ reply: null }).kind.discover('conn-1')).toEqual([]);
      const { kind } = plainSetup({ reply: null, refusals: {} });
      const [draft] = await kind.discover('conn-1');
      expect(draft.title).toBe('Raise maxclients to 15000 on 3 nodes');
      expect(draft.payload).toMatchObject({
        tuneId: 'maxclients',
        target: '15000',
        evidence: { maxclients: 10_000, baseline: 10_000, raised: 15_000, refused: 12 },
      });
      expect(draft.reason).toContain(
        '10.0.0.2:6379 refused 12 connections at maxclients 10000 in the last hour',
      );
      expect(draft.reason).toContain('ulimit -n');
    });

    it('caps the raise at twice the value before the first raise that ran', async () => {
      // The raise from 10000 to 15000 ran three days ago, worked out from that baseline.
      const earlier = tuneAction('maxclients', '10000', {
        state: 'succeeded',
        createdAt: NOW - 3 * 86_400_000,
        endedAt: NOW - 3 * 86_400_000,
      });
      (earlier.payload as ConfigTunePayload).evidence = { baseline: 10_000 };
      const { kind } = plainSetup({
        reply: null,
        refusals: { maxClients: 15_000 },
        values: {
          n1: { maxclients: '15000' },
          n2: { maxclients: '15000' },
          n3: { maxclients: '15000' },
        },
        actions: [earlier],
      });
      const [draft] = await kind.discover('conn-1');
      expect(draft.payload).toMatchObject({ target: '20000' });
      expect(draft.reason).toContain(
        'at most twice 10000, the value before BetterDB first raised it',
      );
      expect(draft.payload).toMatchObject({ evidence: { baseline: 10_000 } });
    });

    it('takes no baseline from a proposal that was rejected, nor from a reverted raise', async () => {
      const rejected = tuneAction('maxclients', '5000', { state: 'rejected' });
      const reverted = tuneAction('maxclients', '4000', {
        state: 'succeeded',
        revertedBy: 'act:undo',
        createdAt: NOW - 3 * 86_400_000,
        endedAt: NOW - 3 * 86_400_000,
      });
      const { kind } = plainSetup({ reply: null, refusals: {}, actions: [rejected, reverted] });
      const [draft] = await kind.discover('conn-1');
      expect(draft.payload).toMatchObject({ target: '15000', evidence: { baseline: 10_000 } });
    });

    it('proposes nothing more at the cap', async () => {
      const { kind } = plainSetup({
        reply: null,
        refusals: { maxClients: 20_000 },
        values: {
          n1: { maxclients: '20000' },
          n2: { maxclients: '20000' },
          n3: { maxclients: '20000' },
        },
        actions: [
          tuneAction('maxclients', '10000', {
            state: 'succeeded',
            createdAt: NOW - 3 * 86_400_000,
            endedAt: NOW - 3 * 86_400_000,
          }),
        ],
      });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('keeps the baseline of a raise that failed after changing the nodes', async () => {
      // The raise from 10000 to 15000 timed out on the last node but was applied everywhere.
      const failed = tuneAction('maxclients', '10000', {
        state: 'failed',
        createdAt: NOW - 3 * 86_400_000,
        endedAt: NOW - 3 * 86_400_000,
      });
      (failed.payload as ConfigTunePayload).evidence = { baseline: 10_000 };
      const { kind } = plainSetup({
        reply: null,
        refusals: { maxClients: 15_000 },
        values: {
          n1: { maxclients: '15000' },
          n2: { maxclients: '15000' },
          n3: { maxclients: '15000' },
        },
        actions: [failed],
      });
      const [draft] = await kind.discover('conn-1');
      expect(draft.payload).toMatchObject({ target: '20000', evidence: { baseline: 10_000 } });
    });

    it('reads no node while the refusals are at the cap', async () => {
      const { kind, sent } = plainSetup({
        reply: null,
        refusals: { maxClients: 20_000 },
        actions: [
          tuneAction('maxclients', '10000', {
            state: 'succeeded',
            createdAt: NOW - 3 * 86_400_000,
            endedAt: NOW - 3 * 86_400_000,
          }),
        ],
      });
      expect(await kind.discover('conn-1')).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('proposes nothing for refusals at another maxclients', async () => {
      const { kind } = plainSetup({ reply: null, refusals: { maxClients: 8_000 } });
      expect(await kind.discover('conn-1')).toEqual([]);
    });

    it('is switched off on its own, and waits a day after its own raise only', async () => {
      expect(
        await plainSetup({ refusals: {}, ignores: ['maxclients'] })
          .kind.discover('conn-1')
          .then((drafts) => drafts.map((each) => (each.payload as ConfigTunePayload).tuneId)),
      ).toEqual(['commandlog_reply']);
      // A raise from 7000 ran: its cap of 14000 still leaves room at 10000.
      const ran = (endedAt: number) =>
        tuneAction('maxclients', '7000', { state: 'succeeded', endedAt, createdAt: endedAt });
      const tunes = (endedAt: number) =>
        plainSetup({ refusals: {}, actions: [ran(endedAt)] })
          .kind.discover('conn-1')
          .then((drafts) => drafts.map((each) => (each.payload as ConfigTunePayload).tuneId));
      expect(await tunes(NOW - 60_000)).toEqual(['commandlog_reply']);
      expect(await tunes(NOW - 2 * 86_400_000)).toEqual(['commandlog_reply', 'maxclients']);
    });

    it('labels each limit for Stop proposing this', () => {
      const { kind } = plainSetup();
      expect(kind.ignoreLabelOf('commandlog_reply')).toBe('Large-reply log threshold');
      expect(kind.ignoreLabelOf('maxclients')).toBe('Client limit (maxclients)');
      expect(kind.ignoreLabelOf('cob_replica')).toBe('Replica output buffer limit');
    });

    it('reverts each node to the value it had', async () => {
      const { kind, context } = plainSetup({ reply: null, refusals: {} });
      const [draft] = await kind.discover('conn-1');
      const action = tuneAction('maxclients', '10000', { payload: draft.payload });
      const result = await kind.execute(action, context);
      const revert = kind.revert({ ...action, state: 'succeeded', result } as Action);
      expect(revert?.commands.map((each) => each.command)).toEqual(
        Array(3).fill('CONFIG SET maxclients 10000'),
      );
    });
  });
});

describe('replication backlog size', () => {
  it('raises to a power of two that holds 75 seconds at the rate, from 16 MiB to 1 GiB', () => {
    // 10 KiB/s needs 750 KiB: the floor.
    expect(raisedBacklogSize(MIB, 10 * 1024)).toBe(16 * MIB);
    // 2.8 MiB/s needs 210 MiB.
    expect(raisedBacklogSize(10 * MIB, 2.8 * MIB)).toBe(256 * MIB);
    // Exactly a power of two is enough.
    expect(raisedBacklogSize(10 * MIB, (64 * MIB) / 75)).toBe(64 * MIB);
    // 50 MiB/s would need 3.7 GiB: the cap.
    expect(raisedBacklogSize(10 * MIB, 50 * MIB)).toBe(1024 * MIB);
    expect(raisedBacklogSize(1024 * MIB, 50 * MIB)).toBeNull();
    expect(raisedBacklogSize(256 * MIB, 2.8 * MIB)).toBeNull();
  });

  function backlogSetup(
    options: {
      values?: Record<string, string>;
      held?: Array<{
        nodeAddr?: string;
        since?: number;
        lastAt?: number;
        peak?: number;
        size?: number;
        coverageSec?: number;
      }>;
      memory?: Record<string, { maxmemory: number; used: number }>;
      actions?: Action[];
    } = {},
  ) {
    const values: Record<string, string> = {
      n1: String(10 * MIB),
      n2: String(10 * MIB),
      n3: String(10 * MIB),
      ...options.values,
    };
    const sent: Array<[string, string]> = [];
    const cluster: jest.Mocked<ConfigClusterPort> = {
      readSlotMoves: jest.fn().mockResolvedValue({
        report: { jobViews: [], finishedJobs: [], failed: [] },
        nodes: NODES,
      }),
      callNode: jest.fn(async (_connectionId, target, args): Promise<NodeCommandCall> => {
        sent.push([target.id, args.join(' ')]);
        if (args[0] === 'INFO' && args[1] === 'server') {
          return { status: 'replied', reply: '# Server\r\nvalkey_version:9.2.2\r\n' };
        }
        if (args[0] === 'INFO' && args[1] === 'memory') {
          const memory = options.memory?.[target.id] ?? { maxmemory: 4096 * MIB, used: 1024 * MIB };
          return {
            status: 'replied',
            reply: `# Memory\r\nused_memory:${memory.used}\r\nmaxmemory:${memory.maxmemory}\r\n`,
          };
        }
        if (args[1] === 'GET') return { status: 'replied', reply: [args[2], values[target.id]] };
        if (args[1] === 'SET') {
          values[target.id] = args[3];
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
    const findings = {
      cobPressure: jest.fn((_connectionId: string) => []),
      largeReplyPressure: jest.fn((_connectionId: string) => []),
      clientRefusals: jest.fn((_connectionId: string) => []),
      backlogPressure: jest.fn((_connectionId: string) =>
        (options.held ?? [{}]).map((each) => ({
          nodeAddr: each.nodeAddr ?? '10.0.0.1:6379',
          level: 'warning' as 'warning' | 'critical',
          since: each.since ?? NOW - CONFIG_TUNE_HOLD_MS,
          lastAt: each.lastAt ?? NOW,
          coverageSec: each.coverageSec ?? 3.6,
          bytesPerSecEwma: 2 * MIB,
          bytesPerSecPeak: each.peak ?? 2.8 * MIB,
          replBacklogSize: each.size ?? 10 * MIB,
        })),
      ),
      fragmentedNodes: jest.fn((_connectionId: string) => []),
      cpuCritical: jest.fn((_connectionId: string) => false),
    };
    const storage = {
      listActions: jest.fn(async (_connectionId: string, params: { states?: string[] }) => ({
        items: (options.actions ?? []).filter(
          (action) => !params.states || params.states.includes(action.state),
        ),
        nextCursor: null,
      })),
      listActionIgnores: jest.fn(async () => []),
    };
    const kind = new ConfigTuneKind({ cluster, findings, support, storage, now: () => NOW });
    const context = { now: () => NOW, note: async (_result: ActionNodeResult) => {} };
    return { kind, sent, values, findings, context };
  }

  it('proposes the raise on every node, primaries and replicas, with the numbers', async () => {
    const { kind } = backlogSetup({
      held: [{}, { nodeAddr: '10.0.0.2:6379', peak: MIB, coverageSec: 10 }],
    });
    const [draft] = await kind.discover('conn-1');
    expect(draft.title).toBe('Raise repl-backlog-size to 256 MiB on 3 nodes');
    expect(draft.payload).toMatchObject({
      tuneId: 'repl_backlog',
      parameter: 'repl-backlog-size',
      target: String(256 * MIB),
      evidence: {
        backlog: 10 * MIB,
        raised: 256 * MIB,
        peakBytesPerSec: Math.round(2.8 * MIB),
        coverageSec: 3.6,
        leastFree: 3072 * MIB,
      },
    });
    expect(draft.nodeIds).toEqual(['n1', 'n2', 'n3']);
    expect(draft.commands.map((each) => each.command)).toEqual(
      Array(3).fill(`CONFIG SET repl-backlog-size ${256 * MIB}`),
    );
    expect(draft.reason).toContain('10.0.0.1:6379, 10.0.0.2:6379');
    expect(draft.reason).toContain('10 MiB at up to 2.8 MiB/s, 3.6 s on 10.0.0.1:6379');
    expect(draft.reason).toContain('covers 91 s at that rate');
    expect(draft.reason).toContain('a replica keeps its own backlog');
    expect(draft.reason).toContain('The node with the least room has 3072 MiB free');
  });

  it('shows free memory in whole MiB, as servers rarely report a round number', async () => {
    const { kind } = backlogSetup({
      memory: { n2: { maxmemory: 2 * 1024 * MIB, used: 2 * 1024 * MIB - 1_977_729_424 } },
    });
    const [draft] = await kind.discover('conn-1');
    expect(draft.reason).toContain('has 1886 MiB free under maxmemory');
  });

  it('says when the cap covers less than 75 seconds', async () => {
    const { kind } = backlogSetup({ held: [{ peak: 50 * MIB }] });
    const [draft] = await kind.discover('conn-1');
    expect(draft.payload).toMatchObject({ target: String(1024 * MIB) });
    expect(draft.reason).toContain('the most BetterDB sets, which covers 20 s at that rate');
  });

  it('waits 10 minutes from the start of the hold', async () => {
    const { kind } = backlogSetup({ held: [{ since: NOW - CONFIG_TUNE_HOLD_MS + 1 }] });
    expect(await kind.discover('conn-1')).toEqual([]);
  });

  it('proposes nothing for a hold judged against another backlog size', async () => {
    const { kind } = backlogSetup({ held: [{ size: 1 * MIB }] });
    expect(await kind.discover('conn-1')).toEqual([]);
  });

  it('proposes nothing while the nodes disagree', async () => {
    const { kind } = backlogSetup({ values: { n3: String(64 * MIB) } });
    expect(await kind.discover('conn-1')).toEqual([]);
  });

  it('proposes nothing when a node lacks the room or has no maxmemory, replicas included', async () => {
    const short = backlogSetup({ memory: { n3: { maxmemory: 1024 * MIB, used: 1000 * MIB } } });
    expect(await short.kind.discover('conn-1')).toEqual([]);
    const unlimited = backlogSetup({ memory: { n2: { maxmemory: 0, used: 1000 * MIB } } });
    expect(await unlimited.kind.discover('conn-1')).toEqual([]);
  });

  it('goes stale once the coverage recovered, and when the room is gone', async () => {
    const { kind, findings } = backlogSetup();
    const action = await proposedTune(kind);
    expect(await kind.validate(action)).toEqual([]);
    findings.backlogPressure.mockReturnValue([]);
    expect(await kind.validate(action)).toEqual([
      {
        kind: 'stale',
        detail:
          'No primary of the cluster has a backlog that covers too few seconds of writes any more.',
      },
    ]);
    const tight = backlogSetup({ memory: { n1: { maxmemory: 1100 * MIB, used: 1000 * MIB } } });
    expect(await tight.kind.validate(action)).toEqual([
      {
        kind: 'stale',
        detail:
          '10.0.0.1:6379 has 100 MiB free under maxmemory, less than the 246 MiB the larger backlog could take.',
      },
    ]);
  });

  it('goes stale when a faster rate gives another size', async () => {
    const { kind, findings } = backlogSetup();
    const action = await proposedTune(kind);
    findings.backlogPressure.mockReturnValue([
      {
        nodeAddr: '10.0.0.1:6379',
        level: 'critical',
        since: NOW - CONFIG_TUNE_HOLD_MS,
        lastAt: NOW,
        coverageSec: 1,
        bytesPerSecEwma: 8 * MIB,
        bytesPerSecPeak: 10 * MIB,
        replBacklogSize: 10 * MIB,
      },
    ]);
    expect(await kind.validate(action)).toEqual([
      {
        kind: 'stale',
        detail: `The formula now gives ${1024 * MIB} for repl-backlog-size, not ${256 * MIB}.`,
      },
    ]);
  });

  it('sets the size on every node, reads it back, and reverts it', async () => {
    const { kind, values, context } = backlogSetup();
    const action = await proposedTune(kind);
    const result = await kind.execute(action, context);
    expect(result.nodes.map((each) => each.status)).toEqual(['done', 'done', 'done']);
    expect(Object.values(values)).toEqual(Array(3).fill(String(256 * MIB)));
    const revert = kind.revert({ ...action, state: 'succeeded', result } as Action);
    expect(revert?.commands.map((each) => each.command)).toEqual(
      Array(3).fill(`CONFIG SET repl-backlog-size ${10 * MIB}`),
    );
  });

  it('waits a day after its own raise, and has its own label', async () => {
    const { kind } = backlogSetup({
      actions: [
        migrationCancelAction({
          kind: 'config_tune',
          state: 'succeeded',
          endedAt: NOW - 60_000,
          payload: {
            tuneId: 'repl_backlog',
            parameter: 'repl-backlog-size',
            target: String(16 * MIB),
            persist: false,
            nodes: [],
            evidence: {},
          } satisfies ConfigTunePayload,
        }),
      ],
    });
    expect(await kind.discover('conn-1')).toEqual([]);
    expect(kind.ignoreLabelOf('repl_backlog')).toBe('Replication backlog size');
  });

  const proposedTune = async (kind: ConfigTuneKind) => {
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
});

describe('active defragmentation', () => {
  const GIB = 1024 * MIB;
  const DAY = 24 * 60 * 60_000;

  function defragSetup(
    options: {
      values?: Record<string, string>;
      held?: Array<{ nodeAddr?: string; since?: number; lastAt?: number; fragBytes?: number }>;
      allocators?: Record<string, string>;
      cpuCritical?: boolean;
      actions?: Action[];
    } = {},
  ) {
    const values: Record<string, string> = { n1: 'no', n2: 'no', n3: 'no', ...options.values };
    const cluster: jest.Mocked<ConfigClusterPort> = {
      readSlotMoves: jest.fn().mockResolvedValue({
        report: { jobViews: [], finishedJobs: [], failed: [] },
        nodes: NODES,
      }),
      callNode: jest.fn(async (_connectionId, target, args): Promise<NodeCommandCall> => {
        if (args[0] === 'INFO' && args[1] === 'server') {
          return { status: 'replied', reply: '# Server\r\nvalkey_version:9.2.2\r\n' };
        }
        if (args[0] === 'INFO' && args[1] === 'memory') {
          const allocator = options.allocators?.[target.id] ?? 'jemalloc-5.3.0';
          return { status: 'replied', reply: `# Memory\r\nmem_allocator:${allocator}\r\n` };
        }
        if (args[1] === 'GET') return { status: 'replied', reply: [args[2], values[target.id]] };
        if (args[1] === 'SET') {
          values[target.id] = args[3];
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
    const findings = {
      cobPressure: jest.fn((_connectionId: string) => []),
      largeReplyPressure: jest.fn((_connectionId: string) => []),
      clientRefusals: jest.fn((_connectionId: string) => []),
      backlogPressure: jest.fn((_connectionId: string) => []),
      fragmentedNodes: jest.fn((_connectionId: string) =>
        (options.held ?? [{}]).map((each) => ({
          nodeAddr: each.nodeAddr ?? '10.0.0.1:6379',
          since: each.since ?? NOW - ACTIVE_DEFRAG_HOLD_MS,
          lastAt: each.lastAt ?? NOW,
          ratio: 4.44,
          fragBytes: each.fragBytes ?? 845 * MIB,
          usedMemory: 246 * MIB,
          rss: 1.1 * GIB,
          allocator: 'jemalloc-5.3.0',
        })),
      ),
      cpuCritical: jest.fn((_connectionId: string) => options.cpuCritical ?? false),
    };
    const storage = {
      listActions: jest.fn(async (_connectionId: string, params: { states?: string[] }) => ({
        items: (options.actions ?? []).filter(
          (action) => !params.states || params.states.includes(action.state),
        ),
        nextCursor: null,
      })),
      listActionIgnores: jest.fn(async () => []),
    };
    const kind = new ConfigTuneKind({ cluster, findings, support, storage, now: () => NOW });
    const context = { now: () => NOW, note: async (_result: ActionNodeResult) => {} };
    return { kind, values, findings, context };
  }

  it('turns it on on every node for a node fragmented for 30 minutes, with the numbers', async () => {
    const { kind } = defragSetup({
      held: [{}, { nodeAddr: '10.0.0.2:6379', fragBytes: 300 * MIB }],
    });
    const [draft] = await kind.discover('conn-1');
    expect(draft.title).toBe('Turn on active defragmentation on 3 nodes');
    expect(draft.payload).toMatchObject({
      tuneId: 'activedefrag',
      parameter: 'activedefrag',
      target: 'yes',
      evidence: { ratio: 4.44, fragBytes: 845 * MIB, usedMemory: 246 * MIB, nodesFragmented: 2 },
    });
    expect(draft.commands.map((each) => each.command)).toEqual(
      Array(3).fill('CONFIG SET activedefrag yes'),
    );
    expect(draft.reason).toContain(
      '10.0.0.1:6379 holds 246 MiB of data in 1126 MiB of memory: its allocator has 845 MiB it cannot use (ratio 4.44), for at least 30 minutes, as do 1 other node (10.0.0.2:6379).',
    );
    expect(draft.reason).toContain('stops by itself once less than 100 MB is fragmented');
    expect(draft.reason).toContain('This sets activedefrag yes on every node');
  });

  it('waits 30 minutes from the first read', async () => {
    const { kind } = defragSetup({ held: [{ since: NOW - ACTIVE_DEFRAG_HOLD_MS + 1 }] });
    expect(await kind.discover('conn-1')).toEqual([]);
  });

  it('proposes nothing when a node already has it on, or does not run jemalloc', async () => {
    expect(await defragSetup({ values: { n2: 'yes' } }).kind.discover('conn-1')).toEqual([]);
    expect(
      await defragSetup({ values: { n1: 'yes', n2: 'yes', n3: 'yes' } }).kind.discover('conn-1'),
    ).toEqual([]);
    expect(await defragSetup({ allocators: { n3: 'libc' } }).kind.discover('conn-1')).toEqual([]);
  });

  it('does not propose it for 30 days after a node refused it', async () => {
    const refused = (endedAt: number, message: string) =>
      migrationCancelAction({
        kind: 'config_tune',
        state: 'failed',
        endedAt,
        payload: {
          tuneId: 'activedefrag',
          parameter: 'activedefrag',
          target: 'yes',
          persist: false,
          nodes: [],
          evidence: {},
        } satisfies ConfigTunePayload,
        result: {
          nodes: [
            {
              nodeId: 'n1',
              address: '10.0.0.1:6379',
              status: 'failed',
              message,
              before: 'no',
              after: 'no',
              at: endedAt,
            },
          ],
          verified: false,
          warnings: [],
        },
      });
    const refusal =
      "ERR CONFIG SET failed (possibly related to argument 'activedefrag') - Active defragmentation cannot be enabled: it requires a Valkey server compiled with a modified Jemalloc.";
    // Two days ago: past the 24-hour settle, still held back.
    const { kind } = defragSetup({ actions: [refused(NOW - 2 * DAY, refusal)] });
    const [blocker] = await kind.validate(await proposedDefrag(defragSetup().kind));
    expect(blocker.kind).toBe('stale');
    expect(blocker.detail).toContain('does not propose it again for 30 days');
    expect(await kind.discover('conn-1')).toEqual([]);
    // Another failure, or a refusal more than 30 days ago, does not hold it back.
    expect(
      await defragSetup({ actions: [refused(NOW - 2 * DAY, 'connection reset')] }).kind.discover(
        'conn-1',
      ),
    ).toHaveLength(1);
    expect(
      await defragSetup({ actions: [refused(NOW - 31 * DAY, refusal)] }).kind.discover('conn-1'),
    ).toHaveLength(1);
  });

  it('waits while a CPU or load check is at CRITICAL', async () => {
    const { kind, findings } = defragSetup();
    const action = await proposedDefrag(kind);
    findings.cpuCritical.mockReturnValue(true);
    const [blocker] = await kind.validate(action);
    expect(blocker).toEqual({
      kind: 'unknown',
      detail: 'A CPU or load check of the cluster is at CRITICAL: active defrag would add to it.',
    });
    expect(await defragSetup({ cpuCritical: true }).kind.discover('conn-1')).toEqual([]);
  });

  it('is stale once no node is fragmented, or it was turned on', async () => {
    const { kind, findings, values } = defragSetup();
    const action = await proposedDefrag(kind);
    values.n1 = 'yes';
    values.n2 = 'yes';
    values.n3 = 'yes';
    expect((await kind.validate(action))[0].kind).toBe('stale');
    findings.fragmentedNodes.mockReturnValue([]);
    expect(await kind.validate(action)).toEqual([
      {
        kind: 'stale',
        detail: 'No node of the cluster is fragmented past the thresholds any more.',
      },
    ]);
  });

  it('sets it on every node, reads it back, and reverts it', async () => {
    const { kind, values, context } = defragSetup();
    const action = await proposedDefrag(kind);
    const result = await kind.execute(action, context);
    expect(result.nodes.map((each) => each.status)).toEqual(['done', 'done', 'done']);
    expect(Object.values(values)).toEqual(['yes', 'yes', 'yes']);
    const revert = kind.revert({ ...action, state: 'succeeded', result } as Action);
    expect(revert?.commands.map((each) => each.command)).toEqual(
      Array(3).fill('CONFIG SET activedefrag no'),
    );
    expect(kind.ignoreLabelOf('activedefrag')).toBe('Active defragmentation');
  });

  const proposedDefrag = async (kind: ConfigTuneKind) => {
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
});
