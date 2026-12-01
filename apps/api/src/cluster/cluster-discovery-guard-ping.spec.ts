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

describe('ClusterDiscoveryService PING clients of the placement guard', () => {
  const NODE_ID = 'guarded-node';
  let server: Server;
  let sockets: Socket[];
  let closes: { count: number };
  let silent: boolean;
  let service: ClusterDiscoveryService;

  beforeEach(async () => {
    sockets = [];
    const counted = { count: 0 };
    closes = counted;
    silent = false;
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        counted.count += 1;
      });
      socket.on('data', (chunk) => {
        for (const command of commandsIn(chunk)) {
          const name = nameOf(command);
          if (name === 'PING') {
            if (!silent) socket.write('+PONG\r\n');
          } else if (name === 'INFO') {
            socket.write(bulk('# Persistence\r\nloading:0\r\n'));
          } else {
            socket.write('+OK\r\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const adapter = {
      getClusterNodes: jest.fn().mockResolvedValue([
        {
          id: NODE_ID,
          address: `127.0.0.1:${port}`,
          flags: ['master'],
          master: '-',
          pingSent: 0,
          pongReceived: 1,
          configEpoch: 1,
          linkState: 'connected',
          slots: [[0, 16383]],
        },
      ]),
      getClusterShards: jest.fn().mockResolvedValue([]),
      getClient: jest.fn().mockReturnValue({ options: { username: '', password: '' } }),
    };
    const registry = {
      get: jest.fn().mockReturnValue(adapter),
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

  it('times a PING on a client of its own and leaves the shared client open when it times out', async () => {
    const shared = await service.getNodeConnection(NODE_ID, 'seed');
    const dialed = sockets.length;

    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(dialed + 1);
    silent = true;
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 100)).toBeNull();
    silent = false;

    expect(shared.status).toBe('ready');
    expect(await shared.ping()).toBe('PONG');
    expect(await service.pingNodeAlone(NODE_ID, 'seed', 500)).toEqual(expect.any(Number));
    expect(sockets).toHaveLength(dialed + 2);
  });

  it('keeps one PING client per node and closes it once the guard stops watching the node', async () => {
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    expect(sockets).toHaveLength(1);

    service.keepPingClients([{ connectionId: 'seed', nodeId: NODE_ID }]);
    await wait(50);
    expect(closes.count).toBe(0);

    service.keepPingClients([]);
    await wait(50);
    expect(closes.count).toBe(1);
    await service.pingNodeAlone(NODE_ID, 'seed', 500);
    expect(sockets).toHaveLength(2);
  });

  it('answers null for a node that is not in the cluster', async () => {
    expect(await service.pingNodeAlone('missing', 'seed', 500)).toBeNull();
    expect(sockets).toHaveLength(0);
  });
});
