import {
  SECRET_CONFIG_PARAMETERS,
  type Action,
  type ActionListParams,
  type ActionNodeResult,
  type ConfigSetPayload,
} from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import {
  CONFIG_DRIFT_PARAMETERS,
  driftMajorityOf,
  driftNameFor,
  driftParameterOf,
} from '../kinds/config-drift';
import { ConfigSetKind, type ConfigFix, type ConfigSetClusterPort } from '../kinds/config-set.kind';
import type { ActionDraft } from '../action-kind';
import { configSetAction } from './action-fixtures';

const MINUTE = 60_000;
const P = 'latency-monitor-threshold';

interface FakeNode {
  id: string;
  role: 'master' | 'replica';
  server: { type: 'valkey' | 'redis'; version: string } | 'down';
  config: Record<string, string>;
  // CONFIG GET fails on this node.
  unreadable?: boolean;
}

function infoOf(server: { type: 'valkey' | 'redis'; version: string }): string {
  return server.type === 'valkey'
    ? `# Server\r\nredis_version:7.2.4\r\nserver_name:valkey\r\nvalkey_version:${server.version}\r\n`
    : `# Server\r\nredis_version:${server.version}\r\n`;
}

const address = (id: string) => `10.0.0.${id.slice(1)}:6379`;

function fakeNodes(
  values: string[],
  server: { type: 'valkey' | 'redis'; version: string } = { type: 'valkey', version: '9.2.1' },
) {
  return values.map(
    (value, index): FakeNode => ({
      id: `n${index + 1}`,
      role: index < Math.ceil(values.length / 2) ? 'master' : 'replica',
      server,
      config: { [P]: value, loglevel: 'notice' },
    }),
  );
}

function setup(
  nodes: FakeNode[],
  options: { ignored?: string[]; history?: Action[]; fixes?: ConfigFix[] } = {},
) {
  const clock = { now: 0 };
  const sent: Array<[string, string[]]> = [];
  const byId = new Map(nodes.map((each) => [each.id, each]));
  const listed = (): SlotMoveNode[] =>
    nodes.map((each) => ({
      id: each.id,
      role: each.role,
      state: 'healthy',
      slots: [],
      address: address(each.id),
    }));
  const call = (nodeId: string, args: readonly string[]): NodeCommandCall => {
    const fake = byId.get(nodeId);
    if (!fake) return { status: 'not_sent', message: 'gone' };
    if (args[0] === 'INFO') {
      return fake.server === 'down'
        ? { status: 'not_sent', message: 'down' }
        : { status: 'replied', reply: infoOf(fake.server) };
    }
    if (args[1] === 'GET') {
      if (fake.unreadable) return { status: 'not_sent', message: 'timed out' };
      return {
        status: 'replied',
        reply: args
          .slice(2)
          .flatMap((name) => (name in fake.config ? [name, fake.config[name]] : [])),
      };
    }
    if (args[1] === 'SET') {
      fake.config[args[2]] = args[3];
      return { status: 'replied', reply: 'OK' };
    }
    return { status: 'replied', reply: 'OK' };
  };
  const cluster: jest.Mocked<ConfigSetClusterPort> = {
    readSlotMoves: jest.fn(async (_connectionId: string) => ({
      report: { jobViews: [], finishedJobs: [], failed: [] },
      nodes: listed(),
    })),
    callNode: jest.fn(async (_connectionId, target, args) => {
      sent.push([target.id, [...args]]);
      return call(target.id, args);
    }),
  };
  const ignores = (options.ignored ?? []).map((key) => ({
    connectionId: 'seed',
    kind: 'config_set' as const,
    key,
    createdAt: 1,
    createdBy: null,
  }));
  const storage = {
    listActions: jest.fn().mockResolvedValue({ items: options.history ?? [], nextCursor: null }),
    listActionIgnores: jest.fn().mockResolvedValue(ignores),
  };
  const hazards = { getHazards: jest.fn().mockResolvedValue([]) };
  const kind = new ConfigSetKind({
    cluster,
    hazards,
    fixes: options.fixes,
    support: { shared: jest.fn(), clusterEnabled: jest.fn(), flag: jest.fn() },
    storage,
    now: () => clock.now,
  });
  // Four reads 10 minutes apart: the last one is 30 minutes after the first.
  const settle = async (): Promise<ActionDraft[]> => {
    let drafts: ActionDraft[] = [];
    for (let read = 0; read < 4; read += 1) {
      drafts = await kind.discover('seed');
      clock.now += 10 * MINUTE;
    }
    clock.now -= 10 * MINUTE;
    return drafts;
  };
  const gets = () => sent.filter(([, args]) => args[1] === 'GET');
  const sets = () => sent.filter(([, args]) => args[1] === 'SET');
  const actionOf = (draft: ActionDraft): Action =>
    configSetAction({
      findingKey: draft.findingKey,
      title: draft.title,
      nodeIds: draft.nodeIds,
      commands: draft.commands,
      payload: draft.payload,
    });
  const context = (notes: ActionNodeResult[] = []) => ({
    now: () => clock.now,
    note: async (result: ActionNodeResult) => {
      notes.push(result);
    },
  });
  return {
    kind,
    cluster,
    hazards,
    storage,
    clock,
    sent,
    settle,
    gets,
    sets,
    byId,
    actionOf,
    context,
  };
}

