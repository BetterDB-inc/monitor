import type { ActionNodeResult, ConfigHazardFinding } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import {
  CONFIG_FIXES,
  ConfigSetKind,
  configValueOf,
  type ConfigFix,
  type ConfigSetClusterPort,
} from '../kinds/config-set.kind';
import type { ActionSupportSource } from '../kinds/migration-cancel.kind';
import { configSetAction, configSetPayload } from './action-fixtures';

const FIX: ConfigFix = {
  hazardId: 'appendfsync-always-blocking',
  parameter: 'fake-param',
  target: 'yes',
  scope: 'every_node',
  title: 'Set fake-param to yes on every node',
  reason: 'The fake hazard says so.',
};

const node = (id: string, role: 'master' | 'replica'): SlotMoveNode => ({
  id,
  role,
  state: 'healthy',
  slots: [],
  address: `10.0.0.${id.slice(1)}:6379`,
});

const hazard = (status: ConfigHazardFinding['status']): ConfigHazardFinding => ({
  id: 'appendfsync-always-blocking',
  severity: 'warning',
  status,
  message: 'fake',
});

type Script = (args: readonly string[], nodeId: string) => NodeCommandCall;

const noStorage = () => ({
  listActions: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
  listActionIgnores: jest.fn().mockResolvedValue([]),
});

