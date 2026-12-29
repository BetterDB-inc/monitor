import { Logger } from '@nestjs/common';
import { REGISTRY_KEY } from '@betterdb/shared';
import { AiKeyRouter, NodeReadError } from '../ai-key-router.service';
import { DiscoveryReaderService } from '../discovery-reader.service';
import { AiObservabilityService } from '../ai-observability.service';
import type { ConnectionRegistry } from '../../connections/connection-registry.service';
import type {
  ClusterDiscoveryService,
  DiscoveredNode,
} from '../../cluster/cluster-discovery.service';
import type { ConnectionContext } from '../../common/services/multi-connection-poller';

const ADDRESS: Record<string, string> = {
  n1: '10.0.0.1:6379',
  n2: '10.0.0.2:6379',
  n3: '10.0.0.3:6379',
};
// One host, a port for each node: what a cluster behind one address looks like.
const ONE_HOST: Record<string, string> = {
  n1: '10.0.0.1:6379',
  n2: '10.0.0.1:6380',
  n3: '10.0.0.1:6381',
};
const EMPTY: unknown[] = [];

// A reply the server sent, as the client hands it over.
function replyError(message: string): Error {
  const err = new Error(message);
  err.name = 'ReplyError';
  return err;
}

const fails = (err: Error) => () => {
  throw err;
};

function makeCluster(opts: {
  // The node the connection is attached to.
  seed?: string;
  // Who owns every slot, in each topology read; forgetting one moves to the next.
  owners: string[];
  addresses?: Record<string, string>;
  hostnames?: Record<string, string>;
  // What a node answers the read with; `asked` when ASKING came right before it.
  reply: (node: string, asked: boolean) => unknown;
  // Throws when the client of another node cannot be opened.
  dial?: (node: string) => void;
  // Throws when the node refuses ASKING.
  asking?: (node: string) => void;
  capabilities?: () => { clusterEnabled: boolean };
}) {
  const seed = opts.seed ?? 'n1';
  const addresses = opts.addresses ?? ADDRESS;
  // Every command a node got, and over which client: the connection's own or a pooled one.
  const steps: string[] = [];
  const answer = (node: string, via: string, command: string, asked: boolean): unknown => {
    steps.push(`${node} ${via} ${command}`);
    return opts.reply(node, asked);
  };
  const raw = (node: string, via: 'own' | 'pooled') => ({
    options: { db: 0 },
    call: async (command: string) => answer(node, via, command, false),
    pipeline: () => {
      const queued: string[] = [];
      const chain = {
        call: (command: string) => {
          queued.push(command);
          return chain;
        },
        exec: async () => {
          let asked = false;
          return queued.map((command) => {
            try {
              if (command !== 'ASKING') return [null, answer(node, via, command, asked)];
              steps.push(`${node} ${via} ASKING`);
              opts.asking?.(node);
              asked = true;
              return [null, 'OK'];
            } catch (err) {
              return [err, null];
            }
          });
        },
      };
      return chain;
    },
  });
  const ownRaw = raw(seed, 'own');
  const seedClient = {
    isConnected: () => true,
    getCapabilities: opts.capabilities ?? (() => ({ clusterEnabled: true })),
    call: async (command: string) => answer(seed, 'own', command, false),
    getClient: () => ownRaw,
  };

  const topology = (owner: string): DiscoveredNode[] =>
    Object.keys(addresses).map((id) => ({
      id,
      address: `${addresses[id]}@16379`,
      role: 'master',
      slots: id === owner ? [[0, 16383]] : [],
      configEpoch: 1,
      state: 'healthy',
      flags: id === seed ? ['myself', 'master'] : ['master'],
      ...(opts.hostnames?.[id] ? { hostname: opts.hostnames[id] } : {}),
    })) as DiscoveredNode[];
  const topologies = opts.owners.map(topology);
  let current = topologies.shift() as DiscoveredNode[];
  const clusterDiscovery = {
    discoverNodes: jest.fn(async () => current),
    forgetTopology: jest.fn(() => {
      current = topologies.shift() ?? current;
    }),
    getNodeConnection: jest.fn(async (nodeId: string) => {
      opts.dial?.(nodeId);
      return raw(nodeId, 'pooled');
    }),
  };
  const registry = {
    get: jest.fn(() => seedClient),
    getConfig: jest.fn(() => ({ id: 'seed', name: 'seed', host: '10.0.0.1' })),
    getDefaultId: jest.fn(() => 'seed'),
  } as unknown as ConnectionRegistry;

  const keys = new AiKeyRouter(registry, clusterDiscovery as unknown as ClusterDiscoveryService);
  const discovery = new DiscoveryReaderService(registry, keys);
  const logger = (discovery as unknown as { logger: Logger }).logger;
  const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const read = () => keys.readerFor('seed', seedClient as never).call('HGETALL', [REGISTRY_KEY]);
  return { keys, discovery, registry, clusterDiscovery, seedClient, steps, read, log, warn };
}