describe('the drift majority', () => {
  it.each([
    ['2 of 3', ['0', '0', '100'], '0'],
    ['8 of 12', [...Array(8).fill('100'), '0', '0', '5', '5'], '100'],
    ['7 of 12', [...Array(7).fill('100'), ...Array(5).fill('0')], null],
    ['1 of 2', ['0', '100'], null],
    ['a three-way split', ['0', '0', '1', '1', '2', '2'], null],
    ['no difference', ['0', '0', '0'], null],
    ['strings that mean the same bytes', ['1gb', '1073741824', '1073741824'], '1073741824'],
  ])('%s', (_name, values, expected) => {
    expect(driftMajorityOf(values)).toBe(expected);
  });

  it('compares exact strings: 1gb and 1073741824 are different values', () => {
    expect(driftMajorityOf(['1gb', '1gb', '1073741824'])).toBe('1gb');
  });
});

describe('the drift allow-list', () => {
  it('holds no secret parameter', () => {
    for (const row of CONFIG_DRIFT_PARAMETERS) {
      expect(SECRET_CONFIG_PARAMETERS.has(row.name)).toBe(false);
      if (row.alias) expect(SECRET_CONFIG_PARAMETERS.has(row.alias)).toBe(false);
    }
    expect(driftParameterOf('requirepass')).toBeNull();
    expect(SECRET_CONFIG_PARAMETERS.has('tls-alt-key-file-pass')).toBe(true);
  });

  it('knows a pair by either name and names it for the server', () => {
    const row = driftParameterOf('slowlog-log-slower-than');
    expect(row?.name).toBe('commandlog-execution-slower-than');
    expect(driftNameFor(row!, { type: 'valkey', version: '9.2.1' })).toBe(
      'commandlog-execution-slower-than',
    );
    expect(driftNameFor(row!, { type: 'valkey', version: '8.0.4' })).toBe(
      'slowlog-log-slower-than',
    );
    expect(driftNameFor(row!, { type: 'redis', version: '8.2.0' })).toBe('slowlog-log-slower-than');
  });

  it('lists the encoding thresholds', () => {
    expect(
      CONFIG_DRIFT_PARAMETERS.filter((row) => row.group === 'encoding thresholds').map(
        (row) => row.name,
      ),
    ).toEqual([
      'hash-max-listpack-entries',
      'hash-max-listpack-value',
      'list-max-listpack-size',
      'set-max-intset-entries',
      'set-max-listpack-entries',
      'set-max-listpack-value',
      'zset-max-listpack-entries',
      'zset-max-listpack-value',
    ]);
  });
});

