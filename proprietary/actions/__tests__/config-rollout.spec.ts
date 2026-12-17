import type { ActionNodeResult } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import { RefusedCommands } from '../kinds/kind-support';
import {
  configOrderOf,
  configRevertDraft,
  configValueOf,
  plainConfigParameter,
  runConfigRollout,
  type ConfigClusterPort,
  type ConfigRolloutParameter,
  type ConfigRolloutPlan,
} from '../kinds/config-rollout';
import { configSetAction, configSetPayload } from './action-fixtures';

const node = (id: string, role: 'master' | 'replica'): SlotMoveNode => ({
  id,
  role,
  state: 'healthy',
  slots: [],
  address: `10.0.0.${id.slice(1)}:6379`,
});

const entry = (id: string, current: string | null = 'no') => ({
  nodeId: id,
  address: `10.0.0.${id.slice(1)}:6379`,
  current,
});

type Script = (args: readonly string[], nodeId: string) => NodeCommandCall | undefined;

function setup(
  options: {
    values?: Record<string, string | undefined>;
    script?: Script;
    nodes?: SlotMoveNode[];
    plan?: Partial<ConfigRolloutPlan>;
    // Stands in for storing the note; it resolves when the note is stored.
    store?: (result: ActionNodeResult) => Promise<void>;
  } = {},
) {
  const values: Record<string, string | undefined> = {
    n1: 'no',
    n2: 'no',
    n3: 'no',
    ...options.values,
  };
  const sent: Array<[string, string]> = [];
  const nodes = options.nodes ?? [
    node('n3', 'replica'),
    node('n2', 'master'),
    node('n1', 'master'),
  ];
  const cluster: jest.Mocked<ConfigClusterPort> = {
    readSlotMoves: jest
      .fn()
      .mockResolvedValue({ report: { jobViews: [], finishedJobs: [], failed: [] }, nodes }),
    callNode: jest.fn(async (_connectionId, target, args): Promise<NodeCommandCall> => {
      sent.push([target.id, args.join(' ')]);
      const scripted = options.script?.(args, target.id);
      if (scripted) return scripted;
      if (args[1] === 'GET') {
        const value = values[target.id];
        return { status: 'replied', reply: value === undefined ? [] : [args[2], value] };
      }
      if (args[1] === 'SET') values[target.id] = args[3];
      return { status: 'replied', reply: 'OK' };
    }),
  };
  const refused = new RefusedCommands(() => 5);
  const onRefused = jest.fn();
  const notes: ActionNodeResult[] = [];
  const context = {
    now: () => 9,
    note: jest.fn(async (result: ActionNodeResult) => {
      notes.push(result);
      await options.store?.(result);
    }),
  };
  const plan: ConfigRolloutPlan = {
    parameter: plainConfigParameter('fake-param'),
    nodes: [entry('n1'), entry('n2'), entry('n3')],
    targetOf: () => 'yes',
    mode: 'all',
    persist: false,
    ...options.plan,
  };
  const run = () => runConfigRollout({ cluster, refused, onRefused }, 'conn-1', plan, context);
  return { run, cluster, sent, notes, values, refused, onRefused };
}

const writes = (sent: Array<[string, string]>) =>
  sent.filter(([, command]) => !command.includes(' GET '));

const statuses = (nodes: readonly ActionNodeResult[]) =>
  nodes.map((each) => [each.nodeId, each.status]);

describe('configValueOf', () => {
  it('reads CONFIG GET replies as arrays and maps', () => {
    expect(configValueOf(['FAKE-PARAM', 'yes'], 'fake-param')).toBe('yes');
    expect(configValueOf({ 'fake-param': 'no' }, 'fake-param')).toBe('no');
    expect(configValueOf({ 'fake-param': null }, 'fake-param')).toBeNull();
    expect(configValueOf([], 'fake-param')).toBeNull();
    expect(configValueOf('OK', 'fake-param')).toBeNull();
  });
});

