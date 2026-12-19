import type { Action, ConfigSetPayload } from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import { ConfigSetKind, MANAGED_RECHECK_PREFIX } from '../kinds/config-set.kind';
import { configSetAction } from './action-fixtures';

const MINUTE = 60_000;
const REF = { kind: 'hyperspike' as const, namespace: 'drift', name: 'vk', refreshSeconds: 30 };

const nodes = ['n1', 'n2', 'n3'].map((id, index) => ({
  id,
  role: 'master',
  state: 'connected',
  slots: [],
  address: `10.0.0.${index + 1}:6379`,
})) as unknown as SlotMoveNode[];

function setup(managed: boolean, values: Record<string, string>, endedAt: number) {
  const done: Action = configSetAction({
    id: 'act:fix',
    state: 'succeeded',
    endedAt,
    payload: {
      source: 'drift',
      parameter: 'latency-monitor-threshold',
      target: '100',
      persist: false,
      nodes: [{ nodeId: 'n2', address: '10.0.0.2:6379', current: '0' }],
    } satisfies ConfigSetPayload,
    result: {
      verified: true,
      warnings: [],
      nodes: [
        {
          nodeId: 'n2',
          address: '10.0.0.2:6379',
          status: 'done',
          message: null,
          before: '0',
          after: '100',
          at: endedAt,
        },
      ],
    },
  } as Partial<Action>);
  const storage = {
    listActions: jest.fn(async (_c: string, params: { states?: string[] }) => ({
      items: params.states?.includes('succeeded') ? [done] : [],
      nextCursor: null,
    })),
    listActionIgnores: jest.fn(async () => []),
    transitionAction: jest.fn(async () => done),
  };
  const kind = new ConfigSetKind({
    cluster: {
      readSlotMoves: async () => ({ report: null, nodes }) as never,
      callNode: async (_c, node, args): Promise<NodeCommandCall> =>
        args[0] === 'INFO'
          ? ({
              status: 'replied',
              reply: '# Server\r\nvalkey_version:9.2.1\r\n',
            } as NodeCommandCall)
          : values[node.id] === undefined
            ? ({ status: 'not_sent', message: 'unreachable' } as NodeCommandCall)
            : ({ status: 'replied', reply: [args[2], values[node.id]] } as NodeCommandCall),
    },
    hazards: { getHazards: async () => [] },
    support: { shared: () => ({}) as never, clusterEnabled: () => true, flag: () => true },
    storage,
    managed: { managedBy: () => (managed ? REF : null) },
    now: () => 100 * MINUTE,
  });
  return { kind, storage, done };
}

describe('ConfigSetKind on an operator-managed connection', () => {
  it('never runs CONFIG REWRITE there', () => {
    const { kind, done } = setup(true, {}, 0);
    expect(kind.withApproval({ ...done, state: 'proposed' }, { persist: true }).persist).toBe(
      false,
    );
    expect(setup(false, {}, 0).kind.withApproval(done, { persist: true }).persist).toBe(true);
  });

  it('checks a fix again against the approved value, catching a revert of every node at once', async () => {
    // Every node agrees on 0 again: comparing nodes with each other would see nothing wrong.
    const { kind, storage } = setup(true, { n1: '0', n2: '0', n3: '0' }, 98 * MINUTE);
    await kind.discover('c1');
    expect(storage.transitionAction).toHaveBeenCalledWith('act:fix', ['succeeded'], {
      state: 'succeeded',
      result: expect.objectContaining({
        warnings: [
          `${MANAGED_RECHECK_PREFIX} 10.0.0.2:6379 has 0, not 100. The operator or a restart set it back.`,
        ],
      }),
    });
  });

  it('leaves a fix that was reverted through BetterDB alone', async () => {
    const { kind, storage, done } = setup(true, { n1: '0', n2: '0', n3: '0' }, 98 * MINUTE);
    done.revertedBy = 'act:undo';
    await kind.discover('c1');
    expect(storage.transitionAction).not.toHaveBeenCalled();
  });

  it('tries a node it cannot read again later instead of reporting the value lost', async () => {
    const { kind, storage } = setup(true, { n1: '100', n3: '100' }, 98 * MINUTE);
    await kind.discover('c1');
    expect(storage.transitionAction).not.toHaveBeenCalled();
  });

  it('records no check when every node the fix changed has left', async () => {
    const { kind, storage } = setup(true, {}, 98 * MINUTE);
    const all = [...nodes];
    nodes.splice(0, nodes.length, ...all.filter((node) => node.id !== 'n2'));
    try {
      await kind.discover('c1');
    } finally {
      nodes.splice(0, nodes.length, ...all);
    }
    expect(storage.transitionAction).not.toHaveBeenCalled();
  });

  it('says so when the value held', async () => {
    const { kind, storage } = setup(true, { n1: '0', n2: '100', n3: '0' }, 98 * MINUTE);
    await kind.discover('c1');
    expect(storage.transitionAction).toHaveBeenCalledWith('act:fix', ['succeeded'], {
      state: 'succeeded',
      result: expect.objectContaining({
        warnings: [expect.stringContaining('still has the value')],
      }),
    });
  });

  it('waits one operator refresh and a margin before checking', async () => {
    const { kind, storage } = setup(true, { n1: '0', n2: '0', n3: '0' }, 99.5 * MINUTE);
    await kind.discover('c1');
    expect(storage.transitionAction).not.toHaveBeenCalled();
  });

  it('does nothing on a connection no operator runs', async () => {
    const { kind, storage } = setup(false, { n1: '0', n2: '0', n3: '0' }, 98 * MINUTE);
    await kind.discover('c1');
    expect(storage.transitionAction).not.toHaveBeenCalled();
  });
});
