import { createServer, type AddressInfo, type Server, type Socket } from 'net';
import { Test } from '@nestjs/testing';
import { ClusterDiscoveryService } from './cluster-discovery.service';
import { ConnectionRegistry } from '../connections/connection-registry.service';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const commandsIn = (chunk: Buffer): string[] =>
  chunk
    .toString()
    .split(/(?=^\*\d+\r\n)/m)
    .filter((part) => part.length > 0);

const nameOf = (command: string): string | undefined => command.split('\r\n')[2]?.toUpperCase();

const bulk = (text: string): string => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;

const closedPort = async (): Promise<number> => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

const clusterNode = (id: string, port: number) => ({
  id,
  address: `127.0.0.1:${port}`,
  flags: ['master'],
  master: '-',
  pingSent: 0,
  pongReceived: 1,
  configEpoch: 1,
  linkState: 'connected',
  slots: [[0, 16383]],
});

describe('ClusterDiscoveryService PING clients of the placement guard', () => {
  const NODE_ID = 'guarded-node';
  const DEAD_ID = 'dead-node';
  let server: Server;
  let sockets: Socket[];
  let pings: Map<Socket, number>;
  let closes: { count: number };
  let closed: (count: number) => Promise<boolean>;
  let pingDelayMs: number;
  let infoMuted: boolean;
  let pingMuted: boolean;
  let adapter: { getClusterNodes: jest.Mock };
  let deadPort: number;
  let service: ClusterDiscoveryService;

  const pingUntilDropped = async (): Promise<boolean> => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      expect([null, 'in_flight']).toContain(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400));
      if (await Promise.race([closed(1), wait(50).then(() => false)])) return true;
    }
    return false;
  };

  beforeEach(async () => {
    sockets = [];
    pings = new Map();
    const counted = { count: 0 };
    const waiters: { count: number; resolve: (seen: boolean) => void }[] = [];
    closes = counted;
    closed = (count) =>
      counted.count >= count
        ? Promise.resolve(true)
        : new Promise((resolve) => {
            const waiter = { count, resolve };
            waiters.push(waiter);
            setTimeout(() => resolve(counted.count >= count), 2_000);
          });
    pingDelayMs = 0;
    infoMuted = false;
    pingMuted = false;
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        counted.count += 1;
        for (const waiter of waiters) if (counted.count >= waiter.count) waiter.resolve(true);
      });
      socket.on('data', (chunk) => {
        for (const command of commandsIn(chunk)) {
          const name = nameOf(command);
          if (name === 'PING') {
            pings.set(socket, (pings.get(socket) ?? 0) + 1);
            if (pingMuted) continue;
            if (pingDelayMs > 0) setTimeout(() => socket.write('+PONG\r\n'), pingDelayMs);
            else socket.write('+PONG\r\n');
          } else if (name === 'INFO') {
            if (!infoMuted) socket.write(bulk('# Persistence\r\nloading:0\r\n'));
          } else {
            socket.write('+OK\r\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    deadPort = await closedPort();
    const seed = {
      getClusterNodes: jest
        .fn()
        .mockResolvedValue([clusterNode(NODE_ID, port), clusterNode(DEAD_ID, deadPort)]),
      getClusterShards: jest.fn().mockResolvedValue([]),
      getClient: jest.fn().mockReturnValue({ options: { username: '', password: '' } }),
    };
    adapter = seed;
    const registry = {
      get: jest.fn().mockReturnValue(seed),
      getDefaultId: jest.fn().mockReturnValue('seed'),
      getConfig: jest.fn().mockReturnValue({ id: 'seed', host: '127.0.0.1', port }),
      getNodeAvailabilityZones: jest.fn().mockReturnValue(undefined),
      sentinelDataNodeCredentials: jest.fn().mockReturnValue({ username: '', password: '' }),
      list: jest.fn().mockReturnValue([]),
    };
    const module = await Test.createTestingModule({
      providers: [ClusterDiscoveryService, { provide: ConnectionRegistry, useValue: registry }],
    }).compile();
    service = module.get(ClusterDiscoveryService);
    const logger = (service as unknown as { logger: Record<'warn' | 'log' | 'debug', () => void> })
      .logger;
    jest.spyOn(logger, 'warn').mockImplementation();
    jest.spyOn(logger, 'debug').mockImplementation();
    jest.spyOn(logger, 'log').mockImplementation();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await service.disconnectAll();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('times a PING on a client of its own and keeps it, and the shared client, through a slow reply', async () => {
    const shared = await service.getNodeConnection(NODE_ID, 'seed');
    const dialed = sockets.length;

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(dialed + 1);
    pingDelayMs = 300;
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100)).toBeNull();
    pingDelayMs = 0;
    await wait(350);

    expect(shared.status).toBe('ready');
    expect(await shared.ping()).toBe('PONG');
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(dialed + 1);
    expect(closes.count).toBe(0);
  });

  it('answers no reply, without dialing, for a connection that cannot reach its data nodes', async () => {
    const registry = (service as unknown as { connectionRegistry: { getConfig: jest.Mock } })
      .connectionRegistry;
    registry.getConfig.mockReturnValue({ id: 'seed', host: 'agent', port: 1 });
    const dialed = sockets.length;

    await expect(service.pingNodeAlone(NODE_ID, 'seed', 500)).resolves.toBeNull();
    expect(sockets).toHaveLength(dialed);
  });

  it('sends no second PING while the last one is unanswered, and says it is still out', async () => {
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    pingDelayMs = 300;

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100)).toBeNull();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100)).toBe('in_flight');
    expect(pings.get(sockets[0])).toBe(2);

    await wait(300);
    pingDelayMs = 0;
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(pings.get(sockets[0])).toBe(3);
  });

  it('opens a new client once the connection drops', async () => {
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    sockets[0].destroy();
    await wait(50);

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(2);
  });

  it('times the PING only, after the client is ready', async () => {
    infoMuted = true;
    const pinging = service.pingNodeAlone(NODE_ID, 'seed', 1_000);
    await wait(300);
    infoMuted = false;
    sockets[0].write(bulk('# Persistence\r\nloading:0\r\n'));

    const rtt = await pinging;
    expect(rtt).toEqual(expect.any(Number));
    expect(rtt).toBeLessThan(200);
  });

  it('keeps a client whose connect outlasts the PING, until its own connect budget runs out', async () => {
    infoMuted = true;

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBeNull();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBeNull();
    expect(sockets).toHaveLength(1);
    expect(closes.count).toBe(0);

    expect(await pingUntilDropped()).toBe(true);
    expect(closes.count).toBe(1);
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBeNull();
    expect(sockets).toHaveLength(2);
  });

  it('keeps the discovered topology when a node accepts the connection but never gets ready', async () => {
    infoMuted = true;
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBeNull();
    const discoveries = adapter.getClusterNodes.mock.calls.length;

    expect(await pingUntilDropped()).toBe(true);
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBeNull();

    expect(sockets).toHaveLength(2);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(discoveries);
  });

  it('opens a new client once a PING stays unanswered past the connect budget', async () => {
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toEqual(expect.any(Number));
    pingMuted = true;

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBeNull();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100, 400)).toBe('in_flight');
    expect(closes.count).toBe(0);

    expect(await pingUntilDropped()).toBe(true);
    expect(closes.count).toBe(1);

    pingMuted = false;
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500, 400)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(2);
  });

  it('opens no client for a node the guard stopped watching while discovery was pending', async () => {
    let discovered: () => void = () => undefined;
    const nodes = await adapter.getClusterNodes();
    adapter.getClusterNodes.mockImplementation(
      () => new Promise((resolve) => (discovered = () => resolve(nodes))),
    );

    const pinging = service.pingNodeAlone(NODE_ID, 'seed', 500);
    await wait(20);
    service.keepPingClients([]);
    discovered();

    expect(await pinging).toBe('not_kept');
    await wait(50);
    expect(sockets).toHaveLength(0);
  });

  it('counts a node that refuses the connection as slow', async () => {
    expect(await service.pingNodeAlone(DEAD_ID, 'seed', 500)).toBeNull();
  });

  it('does not wait for a slow seed once the node has a PING client', async () => {
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    adapter.getClusterNodes.mockImplementation(() => new Promise(() => undefined));
    (
      service as unknown as { discoveryCacheByConnection: Map<string, unknown> }
    ).discoveryCacheByConnection.clear();

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
  });

  const seedDown = (): void => {
    adapter.getClusterNodes.mockRejectedValue(new Error('seed is down'));
    const caches = (
      service as unknown as {
        discoveryCacheByConnection: Map<string, { lastDiscoveryTime: number }>;
      }
    ).discoveryCacheByConnection;
    for (const cache of caches.values()) cache.lastDiscoveryTime = 0;
  };

  it('reopens a PING client at the cached address while the seed is down', async () => {
    jest
      .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
      .mockImplementation();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    seedDown();
    sockets[0].destroy();
    await wait(50);

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(2);
  });

  describe('after the topology is forgotten', () => {
    beforeEach(async () => {
      jest
        .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
        .mockImplementation();
      expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    });

    it('reopens a PING client at the last known address while the seed is down', async () => {
      adapter.getClusterNodes.mockRejectedValue(new Error('seed is down'));
      service.forgetTopology('seed');
      sockets[0].destroy();
      await wait(50);

      expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
      expect(sockets).toHaveLength(2);
    });

    it('reopens a PING client at the last known address while discovery hangs', async () => {
      adapter.getClusterNodes.mockImplementation(() => new Promise(() => undefined));
      service.forgetTopology('seed');
      sockets[0].destroy();
      await wait(50);

      expect(await service.pingNodeAlone(NODE_ID, 'seed', 900)).toEqual(expect.any(Number));
      expect(sockets).toHaveLength(2);
    });
  });

  it('gives up on a hanging discovery after 300 ms when no address is known', async () => {
    adapter.getClusterNodes.mockImplementation(() => new Promise(() => undefined));

    const started = performance.now();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 900)).toBeNull();

    expect(performance.now() - started).toBeLessThan(700);
  });

  const moveDeadNode = (): void => {
    const { port } = server.address() as AddressInfo;
    adapter.getClusterNodes.mockResolvedValue([
      clusterNode(NODE_ID, port),
      clusterNode(DEAD_ID, port),
    ]);
  };

  const ageTopology = (): void => {
    (
      service as unknown as {
        discoveryCacheByConnection: Map<string, { lastDiscoveryTime: number }>;
      }
    ).discoveryCacheByConnection.forEach((cache) => (cache.lastDiscoveryTime = 0));
  };

  it('rediscovers a bounded number of times while a node keeps refusing the connection', async () => {
    const start = performance.now();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(start);
    const pingAt = async (at: number) => {
      clock.mockReturnValue(start + at);
      expect(await service.pingNodeAlone(DEAD_ID, 'seed', 500)).toBeNull();
    };

    for (let round = 0; round < 10; round += 1) await pingAt(round * 100);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(2);

    await pingAt(1_100);
    await pingAt(1_200);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(3);

    for (let round = 13; round <= 30; round += 1) await pingAt(round * 100);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(3);

    await pingAt(3_200);
    await pingAt(3_300);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(4);
  });

  it('marks the topology stale at once when a node refuses again after it connected', async () => {
    const start = performance.now();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(start);
    const pingAt = (at: number) => {
      clock.mockReturnValue(start + at);
      return service.pingNodeAlone(DEAD_ID, 'seed', 500);
    };
    expect(await pingAt(0)).toBeNull();
    moveDeadNode();
    expect(await pingAt(100)).toEqual(expect.any(Number));
    const reads = adapter.getClusterNodes.mock.calls.length;

    const { port } = server.address() as AddressInfo;
    adapter.getClusterNodes.mockResolvedValue([
      clusterNode(NODE_ID, port),
      clusterNode(DEAD_ID, deadPort),
    ]);
    sockets.at(-1)?.destroy();
    await wait(50);
    ageTopology();
    expect(await pingAt(200)).toBeNull();
    expect(await pingAt(300)).toBeNull();

    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(reads + 2);
  });

  it('reopens a PING client at the address a fresh discovery gives once the cache is stale', async () => {
    expect(await service.pingNodeAlone(DEAD_ID, 'seed', 500)).toBeNull();
    moveDeadNode();
    ageTopology();

    expect(await service.pingNodeAlone(DEAD_ID, 'seed', 500)).toEqual(expect.any(Number));
  });

  it('rediscovers on the next reopen after a refused connect at a cached address', async () => {
    expect(await service.pingNodeAlone(DEAD_ID, 'seed', 500)).toBeNull();
    moveDeadNode();

    expect(await service.pingNodeAlone(DEAD_ID, 'seed', 500)).toEqual(expect.any(Number));
  });

  it('reopens at the cached address when a stale-cache rediscovery hangs', async () => {
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    adapter.getClusterNodes.mockImplementation(() => new Promise(() => undefined));
    ageTopology();
    sockets[0].destroy();
    await wait(50);

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 900)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(2);
  });

  it('backs off its address rechecks while discovery keeps failing', async () => {
    jest
      .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
      .mockImplementation();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    seedDown();
    adapter.getClusterNodes.mockClear();
    const start = performance.now();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(start);
    const pingAt = async (at: number) => {
      clock.mockReturnValue(start + at);
      await service.pingNodeAlone(NODE_ID, 'seed', 500);
      await wait(10);
    };

    for (let round = 0; round < 5; round += 1) await pingAt(round * 200);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(1);

    await pingAt(1_100);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(2);
    await pingAt(2_600);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(2);
    await pingAt(3_200);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(3);
  });

  it('times its address recheck backoff on the monotonic clock, not the wall clock', async () => {
    jest
      .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
      .mockImplementation();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    seedDown();
    adapter.getClusterNodes.mockClear();
    const start = performance.now();
    jest.spyOn(performance, 'now').mockReturnValue(start);
    const wall = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    await wait(10);
    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(1);

    wall.mockReturnValue(Date.now() + 60 * 60_000);
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    await wait(10);

    expect(adapter.getClusterNodes).toHaveBeenCalledTimes(1);
  });

  describe('restarting the address recheck backoff', () => {
    let pingAt: (at: number) => Promise<void>;
    let seedUp: () => void;

    beforeEach(async () => {
      jest
        .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
        .mockImplementation();
      const nodes = await adapter.getClusterNodes();
      seedUp = () => adapter.getClusterNodes.mockResolvedValue(nodes);
      expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
      seedDown();
      adapter.getClusterNodes.mockClear();
      const start = performance.now();
      const clock = jest.spyOn(performance, 'now').mockReturnValue(start);
      pingAt = async (at: number) => {
        clock.mockReturnValue(start + at);
        await service.pingNodeAlone(NODE_ID, 'seed', 500);
        await wait(10);
      };
      await pingAt(0);
      await pingAt(1_100);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(2);
    });

    it('starts again from one second after a recheck succeeds', async () => {
      seedUp();
      await pingAt(3_200);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(3);
      seedDown();
      await pingAt(3_300);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(4);

      await pingAt(4_400);

      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(5);
    });

    it('starts again when the connection is released', async () => {
      await service.releaseConnection('seed');
      seedUp();
      await pingAt(1_200);
      const reads = adapter.getClusterNodes.mock.calls.length;
      seedDown();

      await pingAt(1_300);

      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(reads + 1);
    });
  });

  it('logs a failed rediscovery at most once a minute', async () => {
    const errors = jest
      .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
      .mockImplementation();
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    seedDown();

    for (let round = 0; round < 3; round += 1) {
      expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
      await wait(10);
    }
    expect(errors).toHaveBeenCalledTimes(1);

    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 61_000);
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    await wait(10);
    expect(errors).toHaveBeenCalledTimes(2);
  });

  describe('logging failed discoveries', () => {
    let errors: jest.SpyInstance;
    const failOnce = async () => {
      service.forgetTopology('seed');
      adapter.getClusterNodes.mockRejectedValueOnce(new Error('seed is down'));
      await expect(service.discoverNodes('seed')).rejects.toThrow('seed is down');
    };

    beforeEach(() => {
      errors = jest
        .spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error')
        .mockImplementation();
    });

    it('logs the next failure again after a discovery succeeds', async () => {
      await failOnce();
      service.forgetTopology('seed');
      await service.discoverNodes('seed');
      await failOnce();

      expect(errors).toHaveBeenCalledTimes(2);
    });

    it('logs the next failure again after the connection is released', async () => {
      await failOnce();
      await service.releaseConnection('seed');
      await failOnce();

      expect(errors).toHaveBeenCalledTimes(2);
    });
  });

  it('keeps one PING client per node and closes it once the guard stops watching the node', async () => {
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    expect(sockets).toHaveLength(1);

    service.keepPingClients([{ connectionId: 'seed', nodeId: NODE_ID }]);
    await wait(50);
    expect(closes.count).toBe(0);

    service.keepPingClients([]);
    expect(await closed(1)).toBe(true);
    expect(closes.count).toBe(1);
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toBe('not_kept');
    expect(sockets).toHaveLength(1);

    service.keepPingClients([{ connectionId: 'seed', nodeId: NODE_ID }]);
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(2);
  });

  it('answers unlisted for a node that is not in the cluster', async () => {
    expect(await service.pingNodeAlone('missing', 'seed', 500)).toBe('unlisted');
    expect(sockets).toHaveLength(0);
  });

  it('answers unlisted once a node with a PING client leaves the cluster', async () => {
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    const nodes = await adapter.getClusterNodes();
    adapter.getClusterNodes.mockResolvedValue(
      nodes.filter((node: { id: string }) => node.id !== NODE_ID),
    );
    (
      service as unknown as {
        discoveryCacheByConnection: Map<string, { lastDiscoveryTime: number }>;
      }
    ).discoveryCacheByConnection.forEach((cache) => (cache.lastDiscoveryTime = 0));

    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    expect(await closed(1)).toBe(true);

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toBe('unlisted');
  });

  describe('a node missing from the cached topology', () => {
    const JOINED_ID = 'joined-node';

    beforeEach(async () => {
      expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    });

    it('pings a node that joined after the topology was cached, instead of answering unlisted', async () => {
      const { port } = server.address() as AddressInfo;
      const nodes = await adapter.getClusterNodes();
      adapter.getClusterNodes.mockResolvedValue([...nodes, clusterNode(JOINED_ID, port)]);

      expect(await service.pingNodeAlone(JOINED_ID, 'seed', 500)).toEqual(expect.any(Number));
    });

    it('answers unlisted within 300 ms when that rediscovery hangs', async () => {
      adapter.getClusterNodes.mockImplementation(() => new Promise(() => undefined));

      const started = performance.now();
      expect(await service.pingNodeAlone(JOINED_ID, 'seed', 900)).toBe('unlisted');

      expect(performance.now() - started).toBeLessThan(700);
    });

    it('rediscovers a bounded number of times while a node stays unlisted', async () => {
      const reads = adapter.getClusterNodes.mock.calls.length;
      const start = performance.now();
      const clock = jest.spyOn(performance, 'now').mockReturnValue(start);
      const pingAt = async (at: number) => {
        clock.mockReturnValue(start + at);
        expect(await service.pingNodeAlone(JOINED_ID, 'seed', 500)).toBe('unlisted');
      };

      for (let round = 0; round <= 9; round += 1) await pingAt(round * 100);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(reads + 1);

      await pingAt(1_000);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(reads + 2);

      for (let round = 11; round <= 29; round += 1) await pingAt(round * 100);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(reads + 2);

      await pingAt(3_000);
      expect(adapter.getClusterNodes).toHaveBeenCalledTimes(reads + 3);
    });
  });
});