describe('configOrderOf', () => {
  it('puts primaries first, then replicas, each in node id order', () => {
    const order = configOrderOf([
      node('n4', 'replica'),
      node('n3', 'master'),
      node('n2', 'replica'),
      node('n1', 'master'),
    ]);
    expect([...order.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id)).toEqual([
      'n1',
      'n3',
      'n2',
      'n4',
    ]);
  });
});

describe('runConfigRollout', () => {
  it('sets every node, primaries first, and reads each back', async () => {
    const { run, sent, notes, values } = setup();
    const result = await run();
    expect(result.verified).toBe(true);
    expect(statuses(result.nodes)).toEqual([
      ['n1', 'done'],
      ['n2', 'done'],
      ['n3', 'done'],
    ]);
    expect(writes(sent)).toEqual([
      ['n1', 'CONFIG SET fake-param yes'],
      ['n2', 'CONFIG SET fake-param yes'],
      ['n3', 'CONFIG SET fake-param yes'],
    ]);
    expect(values).toEqual({ n1: 'yes', n2: 'yes', n3: 'yes' });
    expect(result.nodes[0]).toMatchObject({ before: 'no', after: 'yes', message: null, at: 9 });
    // Each node is noted as maybe sent before its command goes out.
    expect(notes.filter((each) => each.status === 'maybe_sent')).toHaveLength(3);
    expect(result.warnings).toEqual([
      'Not written to the config file. The change will be lost on restart unless you also set it in your configuration.',
    ]);
  });

  it('sends nothing to a node until its maybe-sent note is stored', async () => {
    let stored: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      stored = resolve;
    });
    let noted = false;
    const { run, sent } = setup({
      plan: { nodes: [entry('n1')] },
      store: async (result) => {
        if (result.status !== 'maybe_sent') return;
        noted = true;
        await pending;
      },
    });
    const running = run();
    for (let tick = 0; tick < 20 && !noted; tick += 1) await Promise.resolve();
    expect(noted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(writes(sent)).toEqual([]);
    stored();
    expect((await running).verified).toBe(true);
    expect(writes(sent)).toEqual([['n1', 'CONFIG SET fake-param yes']]);
  });

  it('sends a node it does not know after the ones it does', async () => {
    const { run, sent } = setup({
      nodes: [node('n2', 'master'), node('n3', 'replica')],
      plan: { nodes: [entry('n1'), entry('n3'), entry('n2')], mode: 'per_node' },
    });
    const result = await run();
    expect(statuses(result.nodes)).toEqual([
      ['n2', 'done'],
      ['n3', 'done'],
      ['n1', 'not_sent'],
    ]);
    expect(result.nodes[2].message).toBe('The node is no longer in the cluster; nothing was sent.');
    expect(writes(sent).map(([id]) => id)).toEqual(['n2', 'n3']);
  });

  it('stops at a node that left the cluster unless it runs per node', async () => {
    const gone = { nodes: [node('n2', 'master')], plan: { nodes: [entry('n1'), entry('n4')] } };
    const stopped = await setup(gone).run();
    expect(statuses(stopped.nodes)).toEqual([['n1', 'not_sent']]);
    expect(stopped.verified).toBe(false);

    const goOn = await setup({ ...gone, plan: { ...gone.plan, mode: 'per_node' } }).run();
    expect(statuses(goOn.nodes)).toEqual([
      ['n1', 'not_sent'],
      ['n4', 'not_sent'],
    ]);
  });

  it('stops when a node cannot be read', async () => {
    const { run, sent } = setup({
      script: (args, id) =>
        id === 'n1' && args[1] === 'GET' ? { status: 'not_sent', message: 'timeout' } : undefined,
      plan: { mode: 'per_node' },
    });
    const result = await run();
    expect(statuses(result.nodes)).toEqual([['n1', 'not_sent']]);
    expect(result.nodes[0].message).toBe('Could not read fake-param (timeout); nothing was sent.');
    expect(writes(sent)).toEqual([]);
  });

  it('leaves a node without the parameter and goes on only per node', async () => {
    const stop = setup({ values: { n1: undefined } });
    const stopped = await stop.run();
    expect(statuses(stopped.nodes)).toEqual([['n1', 'not_sent']]);
    expect(stopped.nodes[0].message).toBe(
      'The node has no parameter fake-param; nothing was sent.',
    );

    const goOn = setup({ values: { n1: undefined }, plan: { mode: 'per_node' } });
    expect(statuses((await goOn.run()).nodes)).toEqual([
      ['n1', 'not_sent'],
      ['n2', 'done'],
      ['n3', 'done'],
    ]);
  });

  it('skips a node that already holds the target', async () => {
    const { run, sent } = setup({ values: { n2: 'yes' } });
    const result = await run();
    expect(result.verified).toBe(true);
    expect(result.nodes[1]).toMatchObject({ status: 'skipped', before: 'yes', after: 'yes' });
    expect(writes(sent).map(([id]) => id)).toEqual(['n1', 'n3']);
  });

  it('per node, leaves a node whose value changed since the proposal', async () => {
    const { run, sent } = setup({ values: { n1: 'maybe' }, plan: { mode: 'per_node' } });
    const result = await run();
    expect(result.nodes[0]).toMatchObject({
      status: 'failed',
      before: 'maybe',
      after: 'maybe',
      message:
        'The value is maybe now, not no; it changed since this was proposed, so it was not changed.',
    });
    expect(writes(sent).map(([id]) => id)).toEqual(['n2', 'n3']);
  });

  it('words a changed node as not set back on a revert', async () => {
    const { run } = setup({
      values: { n1: 'maybe' },
      plan: { mode: 'revert', nodes: [entry('n1', null)] },
    });
    const result = await run();
    expect(result.nodes[0].message).toBe(
      'The value is maybe now, not the value this action set; it changed since, so it was not set back.',
    );
  });

  it('words a missing current value as the value proposed', async () => {
    const { run } = setup({
      values: { n1: 'maybe' },
      plan: { mode: 'per_node', nodes: [entry('n1', null)] },
    });
    expect((await run()).nodes[0].message).toBe(
      'The value is maybe now, not the value proposed; it changed since this was proposed, so it was not changed.',
    );
  });

  it('skips a node that reached the target while the note was written', async () => {
    let reads = 0;
    const { run, sent } = setup({
      script: (args, id) => {
        if (id !== 'n1' || args[1] !== 'GET') return undefined;
        reads += 1;
        return { status: 'replied', reply: ['fake-param', reads === 1 ? 'no' : 'yes'] };
      },
      plan: { nodes: [entry('n1')] },
    });
    const result = await run();
    expect(result.nodes[0]).toMatchObject({ status: 'skipped', before: 'yes', after: 'yes' });
    expect(writes(sent)).toEqual([]);
  });

  it('sends nothing when the value changed while the note was written', async () => {
    let reads = 0;
    const script: Script = (args, id) => {
      if (id !== 'n1' || args[1] !== 'GET') return undefined;
      reads += 1;
      return { status: 'replied', reply: ['fake-param', reads === 1 ? 'no' : 'maybe'] };
    };
    const stop = setup({ script });
    const stopped = await stop.run();
    expect(stopped.nodes).toEqual([
      expect.objectContaining({
        nodeId: 'n1',
        status: 'not_sent',
        before: 'no',
        after: 'maybe',
        message:
          'The value changed to maybe while the change was being recorded; nothing was sent.',
      }),
    ]);
    expect(writes(stop.sent)).toEqual([]);

    reads = 0;
    const goOn = setup({ script, plan: { mode: 'per_node' } });
    expect(statuses((await goOn.run()).nodes)).toEqual([
      ['n1', 'not_sent'],
      ['n2', 'done'],
      ['n3', 'done'],
    ]);
  });

  it('says no value when the parameter vanished while the note was written', async () => {
    let reads = 0;
    const { run } = setup({
      script: (args, id) => {
        if (id !== 'n1' || args[1] !== 'GET') return undefined;
        reads += 1;
        return { status: 'replied', reply: reads === 1 ? ['fake-param', 'no'] : [] };
      },
    });
    const result = await run();
    expect(result.nodes[0]).toMatchObject({
      status: 'not_sent',
      after: null,
      message:
        'The value changed to no value while the change was being recorded; nothing was sent.',
    });
  });

  it('stops, even per node, when the second read fails', async () => {
    let reads = 0;
    const { run, sent } = setup({
      script: (args, id) => {
        if (id !== 'n1' || args[1] !== 'GET') return undefined;
        reads += 1;
        return reads === 1
          ? { status: 'replied', reply: ['fake-param', 'no'] }
          : { status: 'not_sent', message: 'timeout' };
      },
      plan: { mode: 'per_node' },
    });
    const result = await run();
    expect(result.nodes).toEqual([
      expect.objectContaining({
        status: 'not_sent',
        message: 'Could not read fake-param again (timeout); nothing was sent.',
      }),
    ]);
    expect(writes(sent)).toEqual([]);
  });

  it('stops at a refused set and remembers the refusal', async () => {
    const { run, sent, refused, onRefused } = setup({
      script: (args, id) =>
        id === 'n2' && args[1] === 'SET'
          ? {
              status: 'reply_error',
              message: "NOPERM this user has no permissions to run the 'config|set' command",
            }
          : undefined,
      // Asked to write the config file, which a refusal must also stop.
      plan: { mode: 'per_node', persist: true },
    });
    const result = await run();
    expect(statuses(result.nodes)).toEqual([
      ['n1', 'done'],
      ['n2', 'failed'],
    ]);
    expect(result.nodes[1]).toMatchObject({ before: 'no', after: 'no' });
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(refused.issueOf('conn-1')?.reason).toBe('acl');
    expect(writes(sent).map(([id]) => id)).toEqual(['n1', 'n2']);
    expect(result.warnings).toEqual([
      'The run stopped before every node was set, so nothing was written to the config file. The change on 10.0.0.1:6379 will be lost when that node restarts.',
    ]);
  });

  it('records a set with no answer as maybe sent and stops', async () => {
    const { run, onRefused } = setup({
      script: (args, id) =>
        id === 'n1' && args[1] === 'SET'
          ? { status: 'maybe_sent', message: 'no answer' }
          : undefined,
    });
    const result = await run();
    expect(result.nodes).toEqual([
      expect.objectContaining({
        status: 'maybe_sent',
        message: 'no answer',
        before: 'no',
        after: null,
      }),
    ]);
    expect(onRefused).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([
      '10.0.0.1:6379 may have been changed too: the command was sent and the new value could not be read back. Revert sets it back if it was.',
    ]);
  });

  it('fails a node whose value cannot be read back', async () => {
    let reads = 0;
    const { run } = setup({
      script: (args, id) => {
        if (id !== 'n1' || args[1] !== 'GET') return undefined;
        reads += 1;
        return reads <= 2
          ? { status: 'replied', reply: ['fake-param', 'no'] }
          : { status: 'not_sent', message: 'timeout' };
      },
    });
    const result = await run();
    expect(result.nodes[0]).toMatchObject({
      status: 'failed',
      after: null,
      message: 'Could not read the value back (timeout).',
    });
  });

  it('fails a node whose value did not change', async () => {
    const { run } = setup({
      script: (args, id) =>
        id === 'n1' && args[1] === 'SET' ? { status: 'replied', reply: 'OK' } : undefined,
    });
    const result = await run();
    expect(result.nodes[0]).toMatchObject({
      status: 'failed',
      before: 'no',
      after: 'no',
      message: 'The value did not change.',
    });
  });

  it('fails a node that stores another value than the target', async () => {
    const { run, values } = setup({
      script: (args, id) => {
        if (id === 'n1' && args[1] === 'SET') {
          values.n1 = 'YES';
          return { status: 'replied', reply: 'OK' };
        }
        return undefined;
      },
      plan: { mode: 'per_node' },
    });
    const result = await run();
    expect(result.nodes).toEqual([
      expect.objectContaining({
        status: 'failed',
        before: 'no',
        after: 'YES',
        message: 'The server stores YES for yes, so the change could not be confirmed.',
      }),
    ]);
    expect(result.warnings).toEqual([
      '10.0.0.1:6379 may have been changed too: the command was sent and the new value could not be read back. Revert sets it back if it was.',
    ]);
  });

  it('says not every node was set when a per-node run went past a node', async () => {
    const { run } = setup({ values: { n2: 'maybe' }, plan: { mode: 'per_node' } });
    const result = await run();
    expect(result.verified).toBe(false);
    expect(result.warnings).toEqual([
      'Not every node was set, so nothing was written to the config file. The change on 10.0.0.1:6379, 10.0.0.3:6379 will be lost when those nodes restart.',
    ]);
  });

  it('writes the config file on every changed node when asked', async () => {
    const { run, sent } = setup({ values: { n2: 'yes' }, plan: { persist: true } });
    const result = await run();
    expect(result.warnings).toEqual([]);
    expect(sent.filter(([, command]) => command === 'CONFIG REWRITE').map(([id]) => id)).toEqual([
      'n1',
      'n3',
    ]);
  });

  it('warns about each node whose config file could not be written', async () => {
    const { run } = setup({
      script: (args, id) =>
        id === 'n3' && args[1] === 'REWRITE'
          ? { status: 'reply_error', message: 'ERR The server is running without a config file' }
          : undefined,
      plan: { persist: true },
    });
    const result = await run();
    expect(result.verified).toBe(true);
    expect(result.warnings).toEqual([
      'Not written to the config file on 10.0.0.3:6379: ERR The server is running without a config file. The change will be lost when that node restarts.',
    ]);
  });

  it('writes nothing and warns nothing when every node already held the target', async () => {
    const { run, sent } = setup({
      values: { n1: 'yes', n2: 'yes', n3: 'yes' },
      plan: { persist: true },
    });
    const result = await run();
    expect(result).toEqual({
      verified: true,
      warnings: [],
      nodes: expect.any(Array),
    });
    expect(writes(sent)).toEqual([]);
  });

  it('sets each node to its own target', async () => {
    const targets: Record<string, string> = { n1: 'a', n2: 'b', n3: 'c' };
    const { run, values } = setup({ plan: { targetOf: (id) => targets[id], mode: 'per_node' } });
    expect((await run()).verified).toBe(true);
    expect(values).toEqual(targets);
  });

  it('compares and sets only the part a parameter reads', async () => {
    // A parameter that holds several classes in one value, like client-output-buffer-limit.
    const parameter: ConfigRolloutParameter = {
      name: 'fake-limits',
      read: (reply) => {
        const whole = configValueOf(reply, 'fake-limits');
        return whole?.match(/replica (\S+)/)?.[1] ?? null;
      },
      setArgs: (target) => ['CONFIG', 'SET', 'fake-limits', `replica ${target}`],
    };
    const whole: Record<string, string> = { n1: 'normal 0 replica 1' };
    const { run, sent } = setup({
      nodes: [node('n1', 'master')],
      script: (args, id) => {
        if (args[1] === 'GET') return { status: 'replied', reply: ['fake-limits', whole[id]] };
        if (args[1] === 'SET') {
          whole[id] = whole[id].replace(/replica \S+/, args[3]);
          return { status: 'replied', reply: 'OK' };
        }
        return undefined;
      },
      plan: { parameter, nodes: [entry('n1', '1')], targetOf: () => '2' },
    });
    const result = await run();
    expect(result.nodes[0]).toMatchObject({ status: 'done', before: '1', after: '2' });
    expect(writes(sent)).toEqual([['n1', 'CONFIG SET fake-limits replica 2']]);
    expect(whole.n1).toBe('normal 0 replica 2');
  });
});

