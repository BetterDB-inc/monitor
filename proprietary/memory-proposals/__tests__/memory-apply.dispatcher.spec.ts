import type { StoredMemoryProposal } from '@betterdb/shared';
import type { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { AiKeyRouter } from '@app/ai-observability/ai-key-router.service';
import type { ClusterDiscoveryService } from '@app/cluster/cluster-discovery.service';

const mockForget = jest.fn();
const mockForgetByScope = jest.fn();

jest.mock('@betterdb/agent-memory', () => ({
  MemoryStore: jest.fn().mockImplementation(() => ({
    forget: mockForget,
    forgetByScope: mockForgetByScope,
  })),
}));

import { MemoryStore } from '@betterdb/agent-memory';
import { MemoryApplyDispatcher } from '../memory-apply.dispatcher';
import { MemoryApplyTimeoutError } from '../apply-timing';

// Outside cluster mode: every key is on the connection's own client.
function makeRegistry(): AiKeyRouter {
  const registry = {
    get: jest.fn(() => ({
      getClient: () => ({ call: async () => 'PONG' }),
      getCapabilities: () => ({ clusterEnabled: false }),
    })),
    getDefaultId: () => 'c1',
  } as unknown as ConnectionRegistry;
  return new AiKeyRouter(registry, {} as ClusterDiscoveryService);
}

function proposal(payload: StoredMemoryProposal['proposal_payload']): StoredMemoryProposal {
  return {
    id: 'p1',
    connection_id: 'conn-1',
    store_name: 'betterdb_ac',
    proposal_type: 'forget',
    proposal_payload: payload,
    reasoning: 'removing as requested by the user account',
    status: 'approved',
    proposed_by: null,
    proposed_at: 1,
    reviewed_by: null,
    reviewed_at: null,
    applying_at: null,
    target_discriminator: null,
    applied_at: null,
    applied_result: null,
    expires_at: 9_999_999_999_999,
  };
}

describe('MemoryApplyDispatcher', () => {
  beforeEach(() => {
    mockForget.mockReset();
    mockForgetByScope.mockReset();
  });

  it('forgets a single memory by id', async () => {
    mockForget.mockResolvedValue(true);
    const dispatcher = new MemoryApplyDispatcher(makeRegistry());

    const outcome = await dispatcher.dispatch(proposal({ target_kind: 'id', memory_id: 'm1' }));

    expect(mockForget).toHaveBeenCalledWith('m1');
    expect(outcome.actualAffected).toBe(1);
    expect(outcome.details).toMatchObject({ target_kind: 'id', memory_id: 'm1', removed: true });
  });

  it('reports zero affected when the id did not exist', async () => {
    mockForget.mockResolvedValue(false);
    const dispatcher = new MemoryApplyDispatcher(makeRegistry());

    const outcome = await dispatcher.dispatch(proposal({ target_kind: 'id', memory_id: 'gone' }));

    expect(outcome.actualAffected).toBe(0);
  });

  describe('by scope', () => {
    const byScope = proposal({ target_kind: 'scope', scope: { threadId: 't1' }, tags: [] });
    const keysWith = (checks: Partial<AiKeyRouter>) =>
      ({
        commandsFor: () => ({}),
        assertPrimariesAnswer: jest.fn(async () => []),
        assertSearchCoversCluster: jest.fn(async () => undefined),
        ...checks,
      }) as unknown as AiKeyRouter;

    it('forgets what the search finds once every primary answers and the search covers them', async () => {
      mockForgetByScope.mockResolvedValue(3);
      const keys = keysWith({});

      const outcome = await new MemoryApplyDispatcher(keys).dispatch(byScope);

      expect(outcome.actualAffected).toBe(3);
      expect(keys.assertPrimariesAnswer).toHaveBeenCalledWith('conn-1');
      expect(keys.assertSearchCoversCluster).toHaveBeenCalledWith('conn-1', 'betterdb_ac:mem:idx');
    });

    it('says how many memories the batches before the failed one deleted', async () => {
      const call = jest
        .fn()
        .mockResolvedValueOnce(500)
        .mockRejectedValueOnce(new Error('DEL failed with 121 of 500 keys already deleted'));
      const keys = keysWith({ commandsFor: () => ({ call }) });
      mockForgetByScope.mockImplementation(async () => {
        const { client } = jest.mocked(MemoryStore).mock.lastCall![0];
        await client.call('DEL', 'a');
        await client.call('DEL', 'b');
      });

      await expect(new MemoryApplyDispatcher(keys).dispatch(byScope)).rejects.toThrow(
        'DEL failed with 121 of 500 keys already deleted (500 memories deleted before it)',
      );
    });

    it.each([
      ['a primary does not answer', 'assertPrimariesAnswer'],
      ['the search answers for one node only', 'assertSearchCoversCluster'],
    ] as const)('forgets nothing when %s', async (reason, check) => {
      const keys = keysWith({ [check]: jest.fn(async () => Promise.reject(new Error(reason))) });

      await expect(new MemoryApplyDispatcher(keys).dispatch(byScope)).rejects.toThrow(reason);
      expect(mockForgetByScope).not.toHaveBeenCalled();
    });
  });

  it('does not leave an unhandled rejection when an abandoned forget fails later', async () => {
    let rejectForget: (error: Error) => void = () => undefined;
    mockForget.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectForget = reject;
      }),
    );
    const dispatcher = new MemoryApplyDispatcher(makeRegistry());
    dispatcher.configureForTesting({ timeoutMs: 5 });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await expect(
        dispatcher.dispatch(proposal({ target_kind: 'id', memory_id: 'm1' })),
      ).rejects.toBeInstanceOf(MemoryApplyTimeoutError);

      rejectForget(new Error('connection dropped'));
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('forgets by scope and tags, returning the removed count', async () => {
    mockForgetByScope.mockResolvedValue(3);
    const dispatcher = new MemoryApplyDispatcher(makeRegistry());

    const outcome = await dispatcher.dispatch(
      proposal({ target_kind: 'scope', scope: { threadId: 't1' }, tags: ['pref'] }),
    );

    expect(mockForgetByScope).toHaveBeenCalledWith({ threadId: 't1', tags: ['pref'] });
    expect(outcome.actualAffected).toBe(3);
    expect(outcome.details).toMatchObject({ target_kind: 'scope', removed: 3 });
  });
});