describe('AiKeyRouter: where a read goes', () => {
  it("reads a key its own node owns on the connection's own client, not a pooled one", async () => {
    const { read, steps, clusterDiscovery } = makeCluster({ owners: ['n1'], reply: () => EMPTY });

    await expect(read()).resolves.toBe(EMPTY);

    expect(steps).toEqual(['n1 own HGETALL']);
    expect(clusterDiscovery.getNodeConnection).not.toHaveBeenCalled();
  });

  it('follows MOVED that names a node by the hostname it announces', async () => {
    const { read, steps } = makeCluster({
      owners: ['n2', 'n3'],
      hostnames: { n1: 'a.example', n2: 'b.example', n3: 'c.example' },
      reply: (node) => (node === 'n3' ? EMPTY : fails(new Error('MOVED 8209 c.example:6379'))()),
    });

    await expect(read()).resolves.toBe(EMPTY);

    expect(steps).toEqual(['n2 pooled HGETALL', 'n3 pooled HGETALL']);
  });

  it.each([':6381', '?:6381'])(
    'follows MOVED to %s, a port on the host of the node that sent it',
    async (target) => {
      const { read, steps } = makeCluster({
        owners: ['n2', 'n3'],
        addresses: ONE_HOST,
        reply: (node) => (node === 'n3' ? EMPTY : fails(new Error(`MOVED 8209 ${target}`))()),
      });

      await expect(read()).resolves.toBe(EMPTY);

      expect(steps).toEqual(['n2 pooled HGETALL', 'n3 pooled HGETALL']);
    },
  );

  // 'none': no primary covers the slot in the topology read, so the
  // connection's own node is asked without being named as the owner.
  it.each(['n1', 'none'])(
    "follows MOVED without a host that the connection's own node sent (owner read: %s)",
    async (owner) => {
      const { read, steps } = makeCluster({
        owners: [owner, 'n3'],
        addresses: ONE_HOST,
        reply: (node) => (node === 'n3' ? EMPTY : fails(new Error('MOVED 8209 :6381'))()),
      });

      await expect(read()).resolves.toBe(EMPTY);

      expect(steps).toEqual(['n1 own HGETALL', 'n3 pooled HGETALL']);
    },
  );

  it("answers ASK that names the connection's own node with ASKING on its own client", async () => {
    const { read, steps, clusterDiscovery } = makeCluster({
      seed: 'n3',
      owners: ['n2'],
      reply: (node, asked) => {
        if (node === 'n2') throw new Error('ASK 8209 10.0.0.3:6379');
        if (!asked) throw new Error('MOVED 8209 10.0.0.2:6379');
        return EMPTY;
      },
    });

    await expect(read()).resolves.toBe(EMPTY);

    expect(steps).toEqual(['n2 pooled HGETALL', 'n3 own ASKING', 'n3 own HGETALL']);
    expect(clusterDiscovery.getNodeConnection).toHaveBeenCalledTimes(1);
    expect(clusterDiscovery.getNodeConnection).toHaveBeenCalledWith('n2', 'seed');
  });
});