describe('runConfigRollout on a revert', () => {
  const reverting = { mode: 'revert' as const, nodes: [entry('n1', 'yes'), entry('n2', 'yes')] };
  const unknownFile =
    'Not written to the config file. A restart keeps this value only if the config file holds it; to be sure, set it in your configuration, or run CONFIG REWRITE, which writes the whole running configuration.';

  it('does not claim the value survives a restart when it was not written', async () => {
    const { run } = setup({
      values: { n1: 'yes', n2: 'yes' },
      plan: { ...reverting, targetOf: () => 'no' },
    });
    const result = await run();
    expect(result.verified).toBe(true);
    expect(result.warnings).toEqual([unknownFile]);
  });

  it('says what a partly done revert depends on, not that it will be lost', async () => {
    const { run } = setup({
      values: { n1: 'yes', n2: 'maybe' },
      plan: { ...reverting, targetOf: () => 'no' },
    });
    const result = await run();
    expect(result.verified).toBe(false);
    expect(result.warnings).toEqual([
      'Not every node was set back, so nothing was written to the config file. 10.0.0.1:6379 keeps the value set back only if the config file holds it when that node restarts.',
    ]);
  });

  it('writes the config file when the undone change was written to it', async () => {
    const { run, sent } = setup({
      values: { n1: 'yes', n2: 'yes' },
      plan: { ...reverting, targetOf: () => 'no', persist: true },
    });
    expect((await run()).warnings).toEqual([]);
    expect(sent.filter(([, command]) => command === 'CONFIG REWRITE').map(([id]) => id)).toEqual([
      'n1',
      'n2',
    ]);
  });

  it('hedges a persisted revert that stopped partway too: whether the file was written is not known', async () => {
    const { run, sent } = setup({
      values: { n1: 'yes', n2: 'yes' },
      script: (args, id) =>
        id === 'n2' && args[1] === 'SET'
          ? { status: 'reply_error', message: 'ERR refused' }
          : undefined,
      plan: { ...reverting, targetOf: () => 'no', persist: true },
    });
    const result = await run();
    expect(result.verified).toBe(false);
    expect(sent.some(([, command]) => command === 'CONFIG REWRITE')).toBe(false);
    expect(result.warnings).toEqual([
      'Not every node was set back, so nothing was written to the config file. 10.0.0.1:6379 keeps the value set back only if the config file holds it when that node restarts.',
    ]);
  });

  it('asks to check a node it may have changed', async () => {
    const { run } = setup({
      values: { n1: 'yes', n2: 'yes' },
      script: (args) =>
        args[1] === 'SET' ? { status: 'maybe_sent', message: 'no answer' } : undefined,
      plan: { ...reverting, targetOf: () => 'no' },
    });
    const warnings = (await run()).warnings;
    expect(warnings[0]).toBe(
      '10.0.0.1:6379 may have been changed too: the command was sent and the new value could not be read back. Check its value.',
    );
  });
});