function setup(
  options: {
    values?: Record<string, string>;
    script?: Script;
    hazards?: ConfigHazardFinding[];
    nodes?: SlotMoveNode[];
  } = {},
) {
  const values: Record<string, string> = { n1: 'no', n2: 'no', n3: 'no', ...options.values };
  const sent: Array<[string, string]> = [];
  const nodes = options.nodes ?? [
    node('n3', 'replica'),
    node('n2', 'master'),
    node('n1', 'master'),
  ];
  const defaultScript: Script = (args, nodeId) => {
    if (args[1] === 'GET') return { status: 'replied', reply: [args[2], values[nodeId]] };
    if (args[1] === 'SET') {
      values[nodeId] = args[3];
      return { status: 'replied', reply: 'OK' };
    }
    return { status: 'replied', reply: 'OK' };
  };
  const cluster: jest.Mocked<ConfigSetClusterPort> = {
    readSlotMoves: jest
      .fn()
      .mockResolvedValue({ report: { jobViews: [], finishedJobs: [], failed: [] }, nodes }),
    callNode: jest.fn(async (_connectionId, target, args) => {
      sent.push([target.id, args.join(' ')]);
      return (options.script ?? defaultScript)(args, target.id);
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
  const kind = new ConfigSetKind({
    cluster,
    hazards: { getHazards: jest.fn().mockResolvedValue(options.hazards ?? [hazard('hazard')]) },
    support,
    storage: noStorage(),
    fixes: [FIX],
    now: () => 5,
  });
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => 9,
    note: async (result: ActionNodeResult) => {
      const at = notes.findIndex((each) => each.nodeId === result.nodeId);
      if (at === -1) notes.push(result);
      else notes[at] = result;
    },
  };
  const payload = configSetPayload({
    nodes: ['n1', 'n2', 'n3'].map((id) => ({
      nodeId: id,
      address: `10.0.0.${id.slice(1)}:6379`,
      current: 'no',
    })),
  });
  const action = configSetAction({ nodeIds: ['n1', 'n2', 'n3'], payload });
  return { kind, cluster, sent, notes, context, values, action, payload };
}

const writes = (sent: Array<[string, string]>) =>
  sent.filter(([, command]) => !command.includes(' GET '));

describe('ConfigSetKind', () => {
  it('ships no config fix in this version', () => {
    expect(CONFIG_FIXES).toEqual([]);
  });

  it('needs sign-in and checks cluster state and every node', () => {
    const { kind } = setup();
    expect(kind.anonymousApprove).toBe(false);
    expect(kind.gateChecks).toEqual({ clusterState: true, allNodesReachable: true });
  });

  it('reads CONFIG GET replies as arrays and maps', () => {
    expect(configValueOf(['fake-param', 'yes'], 'fake-param')).toBe('yes');
    expect(configValueOf({ 'fake-param': 'no' }, 'fake-param')).toBe('no');
    expect(configValueOf([], 'fake-param')).toBeNull();
  });

  describe('discover', () => {
    it('proposes only when the hazard is confirmed', async () => {
      expect(await setup({ hazards: [hazard('unverified')] }).kind.discover('seed')).toEqual([]);
      expect(await setup({ hazards: [] }).kind.discover('seed')).toEqual([]);
    });

    it('locks every node and sends only to the ones not at the target', async () => {
      const { kind } = setup({ values: { n2: 'yes' } });
      const [draft] = await kind.discover('seed');
      expect(draft.findingKey).toMatch(/^config:fake-param:[0-9a-f]{12}$/);
      expect(draft.nodeIds).toEqual(['n1', 'n2', 'n3']);
      expect(draft.commands.map((command) => command.nodeId)).toEqual(['n1', 'n3']);
      expect(draft.commands[0].command).toBe('CONFIG SET fake-param yes');
      expect(draft.payload).toMatchObject({
        persist: false,
        nodes: [
          { nodeId: 'n1', current: 'no' },
          { nodeId: 'n2', current: 'yes' },
          { nodeId: 'n3', current: 'no' },
        ],
      });
    });

    it('proposes nothing when every node already has the target', async () => {
      const { kind } = setup({ values: { n1: 'yes', n2: 'yes', n3: 'yes' } });
      expect(await kind.discover('seed')).toEqual([]);
    });

    it('keeps an unreadable node with no current value and a command', async () => {
      const { kind } = setup({
        script: (args, nodeId) =>
          nodeId === 'n3'
            ? { status: 'not_sent', message: 'down' }
            : { status: 'replied', reply: [args[2], 'no'] },
      });
      const [draft] = await kind.discover('seed');
      expect(draft.payload).toMatchObject({
        nodes: expect.arrayContaining([{ nodeId: 'n3', address: '10.0.0.3:6379', current: null }]),
      });
      expect(draft.commands.map((command) => command.nodeId)).toContain('n3');
    });

    it('makes no draft when the nodes cannot be listed', async () => {
      const { kind, cluster } = setup();
      cluster.readSlotMoves.mockRejectedValue(new Error('down'));
      await expect(kind.discover('seed')).rejects.toThrow('down');
    });
  });

  describe('validate', () => {
    it('is stale when the hazard went away or every node is at the target', async () => {
      const gone = setup({ hazards: [] });
      expect((await gone.kind.validate(gone.action))[0].kind).toBe('stale');
      const fixed = setup({ values: { n1: 'yes', n2: 'yes', n3: 'yes' } });
      expect((await fixed.kind.validate(fixed.action))[0].kind).toBe('stale');
    });

    it('is unknown when the hazard read fails, and valid otherwise', async () => {
      const { kind, action } = setup();
      expect(await kind.validate(action)).toEqual([]);
      const failing = new ConfigSetKind({
        cluster: setup().cluster,
        hazards: { getHazards: jest.fn().mockRejectedValue(new Error('down')) },
        support: { shared: jest.fn(), clusterEnabled: jest.fn(), flag: jest.fn() },
        storage: noStorage(),
        fixes: [FIX],
      });
      expect((await failing.validate(action))[0].kind).toBe('unknown');
    });

    it('is unknown when the nodes cannot be listed', async () => {
      const { kind, action, cluster } = setup();
      cluster.readSlotMoves.mockRejectedValue(new Error('down'));
      expect((await kind.validate(action))[0].kind).toBe('unknown');
    });

    it('is stale when the nodes of the cluster changed since it was proposed', async () => {
      const grown = setup({
        nodes: [
          node('n1', 'master'),
          node('n2', 'master'),
          node('n3', 'replica'),
          node('n4', 'replica'),
        ],
      });
      expect(await grown.kind.validate(grown.action)).toEqual([
        { kind: 'stale', detail: 'The nodes of the cluster changed since this was proposed.' },
      ]);
      const replaced = setup({
        nodes: [node('n1', 'master'), node('n2', 'master'), node('n9', 'replica')],
      });
      expect((await replaced.kind.validate(replaced.action))[0].kind).toBe('stale');
    });

    it('proposes under a new key when the node set changes, and that proposal replaces the old one', async () => {
      const before = setup();
      const after = setup({
        nodes: [node('n1', 'master'), node('n2', 'master'), node('n9', 'replica')],
      });
      const [oldDraft] = await before.kind.discover('seed');
      const [newDraft] = await after.kind.discover('seed');
      expect(newDraft.findingKey).not.toBe(oldDraft.findingKey);
      const open = { ...before.action, findingKey: oldDraft.findingKey };
      expect(before.kind.replaces(open, newDraft)).toBe(true);
      expect(before.kind.replaces(open, oldDraft)).toBe(false);
      expect(before.kind.replaces({ ...open, revertOf: 'act:0' }, newDraft)).toBe(false);
    });

    it('has no blockers of its own for a revert', async () => {
      const { kind, action } = setup({ hazards: [] });
      expect(await kind.validate({ ...action, revertOf: 'act:0' })).toEqual([]);
    });
  });

  describe('inPlace', () => {
    it('is true only when every node reads the target, whatever the hazard check says', async () => {
      const fixed = setup({ values: { n1: 'yes', n2: 'yes', n3: 'yes' } });
      expect(await fixed.kind.inPlace(fixed.action)).toBe(true);
      const partial = setup({ values: { n1: 'yes' }, hazards: [] });
      expect(await partial.kind.inPlace(partial.action)).toBe(false);
    });

    it('is unknown when the nodes cannot be listed', async () => {
      const { kind, action, cluster } = setup();
      cluster.readSlotMoves.mockRejectedValue(new Error('down'));
      expect(await kind.inPlace(action)).toBeNull();
    });
  });

  describe('execute', () => {
    it('sets primaries first, then replicas, in node id order, skipping nodes at the target', async () => {
      const { kind, action, sent, notes, context } = setup({ values: { n2: 'yes' } });
      const result = await kind.execute(action, context);
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        ['n1', 'done'],
        ['n2', 'skipped'],
        ['n3', 'done'],
      ]);
      expect(result.nodes[0]).toMatchObject({ before: 'no', after: 'yes' });
      expect(result.nodes[1]).toMatchObject({ before: 'yes', after: 'yes' });
      expect(result.verified).toBe(true);
      expect(writes(sent)).toEqual([
        ['n1', 'CONFIG SET fake-param yes'],
        ['n3', 'CONFIG SET fake-param yes'],
      ]);
      expect(notes).toEqual(result.nodes);
      expect(result.warnings).toEqual([
        'Not written to the config file. The change will be lost on restart unless you also set it in your configuration.',
      ]);
    });

    it('stops at the first node that fails and sends nothing further', async () => {
      const { kind, action, sent, context } = setup({
        script: (args, nodeId) => {
          if (args[1] === 'GET') return { status: 'replied', reply: [args[2], 'no'] };
          return nodeId === 'n1'
            ? { status: 'replied', reply: 'OK' }
            : { status: 'reply_error', message: 'ERR refused' };
        },
      });
      const result = await kind.execute(action, context);
      expect(result.nodes.map((each) => each.status)).toEqual(['failed']);
      expect(result.nodes[0].message).toBe('The value did not change.');
      expect(result.verified).toBe(false);
      expect(writes(sent)).toEqual([['n1', 'CONFIG SET fake-param yes']]);
    });

    it('warns that changed nodes were not written to the file when the run stops part way', async () => {
      const { kind, action, context } = setup({
        script: (args, nodeId) => {
          if (args[1] === 'GET') {
            return {
              status: 'replied',
              reply: [args[2], nodeId === 'n1' && setOnce.n1 ? 'yes' : 'no'],
            };
          }
          if (nodeId === 'n1') {
            setOnce.n1 = true;
            return { status: 'replied', reply: 'OK' };
          }
          return { status: 'reply_error', message: 'ERR refused' };
        },
      });
      const setOnce: Record<string, boolean> = {};
      const result = await kind.execute(
        {
          ...action,
          payload: { ...(action.payload as object), persist: true } as typeof action.payload,
        },
        context,
      );
      expect(result.nodes.map((each) => each.status)).toEqual(['done', 'failed']);
      expect(result.warnings).toEqual([
        'The run stopped before every node was set, so nothing was written to the config file. The change on 10.0.0.1:6379 will be lost when that node restarts.',
      ]);
    });

    it('records that a CONFIG SET is going out before sending it, so a crash leaves the node revertible', async () => {
      const { kind, action, notes, context } = setup({
        script: (args) => {
          if (args[1] === 'GET') return { status: 'replied', reply: [args[2], 'no'] };
          throw new Error('the process died here');
        },
      });
      await expect(kind.execute(action, context)).rejects.toThrow('died');
      expect(notes).toEqual([
        expect.objectContaining({ nodeId: 'n1', status: 'maybe_sent', before: 'no', after: null }),
      ]);
      const interrupted = {
        ...action,
        state: 'failed' as const,
        result: { nodes: notes, verified: false, warnings: [] },
      };
      expect(kind.revert(interrupted)?.nodeIds).toEqual(['n1']);
    });

    it('says a node may have been changed when its new value could not be read back', async () => {
      const gets: Record<string, number> = {};
      const { kind, action, context } = setup({
        script: (args, nodeId) => {
          if (args[1] !== 'GET') return { status: 'replied', reply: 'OK' };
          gets[nodeId] = (gets[nodeId] ?? 0) + 1;
          // The read and the check before the set answer; the read back does not.
          return gets[nodeId] <= 2
            ? { status: 'replied', reply: [args[2], 'no'] }
            : { status: 'not_sent', message: 'timed out' };
        },
      });
      const result = await kind.execute(action, context);
      expect(result.nodes).toEqual([
        expect.objectContaining({ nodeId: 'n1', status: 'failed', before: 'no', after: null }),
      ]);
      expect(result.warnings).toEqual([
        '10.0.0.1:6379 may have been changed too: the command was sent and the new value could not be read back. Revert sets it back if it was.',
      ]);
    });

    it('treats a value the server stores differently as changed, so a revert sets it back', async () => {
      const { kind, action, context } = setup({
        script: (args, nodeId) => {
          if (args[1] !== 'GET') {
            stored[nodeId] = '1073741824';
            return { status: 'replied', reply: 'OK' };
          }
          return { status: 'replied', reply: [args[2], stored[nodeId] ?? 'no'] };
        },
      });
      const stored: Record<string, string> = {};
      const result = await kind.execute(action, context);
      expect(result.nodes).toEqual([
        expect.objectContaining({
          nodeId: 'n1',
          status: 'failed',
          before: 'no',
          after: '1073741824',
          message: 'The server stores 1073741824 for yes, so the change could not be confirmed.',
        }),
      ]);
      const draft = kind.revert({ ...action, state: 'failed', result });
      expect(draft?.nodeIds).toEqual(['n1']);
      expect(draft?.payload).toMatchObject({
        targets: { n1: 'no' },
        nodes: [{ nodeId: 'n1', current: '1073741824' }],
      });
    });

    it('records the unchanged value for a node that refused the change', async () => {
      const { kind, action, context } = setup({
        script: (args) =>
          args[1] === 'GET'
            ? { status: 'replied', reply: [args[2], 'no'] }
            : { status: 'reply_error', message: 'ERR refused' },
      });
      const result = await kind.execute(action, context);
      expect(result.nodes[0]).toMatchObject({ status: 'failed', before: 'no', after: 'no' });
      expect(result.warnings).toEqual([]);
      expect(kind.revert({ ...action, state: 'failed', result })).toBeNull();
    });

    it('records a timeout after sending as maybe_sent and stops', async () => {
      const { kind, action, sent, context } = setup({
        script: (args) =>
          args[1] === 'GET'
            ? { status: 'replied', reply: [args[2], 'no'] }
            : { status: 'maybe_sent', message: 'CONFIG SET did not answer' },
      });
      const result = await kind.execute(action, context);
      expect(result.nodes).toEqual([
        expect.objectContaining({
          nodeId: 'n1',
          status: 'maybe_sent',
          message: 'CONFIG SET did not answer',
        }),
      ]);
      expect(writes(sent)).toHaveLength(1);
    });

    it('marks a reply error as failed and remembers an ACL refusal', async () => {
      const { kind, action, context } = setup({
        script: (args) =>
          args[1] === 'GET'
            ? { status: 'replied', reply: [args[2], 'no'] }
            : { status: 'reply_error', message: 'NOPERM this user has no permissions' },
      });
      const result = await kind.execute(action, context);
      expect(result.nodes.map((each) => each.status)).toEqual(['failed']);
      expect((await kind.support('seed')).issues.map((issue) => issue.reason)).toEqual(['acl']);
    });

    it('rewrites the config file on the changed nodes when asked, and a failed rewrite only warns', async () => {
      const { kind, action, sent, context } = setup({
        values: { n2: 'yes' },
        script: (args, nodeId) => {
          if (args[1] === 'REWRITE') {
            return nodeId === 'n3'
              ? { status: 'reply_error', message: 'ERR no config file' }
              : { status: 'replied', reply: 'OK' };
          }
          return args[1] === 'GET'
            ? {
                status: 'replied',
                reply: [
                  args[2],
                  nodeId === 'n2' || sent.some(([id, c]) => id === nodeId && c.includes('SET'))
                    ? 'yes'
                    : 'no',
                ],
              }
            : { status: 'replied', reply: 'OK' };
        },
      });
      const result = await kind.execute(
        {
          ...action,
          payload: { ...(action.payload as object), persist: true } as typeof action.payload,
        },
        context,
      );
      expect(result.verified).toBe(true);
      expect(sent.filter(([, command]) => command === 'CONFIG REWRITE').map(([id]) => id)).toEqual([
        'n1',
        'n3',
      ]);
      expect(result.warnings).toEqual([
        'Not written to the config file on 10.0.0.3:6379: ERR no config file. The change will be lost when that node restarts.',
      ]);
    });

    it('folds the persist choice into the payload at approval', () => {
      const { kind, action } = setup();
      expect(kind.withApproval(action, { persist: true })).toMatchObject({ persist: true });
      expect(kind.withApproval(action, {})).toMatchObject({ persist: false });
    });
  });

  describe('revert', () => {
    it('restores the nodes that were changed or may have been, and leaves out the rest', () => {
      const { kind, action } = setup();
      const at = 1;
      const draft = kind.revert({
        ...action,
        state: 'failed',
        result: {
          verified: false,
          warnings: [],
          nodes: [
            {
              nodeId: 'n1',
              address: '10.0.0.1:6379',
              status: 'done',
              message: null,
              before: 'no',
              after: 'yes',
              at,
            },
            {
              nodeId: 'n2',
              address: '10.0.0.2:6379',
              status: 'skipped',
              message: null,
              before: 'yes',
              after: 'yes',
              at,
            },
            {
              nodeId: 'n3',
              address: '10.0.0.3:6379',
              status: 'failed',
              message: 'Could not read the value back (timed out).',
              before: 'no',
              after: null,
              at,
            },
            {
              nodeId: 'n4',
              address: '10.0.0.4:6379',
              status: 'failed',
              message: 'ERR refused',
              before: 'no',
              after: 'no',
              at,
            },
          ],
        },
      });
      expect(draft).toMatchObject({
        findingKey: `revert:${action.id}`,
        title: 'Revert fake-param to its previous value',
        nodeIds: ['n1', 'n3'],
        commands: [
          { nodeId: 'n1', command: 'CONFIG SET fake-param no' },
          { nodeId: 'n3', command: 'CONFIG SET fake-param no' },
        ],
        payload: {
          targets: { n1: 'no', n3: 'no' },
          nodes: [
            { nodeId: 'n1', current: 'yes' },
            { nodeId: 'n3', current: 'yes' },
          ],
        },
      });
    });

    it.each([
      ['was changed after all', 'yes', 'done', [['n3', 'CONFIG SET fake-param no']]],
      ['was not changed', 'no', 'skipped', []],
    ])('reverts a node whose read-back failed when it %s', async (_name, now, status, expected) => {
      const { kind, action, sent, context } = setup({ values: { n3: now } });
      const revert = {
        ...action,
        revertOf: 'act:0',
        nodeIds: ['n3'],
        payload: configSetPayload({
          nodes: [{ nodeId: 'n3', address: '10.0.0.3:6379', current: 'yes' }],
          targets: { n3: 'no' },
        }),
      };
      const result = await kind.execute(revert, context);
      expect(result.nodes.map((each) => each.status)).toEqual([status]);
      expect(result.verified).toBe(true);
      expect(writes(sent)).toEqual(expected);
    });

    it('runs a revert with per-node targets', async () => {
      const { kind, action, sent, context } = setup({ values: { n1: 'yes' } });
      const revert = {
        ...action,
        revertOf: 'act:0',
        nodeIds: ['n1'],
        payload: configSetPayload({
          nodes: [{ nodeId: 'n1', address: '10.0.0.1:6379', current: 'yes' }],
          targets: { n1: 'no' },
        }),
      };
      const result = await kind.execute(revert, context);
      expect(result).toMatchObject({
        verified: true,
        nodes: [{ nodeId: 'n1', status: 'done', before: 'yes', after: 'no' }],
      });
      expect(writes(sent)).toEqual([['n1', 'CONFIG SET fake-param no']]);
    });

    it('does not set back a node whose value changed since the action ran', async () => {
      const { kind, action, sent, context } = setup({ values: { n1: 'maybe' } });
      const revert = {
        ...action,
        revertOf: 'act:0',
        nodeIds: ['n1'],
        payload: configSetPayload({
          nodes: [{ nodeId: 'n1', address: '10.0.0.1:6379', current: 'yes' }],
          targets: { n1: 'no' },
        }),
      };
      const result = await kind.execute(revert, context);
      expect(result.verified).toBe(false);
      expect(result.nodes[0]).toMatchObject({ status: 'failed', before: 'maybe' });
      expect(result.nodes[0].message).toContain('changed since');
      expect(writes(sent)).toEqual([]);
    });

    it('still sets back the other nodes when one was changed since', async () => {
      const { kind, action, sent, context } = setup({ values: { n1: 'maybe', n2: 'yes' } });
      const revert = {
        ...action,
        revertOf: 'act:0',
        nodeIds: ['n1', 'n2'],
        payload: configSetPayload({
          nodes: [
            { nodeId: 'n1', address: '10.0.0.1:6379', current: 'yes' },
            { nodeId: 'n2', address: '10.0.0.2:6379', current: 'yes' },
          ],
          targets: { n1: 'no', n2: 'no' },
        }),
      };
      const result = await kind.execute(revert, context);
      expect(result.nodes.map((each) => [each.nodeId, each.status])).toEqual([
        ['n1', 'failed'],
        ['n2', 'done'],
      ]);
      expect(result.verified).toBe(false);
      expect(writes(sent)).toEqual([['n2', 'CONFIG SET fake-param no']]);
    });

    it('has nothing to revert when no node changed', () => {
      const { kind, action } = setup();
      expect(
        kind.revert({ ...action, result: { nodes: [], verified: false, warnings: [] } }),
      ).toBeNull();
    });
  });
});