describe('AiKeyRouter: a refused ASKING', () => {
  const NOPERM = "NOPERM this user has no permissions to run the 'asking' command";
  const refused = () =>
    makeCluster({
      owners: ['n2'],
      asking: fails(replyError(NOPERM)),
      reply: (node, asked) => {
        if (node === 'n2') throw new Error('ASK 8209 10.0.0.3:6379');
        // Without ASKING the node the slot moves to sends the read back.
        if (!asked) throw new Error('MOVED 8209 10.0.0.2:6379');
        return EMPTY;
      },
    });

  it('is the error of the read, not the redirect the command after it gets', async () => {
    await expect(refused().read()).rejects.toThrow(NOPERM);
  });

  it('is logged once, naming the denied command and the node that denied it', async () => {
    const { discovery, log, warn } = refused();

    await expect(discovery.discover('seed')).resolves.toEqual([]);
    await expect(discovery.discover('seed')).resolves.toEqual([]);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("'asking'");
    expect(log.mock.calls[0][0]).toContain('10.0.0.3:6379');
    expect(discovery.unreadReason('seed')).toContain('10.0.0.3:6379, which denied the read');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('AiKeyRouter: a node that owns the key and cannot be read', () => {
  const HGETALL_DENIED = "NOPERM this user has no permissions to run the 'hgetall' command";
  const WRONGPASS = 'WRONGPASS invalid username-password pair or user is disabled.';
  const cases: Array<[string, Partial<Parameters<typeof makeCluster>[0]>, boolean]> = [
    [
      'its client cannot be opened',
      { dial: fails(new Error('Failed to connect to 10.0.0.2:6379: connect ECONNREFUSED')) },
      false,
    ],
    [
      'it is in its cool-off',
      { dial: fails(new Error('Node 10.0.0.2:6379 is not answering; next try in 20s')) },
      false,
    ],
    [
      'the command times out',
      { reply: (node) => (node === 'n2' ? fails(new Error('Command timed out'))() : EMPTY) },
      false,
    ],
    [
      'it denies the command',
      { reply: (node) => (node === 'n2' ? fails(replyError(HGETALL_DENIED))() : EMPTY) },
      true,
    ],
    [
      'it refuses the credentials',
      // As ClusterDiscoveryService wraps the reply behind a failed connect().
      {
        dial: fails(
          new Error(`Failed to connect to 10.0.0.2:6379: ${WRONGPASS}`, {
            cause: replyError(WRONGPASS),
          }),
        ),
      },
      true,
    ],
  ];

  it.each(cases)('names the node when %s', async (_label, behaviour, answered) => {
    const { read, clusterDiscovery } = makeCluster({
      owners: ['n2'],
      reply: () => EMPTY,
      ...behaviour,
    });

    const err = await read().then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(err).toBeInstanceOf(NodeReadError);
    expect((err as NodeReadError).address).toBe('10.0.0.2:6379');
    expect((err as NodeReadError).answered).toBe(answered);
    // A node that answered is the owner still: nothing to read again.
    expect(clusterDiscovery.forgetTopology).toHaveBeenCalledTimes(answered ? 0 : 1);
  });

  it.each(cases)('logs it once when %s', async (_label, behaviour) => {
    const { discovery, log, warn } = makeCluster({
      owners: ['n2'],
      reply: () => EMPTY,
      ...behaviour,
    });

    await expect(discovery.discover('seed')).resolves.toEqual([]);
    await expect(discovery.discover('seed')).resolves.toEqual([]);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('cluster node 10.0.0.2:6379');
    expect(log.mock.calls[0][0]).toContain('not the same as none being registered');
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs once while the message changes with each try', async () => {
    let next = 20;
    const { discovery, log, warn } = makeCluster({
      owners: ['n2'],
      reply: () => EMPTY,
      dial: () => {
        throw new Error(`Node 10.0.0.2:6379 is not answering; next try in ${next--}s`);
      },
    });

    for (let i = 0; i < 5; i++) await discovery.discover('seed');

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('cannot reach');
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs it again after the registry was read in between', async () => {
    let down = true;
    const { discovery, log } = makeCluster({
      owners: ['n2'],
      reply: () => EMPTY,
      dial: () => {
        if (down) throw new Error('Connection timeout');
      },
    });

    await discovery.discover('seed');
    down = false;
    await discovery.discover('seed');
    down = true;
    await discovery.discover('seed');
    await discovery.discover('seed');

    expect(log).toHaveBeenCalledTimes(2);
  });

  it('reads the topology again, so the next read goes to the replica that took over', async () => {
    const { read, steps, clusterDiscovery } = makeCluster({
      owners: ['n2', 'n3'],
      reply: () => EMPTY,
      dial: (node) => {
        if (node === 'n2') throw new Error('Connection timeout');
      },
    });

    await expect(read()).rejects.toThrow('Connection timeout');
    await expect(read()).resolves.toBe(EMPTY);

    expect(clusterDiscovery.forgetTopology).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['n3 pooled HGETALL']);
  });

  it('reads the topology again once for the reads of one poll, and again for a later one', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const { read, clusterDiscovery } = makeCluster({
        owners: ['n2'],
        reply: () => EMPTY,
        dial: fails(new Error('Connection timeout')),
      });

      for (let i = 0; i < 4; i++) await expect(read()).rejects.toThrow('Connection timeout');
      expect(clusterDiscovery.forgetTopology).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_015_000);
      await expect(read()).rejects.toThrow('Connection timeout');
      expect(clusterDiscovery.forgetTopology).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('reads the topology once when MOVED names a node that does not answer', async () => {
    const { read, clusterDiscovery } = makeCluster({
      owners: ['n2', 'n3'],
      reply: (node) => (node === 'n2' ? fails(new Error('MOVED 8209 10.0.0.3:6379'))() : EMPTY),
      dial: (node) => {
        if (node === 'n3') throw new Error('Connection timeout');
      },
    });

    const err = await read().then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect((err as NodeReadError).address).toBe('10.0.0.3:6379');
    expect(clusterDiscovery.forgetTopology).toHaveBeenCalledTimes(1);
  });

  it('reports a second redirect as one, not as a node that did not answer', async () => {
    const { discovery, log } = makeCluster({
      owners: ['n2', 'n3'],
      reply: (node) => {
        throw new Error(`MOVED 8209 ${node === 'n2' ? '10.0.0.3:6379' : '10.0.0.2:6379'}`);
      },
    });

    await expect(discovery.discover('seed')).resolves.toEqual([]);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('could not read (MOVED 8209 10.0.0.2:6379)');
  });

  it('starts afresh for a connection that was removed', async () => {
    const { keys, read, clusterDiscovery } = makeCluster({
      owners: ['n2'],
      reply: () => EMPTY,
      dial: fails(new Error('Connection timeout')),
    });

    await expect(read()).rejects.toThrow('Connection timeout');
    keys.forget('seed');
    await expect(read()).rejects.toThrow('Connection timeout');

    expect(clusterDiscovery.forgetTopology).toHaveBeenCalledTimes(2);
  });

  it("leaves a failure of the connection's own node as it is", async () => {
    const closed = new Error('Connection is closed.');
    const { read, discovery, clusterDiscovery, log, warn } = makeCluster({
      owners: ['n1'],
      reply: fails(closed),
    });

    await expect(read()).rejects.toBe(closed);
    await discovery.discover('seed');

    expect(clusterDiscovery.forgetTopology).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Failed to read discovery registry: Connection is closed.');
  });
});

describe('AiKeyRouter: a connection whose capabilities are not detected yet', () => {
  const undetected = () =>
    makeCluster({
      owners: ['n1'],
      reply: fails(new Error('Connection is closed.')),
      capabilities: fails(new Error('Capabilities not yet detected. Call connect() first.')),
    });

  it("reads on the connection's own client", () => {
    const { keys, seedClient, clusterDiscovery } = undetected();

    expect(keys.readerFor('seed', seedClient as never)).toBe(seedClient);
    expect(clusterDiscovery.discoverNodes).not.toHaveBeenCalled();
  });

  it('lists no instances with a warning, as a failed read does', async () => {
    const { discovery, warn } = undetected();

    await expect(discovery.discover('seed')).resolves.toEqual([]);

    expect(warn).toHaveBeenCalledWith('Failed to read discovery registry: Connection is closed.');
  });

  it('does not fail the poll', async () => {
    const { keys, discovery, registry, seedClient } = undetected();
    const svc = new AiObservabilityService(
      registry,
      { saveAiCacheSamples: jest.fn() } as never,
      discovery,
      { getSampleRetentionMs: () => null } as never,
      keys,
    );
    const ctx = { connectionId: 'seed', connectionName: 'seed', client: seedClient };

    await expect(
      (svc as unknown as { pollConnection(ctx: ConnectionContext): Promise<void> }).pollConnection(
        ctx as unknown as ConnectionContext,
      ),
    ).resolves.toBeUndefined();
  });
});