describe('runConfigRollout records what it wrote to the config file', () => {
  it('marks a set node as not written, and as written once CONFIG REWRITE replies', async () => {
    const unwritten = await setup({ plan: { nodes: [entry('n1')] } }).run();
    expect(unwritten.nodes[0]).toMatchObject({ status: 'done', written: false });

    const written = await setup({ plan: { nodes: [entry('n1')], persist: true } }).run();
    expect(written.nodes[0]).toMatchObject({ status: 'done', written: true });

    const refused = await setup({
      script: (args) =>
        args[1] === 'REWRITE'
          ? { status: 'reply_error', message: 'ERR no config file' }
          : undefined,
      plan: { nodes: [entry('n1')], persist: true },
    }).run();
    expect(refused.nodes[0]).toMatchObject({ status: 'done', written: false });
  });

  it('notes the file as unknown while CONFIG REWRITE goes out, and a changed failed node as not written', async () => {
    const persisted = setup({ plan: { nodes: [entry('n1')], persist: true } });
    await persisted.run();
    const n1 = persisted.notes.filter((each) => each.nodeId === 'n1');
    expect(n1.map((each) => each.written)).toEqual([false, false, undefined, true]);

    const failed = setup({
      script: (args, id) =>
        args[1] === 'SET' && id === 'n1' ? { status: 'maybe_sent', message: 'timeout' } : undefined,
      plan: { nodes: [entry('n1')] },
    });
    expect((await failed.run()).nodes[0]).toMatchObject({ status: 'maybe_sent', written: false });
  });

  it('keeps it unknown whether the file was written when CONFIG REWRITE got no answer', async () => {
    const { run } = setup({
      script: (args) =>
        args[1] === 'REWRITE' ? { status: 'maybe_sent', message: 'timeout' } : undefined,
      plan: { nodes: [entry('n1')], persist: true },
    });
    const result = await run();
    expect(result.nodes[0].status).toBe('done');
    expect(result.nodes[0]).not.toHaveProperty('written');
    expect(result.warnings).toContain(
      'CONFIG REWRITE on 10.0.0.1:6379 got no answer: the config file may or may not hold the change.',
    );
  });

  it('says a node may go back on restart when it is not known whether its file was written', async () => {
    const written: Record<string, boolean | undefined> = { n1: false, n2: undefined };
    const { run } = setup({
      values: { n1: 'yes', n2: 'yes' },
      plan: {
        mode: 'revert',
        nodes: [entry('n1', 'yes'), entry('n2', 'yes')],
        targetOf: () => 'no',
        undoneWritten: (nodeId) => written[nodeId],
      },
    });
    expect((await run()).warnings).toEqual([
      'Not written to the config file. 10.0.0.1:6379 keeps this value on restart unless the config file was written since: the change this undoes was not written to it. For 10.0.0.2:6379 it is not known whether the change this undoes was written to the config file, so it may go back to it on restart.',
    ]);
  });

  it('warns about a skipped node whose file still holds the undone value when nothing rewrote it', async () => {
    const written: Record<string, boolean> = { n1: false, n2: true };
    const { run } = setup({
      values: { n1: 'yes', n2: 'no' },
      plan: {
        mode: 'revert',
        nodes: [entry('n1', 'yes'), entry('n2', 'yes')],
        targetOf: () => 'no',
        undoneWritten: (nodeId) => written[nodeId],
      },
    });
    expect((await run()).warnings).toContain(
      '10.0.0.2:6379 already holds the value set back, but the change this undoes was, or may have been, written to its config file: it goes back to that on restart unless CONFIG REWRITE runs on it.',
    );
  });

  it('rewrites a skipped node whose file may have been written, but not one known unwritten', async () => {
    const written: Record<string, boolean | undefined> = { n1: true, n2: undefined, n3: false };
    const { run, sent } = setup({
      values: { n1: 'yes', n2: 'no', n3: 'no' },
      plan: {
        mode: 'revert',
        nodes: [entry('n1', 'yes'), entry('n2', 'yes'), entry('n3', 'yes')],
        targetOf: () => 'no',
        persist: true,
        undoneWritten: (nodeId) => written[nodeId],
      },
    });
    await run();
    expect(sent.filter(([, command]) => command === 'CONFIG REWRITE').map(([id]) => id)).toEqual([
      'n1',
      'n2',
    ]);
  });

  it('says for certain what a restart does after an unwritten revert', async () => {
    const written: Record<string, boolean> = { n1: true, n2: false };
    const { run } = setup({
      values: { n1: 'yes', n2: 'yes' },
      plan: {
        mode: 'revert',
        nodes: [entry('n1', 'yes'), entry('n2', 'yes')],
        targetOf: () => 'no',
        undoneWritten: (nodeId) => written[nodeId],
      },
    });
    expect((await run()).warnings).toEqual([
      'Not written to the config file. 10.0.0.1:6379 goes back to the value this undoes on restart: that change was written to the config file. To keep this value, set it in your configuration, or run CONFIG REWRITE on that node, which writes the whole running configuration. 10.0.0.2:6379 keeps this value on restart unless the config file was written since: the change this undoes was not written to it.',
    ]);
  });

  it('rewrites a node a persisted revert skipped when the undone action wrote its file', async () => {
    const { run, sent } = setup({
      values: { n1: 'yes', n2: 'no' },
      plan: {
        mode: 'revert',
        nodes: [entry('n1', 'yes'), entry('n2', 'yes')],
        targetOf: () => 'no',
        persist: true,
        undoneWritten: () => true,
      },
    });
    const result = await run();
    expect(result.nodes.map((each) => [each.nodeId, each.status, each.written])).toEqual([
      ['n1', 'done', true],
      ['n2', 'skipped', true],
    ]);
    expect(sent.filter(([, command]) => command === 'CONFIG REWRITE').map(([id]) => id)).toEqual([
      'n1',
      'n2',
    ]);
  });

  it('compares through the parameter, so a value the server stores differently still matches', async () => {
    const parameter: ConfigRolloutParameter = {
      ...plainConfigParameter('fake-param'),
      same: (a, b) => a.toLowerCase() === b.toLowerCase(),
      missing: 'no fake class in fake-param',
    };
    const { run, values } = setup({
      script: (args, id) => {
        if (args[1] === 'SET') {
          values[id] = args[3].toUpperCase();
          return { status: 'replied', reply: 'OK' };
        }
        return undefined;
      },
      plan: { parameter, nodes: [entry('n1')] },
    });
    expect((await run()).nodes[0]).toMatchObject({ status: 'done', after: 'YES' });

    const absent = await setup({
      values: { n1: undefined },
      plan: { parameter, nodes: [entry('n1')] },
    }).run();
    expect(absent.nodes[0].message).toBe(
      'The node has no fake class in fake-param; nothing was sent.',
    );
  });
});