describe('ConfigSetKind drift discovery', () => {
  it('proposes setting the odd node to the value the rest of the cluster holds', async () => {
    const { settle } = setup(fakeNodes(['100', '100', '0', '100', '100', '100']));
    const drafts = await settle();
    expect(drafts).toHaveLength(1);
    const [draft] = drafts;
    expect(draft.findingKey).toMatch(/^drift:latency-monitor-threshold:[0-9a-f]{12}:[0-9a-f]{12}$/);
    expect(draft.title).toBe('Set latency-monitor-threshold to 100 on 10.0.0.3:6379');
    expect(draft.reason).toBe(
      '5 of 6 nodes have latency-monitor-threshold 100. 10.0.0.3:6379 has 0.',
    );
    expect(draft.nodeIds).toEqual(['n3']);
    expect(draft.commands).toEqual([
      {
        nodeId: 'n3',
        address: '10.0.0.3:6379',
        command: 'CONFIG SET latency-monitor-threshold 100',
      },
    ]);
    expect(draft.payload).toEqual({
      source: 'drift',
      parameter: P,
      target: '100',
      persist: false,
      nodes: [{ nodeId: 'n3', address: '10.0.0.3:6379', current: '0' }],
      agreeing: ['n1', 'n2', 'n4', 'n5', 'n6'].map((id) => ({ nodeId: id, address: address(id) })),
    });
  });

  it('names every odd node and what each holds, 8 of 12', async () => {
    const values = [...Array(8).fill('100'), '0', '0', '5', '100'];
    values[11] = '5';
    const { settle } = setup(fakeNodes(values));
    const [draft] = await settle();
    expect(draft.title).toBe('Set latency-monitor-threshold to 100 on 4 nodes');
    expect(draft.reason).toBe(
      '8 of 12 nodes have latency-monitor-threshold 100. 10.0.0.10:6379 and 10.0.0.9:6379 have 0. 10.0.0.11:6379 and 10.0.0.12:6379 have 5.',
    );
    // Primaries first, then replicas, each in node id order.
    expect(draft.nodeIds).toEqual(['n10', 'n11', 'n12', 'n9']);
  });

  it.each([
    ['7 of 12', [...Array(7).fill('100'), ...Array(5).fill('0')]],
    ['two nodes', ['100', '0']],
    ['a three-way split', ['0', '0', '1', '1', '2', '2']],
  ])('proposes nothing for %s', async (_name, values) => {
    const { settle } = setup(fakeNodes(values));
    expect(await settle()).toEqual([]);
  });

  it('reads every allow-listed parameter in one CONFIG GET per node and never a secret', async () => {
    const { settle, gets } = setup(fakeNodes(['0', '0', '100']));
    await settle();
    const reads = gets();
    expect(reads.length).toBe(3 * 4);
    for (const [, args] of reads) {
      expect(args.slice(2).some((name) => SECRET_CONFIG_PARAMETERS.has(name))).toBe(false);
      expect(args.slice(2).every((name) => driftParameterOf(name) !== null)).toBe(true);
      expect(args).toContain('commandlog-execution-slower-than');
      expect(args).not.toContain('slowlog-log-slower-than');
    }
  });

  it('never proposes a parameter that is not on the list', async () => {
    const nodes = fakeNodes(['0', '0', '0']);
    nodes[2].config.maxmemory = '1';
    nodes[0].config.maxmemory = '2';
    nodes[1].config.maxmemory = '2';
    const { settle, gets } = setup(nodes);
    expect(await settle()).toEqual([]);
    expect(gets().some(([, args]) => args.includes('maxmemory'))).toBe(false);
  });

  it('proposes nothing for a parameter one node does not have', async () => {
    const nodes = fakeNodes(['100', '100', '0']);
    delete nodes[1].config[P];
    expect(await setup(nodes).settle()).toEqual([]);
  });

  it('proposes nothing when a node cannot be read', async () => {
    const nodes = fakeNodes(['100', '100', '0']);
    nodes[0].unreadable = true;
    expect(await setup(nodes).settle()).toEqual([]);
  });

  it('proposes nothing when the nodes run different versions or one version cannot be read', async () => {
    const mixed = fakeNodes(['100', '100', '0']);
    mixed[2].server = { type: 'valkey', version: '9.0.3' };
    expect(await setup(mixed).settle()).toEqual([]);
    const down = fakeNodes(['100', '100', '0']);
    down[1].server = 'down';
    const { settle, gets } = setup(down);
    expect(await settle()).toEqual([]);
    expect(gets()).toEqual([]);
  });

  it('proposes one fix for an alias pair, named for what the server knows', async () => {
    const nodes = fakeNodes(['0', '0', '0'], { type: 'valkey', version: '8.0.4' });
    nodes.forEach((each, index) => {
      each.config['slowlog-log-slower-than'] = index === 2 ? '5' : '10000';
    });
    const { settle, gets } = setup(nodes);
    const drafts = await settle();
    expect(drafts.map((draft) => draft.title)).toEqual([
      'Set slowlog-log-slower-than to 10000 on 10.0.0.3:6379',
    ]);
    expect(drafts[0].findingKey).toMatch(/^drift:commandlog-execution-slower-than:/);
    expect(gets()[0][1]).not.toContain('commandlog-execution-slower-than');
  });

  it('reads Valkey 8.1 and later by the commandlog name only', async () => {
    const nodes = fakeNodes(['0', '0', '0']);
    nodes.forEach((each, index) => {
      each.config['commandlog-execution-slower-than'] = index === 0 ? '5' : '10000';
      each.config['slowlog-log-slower-than'] = each.config['commandlog-execution-slower-than'];
    });
    const drafts = await setup(nodes).settle();
    expect(drafts.map((draft) => draft.title)).toEqual([
      'Set commandlog-execution-slower-than to 10000 on 10.0.0.1:6379',
    ]);
  });

  it('does not offer cluster-slot-stats-enabled on Redis', async () => {
    const nodes = fakeNodes(['0', '0', '0'], { type: 'redis', version: '8.2.1' });
    nodes.forEach((each, index) => {
      each.config['cluster-slot-stats-enabled'] = index === 0 ? 'no' : 'yes';
    });
    const { settle, gets } = setup(nodes);
    expect(await settle()).toEqual([]);
    expect(gets()[0][1]).not.toContain('cluster-slot-stats-enabled');
  });

  it('notes that an encoding threshold applies to keys as they are written', async () => {
    const nodes = fakeNodes(['0', '0', '0']);
    nodes.forEach((each, index) => {
      each.config['hash-max-listpack-entries'] = index === 1 ? '128' : '512';
    });
    const [draft] = await setup(nodes).settle();
    expect(draft.reason).toBe(
      '2 of 3 nodes have hash-max-listpack-entries 512. 10.0.0.2:6379 has 128. Applies to keys as they are written; existing keys keep their encoding until then.',
    );
  });

  it('quotes an empty or multi-word value and sets the string exactly as read', async () => {
    const nodes = fakeNodes(['0', '0', '0']);
    nodes.forEach((each, index) => {
      each.config['latency-tracking-info-percentiles'] = index === 0 ? '' : '50 99 99.9';
    });
    const [draft] = await setup(nodes).settle();
    expect(draft.commands[0].command).toBe(
      'CONFIG SET latency-tracking-info-percentiles "50 99 99.9"',
    );
    expect(draft.reason).toContain('10.0.0.1:6379 has "".');
    expect(draft.payload).toMatchObject({ target: '50 99 99.9' });
    const kit = setup(nodes);
    await kit.kind.execute(kit.actionOf(draft), kit.context());
    expect(kit.sets()).toEqual([
      ['n1', ['CONFIG', 'SET', 'latency-tracking-info-percentiles', '50 99 99.9']],
    ]);
  });

  describe('the 30-minute rule', () => {
    it('proposes after 30 minutes of the same picture, not before', async () => {
      const { kind, clock } = setup(fakeNodes(['100', '100', '0']));
      for (const minute of [0, 10, 20]) {
        clock.now = minute * MINUTE;
        expect(await kind.discover('seed')).toEqual([]);
      }
      clock.now = 29 * MINUTE;
      expect(await kind.discover('seed')).toEqual([]);
      clock.now = 30 * MINUTE;
      expect(await kind.discover('seed')).toHaveLength(1);
    });

    it('reads at most once every 10 minutes and reuses the last read in between', async () => {
      const { kind, clock, gets, cluster } = setup(fakeNodes(['100', '100', '0']));
      for (const minute of [0, 1, 5, 9]) {
        clock.now = minute * MINUTE;
        await kind.discover('seed');
      }
      expect(gets()).toHaveLength(3);
      expect(cluster.readSlotMoves).toHaveBeenCalledTimes(1);
      clock.now = 10 * MINUTE;
      await kind.discover('seed');
      expect(gets()).toHaveLength(6);
    });

    it('starts again when the picture changes', async () => {
      const { kind, clock, byId } = setup(fakeNodes(['100', '100', '0']));
      for (const minute of [0, 10]) {
        clock.now = minute * MINUTE;
        await kind.discover('seed');
      }
      byId.get('n1')!.config[P] = '0';
      byId.get('n2')!.config[P] = '0';
      byId.get('n3')!.config[P] = '100';
      for (const minute of [20, 30, 40]) {
        clock.now = minute * MINUTE;
        expect(await kind.discover('seed')).toEqual([]);
      }
      clock.now = 50 * MINUTE;
      expect((await kind.discover('seed'))[0].title).toBe(
        'Set latency-monitor-threshold to 0 on 10.0.0.3:6379',
      );
    });

    it('proposes nothing on a read that could not see every node, and keeps counting', async () => {
      const { kind, clock, byId } = setup(fakeNodes(['100', '100', '0']));
      for (const minute of [0, 10]) {
        clock.now = minute * MINUTE;
        await kind.discover('seed');
      }
      byId.get('n1')!.unreadable = true;
      clock.now = 30 * MINUTE;
      expect(await kind.discover('seed')).toEqual([]);
      byId.get('n1')!.unreadable = false;
      clock.now = 40 * MINUTE;
      expect(await kind.discover('seed')).toHaveLength(1);
    });

    it('keeps counting after the nodes could not be listed, and the failure reaches the proposer', async () => {
      const { kind, clock, cluster } = setup(fakeNodes(['100', '100', '0']));
      await kind.discover('seed');
      cluster.readSlotMoves.mockRejectedValueOnce(new Error('down'));
      clock.now = 10 * MINUTE;
      await expect(kind.discover('seed')).rejects.toThrow('down');
      clock.now = 20 * MINUTE;
      expect(await kind.discover('seed')).toEqual([]);
      clock.now = 30 * MINUTE;
      expect(await kind.discover('seed')).toHaveLength(1);
    });

    it('measures the 30 minutes to the read that last saw the difference', async () => {
      const { kind, clock } = setup(fakeNodes(['100', '100', '0']));
      for (const minute of [0, 11, 22]) {
        clock.now = minute * MINUTE;
        await kind.discover('seed');
      }
      clock.now = 30 * MINUTE;
      expect(await kind.discover('seed')).toEqual([]);
      clock.now = 33 * MINUTE;
      expect(await kind.discover('seed')).toHaveLength(1);
    });

    it.each<[string, Action['state'], (readAt: number) => number | null, boolean]>([
      ['an approved action is fixing', 'approved', () => null, false],
      ['a running action is fixing', 'running', () => null, false],
      ['an action fixed after the read, even between ticks', 'succeeded', (at) => at + 1, false],
      [
        'an action fixed less than 30 minutes before the read',
        'succeeded',
        (at) => at - 29 * MINUTE,
        false,
      ],
      ['an action fixed 30 minutes before the read', 'succeeded', (at) => at - 30 * MINUTE, true],
      ['an action failed in the last day', 'failed', (at) => at - 23 * 60 * MINUTE, false],
      ['an action failed more than a day ago', 'failed', (at) => at - 25 * 60 * MINUTE, true],
    ])('when %s, proposes it: %s', async (_name, state, endedAt, proposed) => {
      const kit = setup(fakeNodes(['100', '100', '0']));
      const [draft] = await kit.settle();
      const readAt = kit.clock.now;
      kit.storage.listActions.mockImplementation(async (_id: string, params: ActionListParams) => ({
        items:
          params.findingKey === draft.findingKey
            ? [
                configSetAction({
                  findingKey: draft.findingKey,
                  state,
                  endedAt: endedAt(readAt),
                  payload: draft.payload,
                }),
              ]
            : [],
        nextCursor: null,
      }));
      expect(await kit.kind.discover('seed')).toHaveLength(proposed ? 1 : 0);
    });

    it('reads the 30-day history once per read, not on every tick', async () => {
      const kit = setup(fakeNodes(['100', '100', '0']));
      await kit.settle();
      const history = () =>
        kit.storage.listActions.mock.calls.filter(([, params]) => params.createdFrom !== undefined)
          .length;
      const before = history();
      await kit.kind.discover('seed');
      await kit.kind.discover('seed');
      expect(history()).toBe(before);
      kit.clock.now += 10 * MINUTE;
      await kit.kind.discover('seed');
      expect(history()).toBe(before + 1);
    });
  });

  it('does not propose an ignored parameter', async () => {
    const { settle } = setup(fakeNodes(['100', '100', '0']), { ignored: [P] });
    expect(await settle()).toEqual([]);
  });

  it('says when the parameter was set before by a drift fix that has changed back', async () => {
    const earlier = configSetAction({
      state: 'succeeded',
      endedAt: Date.UTC(2026, 10, 20, 9),
      createdAt: Date.UTC(2026, 10, 20, 8),
      payload: {
        source: 'drift',
        parameter: P,
        target: '100',
        persist: false,
        nodes: [{ nodeId: 'n3', address: '10.0.0.3:6379', current: '0' }],
      },
      result: {
        nodes: [
          {
            nodeId: 'n3',
            address: '10.0.0.3:6379',
            status: 'done',
            message: null,
            before: '0',
            after: '100',
            at: Date.UTC(2026, 10, 20, 9),
          },
        ],
        verified: true,
        warnings: [],
      },
    });
    const { settle, clock } = setup(fakeNodes(['100', '100', '0']), { history: [earlier] });
    clock.now = Date.UTC(2026, 11, 4, 9);
    const [draft] = await settle();
    expect(draft.reason).toBe(
      '2 of 3 nodes have latency-monitor-threshold 100. 10.0.0.3:6379 has 0. This was set on 2026-11-20 and has changed back, usually because the node restarted with its old config file.',
    );
  });

  it.each<[string, string[]]>([
    ['another node', ['100', '0', '100']],
    ['a value the node did not hold before', ['100', '100', '7']],
  ])('does not say it changed back when the earlier fix set %s', async (_name, values) => {
    const earlier = configSetAction({
      state: 'succeeded',
      endedAt: Date.UTC(2026, 10, 20, 9),
      payload: { source: 'drift', parameter: P, target: '100', persist: false, nodes: [] },
      result: {
        nodes: [
          {
            nodeId: 'n3',
            address: '10.0.0.3:6379',
            status: 'done',
            message: null,
            before: '0',
            after: '100',
            at: 1,
          },
        ],
        verified: true,
        warnings: [],
      },
    });
    const { settle, clock } = setup(fakeNodes(values), { history: [earlier] });
    clock.now = Date.UTC(2026, 11, 4, 9);
    const [draft] = await settle();
    expect(draft.reason).not.toContain('changed back');
  });

  it('reads every page of the history', async () => {
    const { settle, storage } = setup(fakeNodes(['100', '100', '0']));
    storage.listActions
      .mockResolvedValueOnce({ items: [], nextCursor: 'next' })
      .mockResolvedValue({ items: [], nextCursor: null });
    await settle();
    expect(storage.listActions).toHaveBeenCalledWith(
      'seed',
      expect.objectContaining({ cursor: 'next' }),
    );
  });

  it('keeps the drafts of one source when the other fails', async () => {
    const kit = setup(fakeNodes(['100', '100', '0']), {
      fixes: [
        {
          hazardId: 'h',
          parameter: 'x',
          target: '1',
          scope: 'every_node',
          title: 't',
          reason: 'r',
        },
      ],
    });
    const [draft] = await kit.settle();
    expect(draft).toBeDefined();
    kit.hazards.getHazards.mockRejectedValue(new Error('hazards down'));
    expect(await kit.kind.discover('seed')).toEqual([draft]);
    kit.storage.listActionIgnores.mockRejectedValue(new Error('storage down'));
    await expect(kit.kind.discover('seed')).rejects.toThrow('hazards down');
  });

  it.each<[string, Partial<Action>]>([
    ['was reverted', { revertedBy: 'act:9' }],
    ['is older than 30 days', { endedAt: Date.UTC(2026, 9, 1) }],
    [
      'was a hazard fix',
      {
        payload: {
          source: 'hazard',
          hazardId: 'h',
          parameter: P,
          target: '100',
          persist: false,
          nodes: [],
        },
      },
    ],
  ])('leaves out the note when the earlier fix %s', async (_name, overrides) => {
    const earlier = configSetAction({
      state: 'succeeded',
      endedAt: Date.UTC(2026, 10, 20, 9),
      payload: { source: 'drift', parameter: P, target: '100', persist: false, nodes: [] },
      result: {
        nodes: [
          {
            nodeId: 'n3',
            address: '10.0.0.3:6379',
            status: 'done',
            message: null,
            before: '0',
            after: '100',
            at: Date.UTC(2026, 10, 20, 9),
          },
        ],
        verified: true,
        warnings: [],
      },
      ...overrides,
    });
    const { settle, clock } = setup(fakeNodes(['100', '100', '0']), { history: [earlier] });
    clock.now = Date.UTC(2026, 11, 4, 9);
    const [draft] = await settle();
    expect(draft.reason).not.toContain('This was set on');
  });
});