describe('configRevertDraft', () => {
  const ran = (nodes: ActionNodeResult[]) =>
    configSetAction({
      id: 'act-1',
      payload: configSetPayload(),
      result: { nodes, verified: false, warnings: [] },
    });
  const result = (nodeId: string, status: ActionNodeResult['status'], after: string | null) => ({
    nodeId,
    address: `10.0.0.${nodeId.slice(1)}:6379`,
    status,
    message: null,
    before: 'no',
    after,
    at: 1,
  });

  it('is null when no node was changed', () => {
    const payloadOf = jest.fn();
    expect(
      configRevertDraft(
        ran([result('n1', 'skipped', 'no')]),
        plainConfigParameter('fake-param'),
        payloadOf,
      ),
    ).toBeNull();
    expect(payloadOf).not.toHaveBeenCalled();
  });

  it('sets each changed node back to its value before', () => {
    const payloadOf = jest.fn().mockReturnValue(configSetPayload({ target: 'reverted' }));
    const draft = configRevertDraft(
      ran([
        result('n1', 'done', 'yes'),
        result('n2', 'not_sent', null),
        result('n3', 'maybe_sent', null),
      ]),
      plainConfigParameter('fake-param'),
      payloadOf,
    );
    expect(draft).toEqual({
      findingKey: 'revert:act-1',
      title: 'Revert fake-param to its previous value',
      reason: 'Undoes action act-1.',
      nodeIds: ['n1', 'n3'],
      commands: [
        { nodeId: 'n1', address: '10.0.0.1:6379', command: 'CONFIG SET fake-param no' },
        { nodeId: 'n3', address: '10.0.0.3:6379', command: 'CONFIG SET fake-param no' },
      ],
      payload: configSetPayload({ target: 'reverted' }),
    });
    expect(payloadOf).toHaveBeenCalledWith(
      [expect.objectContaining({ nodeId: 'n1' }), expect.objectContaining({ nodeId: 'n3' })],
      { n1: 'no', n3: 'no' },
      undefined,
    );
  });

  it('passes on what the undone action wrote to each config file', () => {
    const payloadOf = jest.fn().mockReturnValue(configSetPayload());
    configRevertDraft(
      ran([
        { ...result('n1', 'done', 'yes'), written: true },
        { ...result('n2', 'done', 'yes'), written: false },
      ]),
      plainConfigParameter('fake-param'),
      payloadOf,
    );
    expect(payloadOf.mock.calls[0][2]).toEqual({ n1: true, n2: false });
  });

  it('shows the command the rollout sends for a parameter that sets part of its value', () => {
    const parameter: ConfigRolloutParameter = {
      name: 'fake-limits',
      read: () => null,
      setArgs: (target) => ['CONFIG', 'SET', 'fake-limits', `replica ${target}`],
    };
    const draft = configRevertDraft(ran([result('n1', 'done', 'yes')]), parameter, () =>
      configSetPayload(),
    );
    expect(draft?.title).toBe('Revert fake-limits to its previous value');
    expect(draft?.commands).toEqual([
      { nodeId: 'n1', address: '10.0.0.1:6379', command: 'CONFIG SET fake-limits "replica no"' },
    ]);
  });
});