describe('ConfigSetKind drift proposals', () => {
  async function proposed(values = ['100', '100', '0', '100', '100', '100']) {
    const kit = setup(fakeNodes(values));
    const [draft] = await kit.settle();
    return { ...kit, draft, action: kit.actionOf(draft) };
  }

  describe('finding key and replaces', () => {
    it('gives a changed target or a changed set of odd nodes a new key that replaces the open one', async () => {
      const first = await proposed(['100', '100', '0', '100', '100', '100']);
      const otherNode = await proposed(['100', '100', '100', '0', '100', '100']);
      const otherTarget = await proposed(['5', '5', '0', '5', '5', '5']);
      expect(
        new Set([first.draft, otherNode.draft, otherTarget.draft].map((d) => d.findingKey)).size,
      ).toBe(3);
      expect(first.kind.replaces(first.action, otherNode.draft)).toBe(true);
      expect(first.kind.replaces(first.action, otherTarget.draft)).toBe(true);
      expect(first.kind.replaces(first.action, first.draft)).toBe(false);
      expect(first.kind.replaces({ ...first.action, revertOf: 'act:0' }, otherNode.draft)).toBe(
        false,
      );
    });

    it('gives an odd node that moves to another value a new key that replaces the open one', async () => {
      const first = await proposed(['100', '100', '0', '100', '100', '100']);
      const moved = await proposed(['100', '100', '7', '100', '100', '100']);
      expect(moved.draft.findingKey).not.toBe(first.draft.findingKey);
      expect(first.kind.replaces(first.action, moved.draft)).toBe(true);
    });

    it('keeps a rejection quiet only for the same parameter on the same nodes', async () => {
      const first = await proposed(['100', '100', '0', '100', '100', '100']);
      const moved = await proposed(['100', '100', '7', '100', '100', '100']);
      const otherNode = await proposed(['100', '100', '0', '0', '100', '100']);
      const otherTarget = await proposed(['5', '5', '0', '5', '5', '5']);
      const rejected = { ...first.action, state: 'rejected' as const };
      expect(first.kind.rejectionCovers(rejected, first.draft)).toBe(true);
      expect(first.kind.rejectionCovers(rejected, moved.draft)).toBe(true);
      expect(first.kind.rejectionCovers(rejected, otherTarget.draft)).toBe(true);
      expect(first.kind.rejectionCovers(rejected, otherNode.draft)).toBe(false);
      const hazard = configSetAction({
        state: 'rejected',
        payload: {
          source: 'hazard',
          hazardId: 'h',
          parameter: P,
          target: '100',
          persist: false,
          nodes: [],
        },
      });
      expect(first.kind.rejectionCovers(hazard, first.draft)).toBe(false);
    });

    it('does not let a drift fix and a hazard fix on one parameter collide', async () => {
      const { kind, action, draft } = await proposed();
      const hazard = configSetAction({
        findingKey: `config:${P}:abc`,
        payload: {
          source: 'hazard',
          hazardId: 'h',
          parameter: P,
          target: '100',
          persist: false,
          nodes: [],
        },
      });
      expect(draft.findingKey).not.toBe(hazard.findingKey);
      expect(kind.replaces(hazard, draft)).toBe(false);
      expect(
        kind.replaces(action, { ...draft, findingKey: hazard.findingKey, payload: hazard.payload }),
      ).toBe(false);
    });

    it('offers to stop proposing the parameter, by its canonical name', async () => {
      const { kind, action } = await proposed();
      expect(kind.ignoreKeyOf(action)).toBe(P);
      expect(kind.ignoreKeyOf({ ...action, revertOf: 'act:0' })).toBeNull();
      expect(kind.ignoreKeyOf(configSetAction())).toBeNull();
      expect(
        kind.ignoreKeyOf({
          ...action,
          payload: {
            ...(action.payload as object),
            parameter: 'slowlog-max-len',
          } as Action['payload'],
        }),
      ).toBe('commandlog-slow-execution-max-len');
      expect(kind.ignoreLabelOf('commandlog-slow-execution-max-len')).toBe(
        'commandlog-slow-execution-max-len (slowlog-max-len)',
      );
    });
  });

  describe('validate', () => {
    it('passes while the picture holds', async () => {
      const { kind, action } = await proposed();
      expect(await kind.validate(action)).toEqual([]);
    });

    it('goes stale while a raise of the same parameter is open', async () => {
      const kit = await proposed();
      kit.storage.listActions.mockResolvedValue({
        items: [
          configSetAction({
            kind: 'config_tune',
            state: 'proposed',
            payload: { ...(kit.action.payload as object), parameter: P } as Action['payload'],
          }),
        ],
        nextCursor: null,
      });
      expect(await kit.kind.validate(kit.action)).toEqual([
        { kind: 'stale', detail: `A raise of ${P} is open on this cluster.` },
      ]);
    });

    it.each<[string, (kit: Awaited<ReturnType<typeof proposed>>) => void | Action, string]>([
      [
        'the parameter is no longer on the list',
        ({ action }) => ({
          ...action,
          payload: { ...(action.payload as object), parameter: 'maxmemory' } as Action['payload'],
        }),
        'BetterDB no longer offers drift fixes for maxmemory.',
      ],
      [
        'an odd node already has the target',
        ({ byId }) => {
          byId.get('n3')!.config[P] = '100';
        },
        '10.0.0.3:6379 already has latency-monitor-threshold 100.',
      ],
      [
        'an odd node holds another value than recorded',
        ({ byId }) => {
          byId.get('n3')!.config[P] = '7';
        },
        '10.0.0.3:6379 changed latency-monitor-threshold since this was proposed.',
      ],
      [
        'an agreeing node no longer holds the target',
        ({ byId }) => {
          byId.get('n5')!.config[P] = '7';
        },
        '10.0.0.5:6379 no longer has latency-monitor-threshold 100.',
      ],
      [
        'the parameter is gone from a node',
        ({ byId }) => {
          delete byId.get('n2')!.config[P];
        },
        '10.0.0.2:6379 has no parameter latency-monitor-threshold.',
      ],
      [
        'the versions no longer agree',
        ({ byId }) => {
          byId.get('n6')!.server = { type: 'valkey', version: '9.0.3' };
        },
        'The nodes of the cluster run different server versions now.',
      ],
    ])('is stale when %s', async (_name, change, detail) => {
      const kit = await proposed();
      const action = change(kit) ?? kit.action;
      expect(await kit.kind.validate(action)).toEqual([{ kind: 'stale', detail }]);
    });

    it('is stale when two-thirds no longer hold the target over the current nodes', async () => {
      const kit = await proposed();
      const action = {
        ...kit.action,
        payload: { ...(kit.action.payload as ConfigSetPayload), agreeing: [] },
      };
      kit.byId.get('n1')!.config[P] = '7';
      kit.byId.get('n2')!.config[P] = '7';
      expect(await kit.kind.validate(action)).toEqual([
        {
          kind: 'stale',
          detail: 'Fewer than two-thirds of the nodes have latency-monitor-threshold 100 now.',
        },
      ]);
    });

    it('is stale when a node joined with another value, not when it joined with the target', async () => {
      const kit = await proposed();
      const listedWith = (value: string) => {
        kit.byId.set('n7', {
          id: 'n7',
          role: 'replica',
          server: kit.byId.get('n1')!.server,
          config: { [P]: value },
        });
        kit.cluster.readSlotMoves.mockResolvedValueOnce({
          report: { jobViews: [], finishedJobs: [], failed: [] },
          nodes: [...kit.byId.keys()].map((id) => ({
            id,
            role: 'master' as const,
            state: 'healthy' as const,
            slots: [],
            address: address(id),
          })),
        });
      };
      listedWith('7');
      expect(await kit.kind.validate(kit.action)).toEqual([
        {
          kind: 'stale',
          detail: '10.0.0.7:6379 has latency-monitor-threshold 7, which this does not change.',
        },
      ]);
      listedWith('100');
      expect(await kit.kind.validate(kit.action)).toEqual([]);
    });

    it('is stale when an odd node left the cluster or the cluster shrank below three nodes', async () => {
      const kit = await proposed();
      const listedWithout = (ids: string[]) =>
        kit.cluster.readSlotMoves.mockResolvedValueOnce({
          report: { jobViews: [], finishedJobs: [], failed: [] },
          nodes: ids.map((id) => ({
            id,
            role: 'master' as const,
            state: 'healthy' as const,
            slots: [],
            address: address(id),
          })),
        });
      listedWithout(['n1', 'n2', 'n4', 'n5', 'n6']);
      expect((await kit.kind.validate(kit.action))[0]).toEqual({
        kind: 'stale',
        detail: '10.0.0.3:6379 is no longer in the cluster.',
      });
      listedWithout(['n1', 'n3']);
      expect((await kit.kind.validate(kit.action))[0].kind).toBe('stale');
    });

    it('is stale once the parameter is switched off on the cluster', async () => {
      const kit = await proposed();
      kit.storage.listActionIgnores.mockResolvedValue([
        { connectionId: 'seed', kind: 'config_set', key: P, createdAt: 1, createdBy: 'u1' },
      ]);
      expect(await kit.kind.validate(kit.action)).toEqual([
        {
          kind: 'stale',
          detail: 'Proposals for latency-monitor-threshold are switched off on this cluster.',
        },
      ]);
    });

    it.each<[string, (kit: Awaited<ReturnType<typeof proposed>>) => void]>([
      [
        'the nodes cannot be listed',
        ({ cluster }) => cluster.readSlotMoves.mockRejectedValueOnce(new Error('down')),
      ],
      [
        'a value cannot be read',
        ({ byId }) => {
          byId.get('n4')!.unreadable = true;
        },
      ],
      [
        'a version cannot be read',
        ({ byId }) => {
          byId.get('n4')!.server = 'down';
        },
      ],
      [
        'the ignores cannot be read',
        ({ storage }) => storage.listActionIgnores.mockRejectedValueOnce(new Error('db')),
      ],
    ])('is unknown when %s', async (_name, change) => {
      const kit = await proposed();
      change(kit);
      const blockers = await kit.kind.validate(kit.action);
      expect(blockers.map((blocker) => blocker.kind)).toEqual(['unknown']);
    });
  });

  describe('execute', () => {
    it('sets only the odd nodes to the value another node returned, and reads it back', async () => {
      const { kind, action, sets, byId, context } = await proposed([
        '100',
        '0',
        '100',
        '100',
        '5',
        '100',
      ]);
      const result = await kind.execute(action, context());
      expect(sets().map(([id, args]) => [id, args.join(' ')])).toEqual([
        ['n2', 'CONFIG SET latency-monitor-threshold 100'],
        ['n5', 'CONFIG SET latency-monitor-threshold 100'],
      ]);
      expect(result).toMatchObject({
        verified: true,
        nodes: [
          { nodeId: 'n2', status: 'done', before: '0', after: '100' },
          { nodeId: 'n5', status: 'done', before: '5', after: '100' },
        ],
      });
      expect([...byId.values()].every((each) => each.config[P] === '100')).toBe(true);
    });

    it('leaves a node whose value changed since the proposal and still sets the others', async () => {
      const { kind, action, sets, byId, context } = await proposed([
        '100',
        '0',
        '100',
        '100',
        '5',
        '100',
      ]);
      byId.get('n2')!.config[P] = '42';
      const result = await kind.execute(action, context());
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        ['n2', 'failed'],
        ['n5', 'done'],
      ]);
      expect(result.nodes[0].message).toBe(
        'The value is 42 now, not 0; it changed since this was proposed, so it was not changed.',
      );
      expect(result.verified).toBe(false);
      expect(sets().map(([id]) => id)).toEqual(['n5']);
      expect(result.warnings).toContain(
        'Not every node was set, so nothing was written to the config file. The change on 10.0.0.5:6379 will be lost when that node restarts.',
      );
    });

    it('still sets the other nodes when one has left the cluster', async () => {
      const kit = await proposed(['100', '0', '100', '100', '5', '100']);
      const nodes = (await kit.cluster.readSlotMoves('seed')).nodes;
      kit.cluster.readSlotMoves.mockResolvedValueOnce({
        report: { jobViews: [], finishedJobs: [], failed: [] },
        nodes: nodes.filter((each) => each.id !== 'n2'),
      });
      const result = await kit.kind.execute(kit.action, kit.context());
      // A node the cluster no longer lists comes last.
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        ['n5', 'done'],
        ['n2', 'not_sent'],
      ]);
      expect(kit.sets().map(([id]) => id)).toEqual(['n5']);
    });

    it('sends nothing to a node whose value changes while the send is being recorded', async () => {
      const { kind, action, sets, byId, context } = await proposed([
        '100',
        '0',
        '100',
        '100',
        '5',
        '100',
      ]);
      const notes: ActionNodeResult[] = [];
      const base = context(notes);
      const result = await kind.execute(action, {
        ...base,
        note: async (note) => {
          await base.note(note);
          if (note.nodeId === 'n2' && note.status === 'maybe_sent') byId.get('n2')!.config[P] = '7';
        },
      });
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        ['n2', 'not_sent'],
        ['n5', 'done'],
      ]);
      expect(result.nodes[0].message).toBe(
        'The value changed to 7 while the change was being recorded; nothing was sent.',
      );
      expect(byId.get('n2')!.config[P]).toBe('7');
      expect(sets().map(([id]) => id)).toEqual(['n5']);
    });

    it('counts a node set to the target while the send is being recorded as already set', async () => {
      const { kind, action, sets, byId, context } = await proposed([
        '100',
        '0',
        '100',
        '100',
        '5',
        '100',
      ]);
      const base = context();
      const result = await kind.execute(
        { ...action, payload: { ...(action.payload as ConfigSetPayload), persist: true } },
        {
          ...base,
          note: async (note) => {
            await base.note(note);
            if (note.nodeId === 'n2' && note.status === 'maybe_sent') {
              byId.get('n2')!.config[P] = '100';
            }
          },
        },
      );
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        ['n2', 'skipped'],
        ['n5', 'done'],
      ]);
      expect(result.verified).toBe(true);
      expect(result.warnings).toEqual([]);
      expect(sets().map(([id]) => id)).toEqual(['n5']);
    });

    it('sends nothing to a node that no longer has the parameter', async () => {
      const { kind, action, sets, byId, context } = await proposed();
      delete byId.get('n3')!.config[P];
      const result = await kind.execute(action, context());
      expect(result.nodes).toEqual([
        expect.objectContaining({
          nodeId: 'n3',
          status: 'not_sent',
          message: 'The node has no parameter latency-monitor-threshold; nothing was sent.',
        }),
      ]);
      expect(sets()).toEqual([]);
    });

    it('reverts each odd node to its previous value', async () => {
      const { kind, action, byId, context, sets } = await proposed([
        '100',
        '0',
        '100',
        '100',
        '5',
        '100',
      ]);
      const result = await kind.execute(action, context());
      const draft = kind.revert({ ...action, state: 'succeeded', result });
      expect(draft).toMatchObject({
        nodeIds: ['n2', 'n5'],
        commands: [
          { nodeId: 'n2', command: 'CONFIG SET latency-monitor-threshold 0' },
          { nodeId: 'n5', command: 'CONFIG SET latency-monitor-threshold 5' },
        ],
        payload: { source: 'drift', targets: { n2: '0', n5: '5' } },
      });
      const revert = {
        ...action,
        revertOf: action.id,
        nodeIds: draft!.nodeIds,
        payload: draft!.payload,
      };
      expect(await kind.validate(revert)).toEqual([]);
      const undone = await kind.execute(revert, context());
      expect(undone.verified).toBe(true);
      expect(byId.get('n2')!.config[P]).toBe('0');
      expect(byId.get('n5')!.config[P]).toBe('5');
      expect(sets().map(([id]) => id)).toEqual(['n2', 'n5', 'n2', 'n5']);
    });
  });
});
