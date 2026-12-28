jest.mock('../../apps/api/src/database/adapters/unified.adapter');

import { EventEmitter } from 'events';
import type { WebSocket } from 'ws';
import { AgentGateway, agentConnectionId, agentConnectionName, validateIdentity, MAX_CONNECTIONS_PER_TOKEN } from './agent-gateway';
import { ConnectionRegistry } from '../../apps/api/src/connections/connection-registry.service';
import { MEMORY_LIMIT_MAX_BYTES } from '../../apps/api/src/connections/memory-limit';
import { ExternalMetricsStore } from '../../apps/api/src/external-metrics/external-metrics-store';
import { DiscoveredInstancesStore } from '../../apps/api/src/external-metrics/discovered-instances.store';

const TOKEN_ID = 'tok-1';
const CONNECTION_ID = `agent-${TOKEN_ID}`;

const CHECK_MS = 5_000;

class FakeSocket extends EventEmitter {
  readyState = 1;
  terminated = false;
  sent: Array<{ type: string; ts?: number }> = [];
  closes: Array<{ code?: number; reason?: string }> = [];

  closesAfterPong = false;

  constructor(public answersPings: boolean) {
    super();
  }

  send(payload: string): void {
    const msg = JSON.parse(payload);
    this.sent.push(msg);
    if (msg.type === 'ping' && this.answersPings) {
      void Promise.resolve().then(() => {
        this.emit('message', Buffer.from(JSON.stringify({ type: 'pong', ts: msg.ts })));
        if (this.closesAfterPong) this.readyState = 2;
      });
    }
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = 2;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }

  drop(): void {
    this.readyState = 3;
    this.emit('close');
  }

  pings(): number {
    return this.sent.filter((m) => m.type === 'ping').length;
  }

  hello(): void {
    const hello = {
      type: 'agent_hello',
      version: '1.0.0',
      capabilities: [],
      valkey: { type: 'valkey', version: '8.0.0', tls: false, cluster: false },
    };
    this.emit('message', Buffer.from(JSON.stringify(hello)));
  }
}

function buildRegistry(): ConnectionRegistry {
  const storage = {
    saveConnection: jest.fn().mockResolvedValue(undefined),
    deleteConnection: jest.fn().mockResolvedValue(undefined),
    updateConnection: jest.fn().mockResolvedValue(undefined),
    getConnections: jest.fn().mockResolvedValue([]),
  };
  const tracker = {
    removeConnection: jest.fn(),
    getCapabilities: jest.fn().mockReturnValue(null),
  };
  return new ConnectionRegistry(
    storage as never,
    {} as never,
    tracker as never,
    {} as never,
    new ExternalMetricsStore(),
    undefined,
    new DiscoveredInstancesStore(true),
  );
}

function build() {
  const registry = buildRegistry();
  const gateway = new AgentGateway({} as never, registry);
  const connect = async (answersPings = false): Promise<FakeSocket> => {
    const socket = new FakeSocket(answersPings);
    (gateway as unknown as { onConnection: (ws: WebSocket, id: string, name: string) => void }).onConnection(
      socket as unknown as WebSocket,
      TOKEN_ID,
      'Agent',
    );
    socket.hello();
    await jest.advanceTimersByTimeAsync(0);
    return socket;
  };
  return { registry, gateway, connect };
}

describe('AgentGateway reconnects', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps the new connection registered and pinged when the old socket closes late', async () => {
    const { registry, gateway, connect } = build();
    const oldSocket = await connect();
    const newSocket = await connect();
    await jest.advanceTimersByTimeAsync(CHECK_MS);
    const adapter = registry.get(CONNECTION_ID);

    oldSocket.drop();
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(30_000);

    expect(registry.isRegisteredClient(CONNECTION_ID, adapter)).toBe(true);
    expect(adapter.isConnected()).toBe(true);
    expect(gateway.getConnectedAgents()).toHaveLength(1);
    expect(newSocket.pings()).toBe(1);
    expect(oldSocket.pings()).toBe(1);
  });

  it('replaces the old socket when it does not answer the check', async () => {
    const { registry, connect } = build();
    const oldSocket = await connect();
    const oldAdapter = registry.get(CONNECTION_ID);
    await connect();

    await jest.advanceTimersByTimeAsync(CHECK_MS - 1);
    expect(oldSocket.pings()).toBe(1);
    expect(oldSocket.terminated).toBe(false);
    expect(registry.isRegisteredClient(CONNECTION_ID, oldAdapter)).toBe(true);

    await jest.advanceTimersByTimeAsync(1);
    expect(oldSocket.closes).toHaveLength(1);
    expect(oldSocket.terminated).toBe(true);
    expect(registry.isRegisteredClient(CONNECTION_ID, oldAdapter)).toBe(false);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(oldSocket.pings()).toBe(1);
  });

  it('keeps a live agent and turns away a second one on the same token', async () => {
    const { registry, gateway, connect } = build();
    const oldSocket = await connect(true);
    const oldAdapter = registry.get(CONNECTION_ID);
    const newSocket = await connect(true);

    await jest.advanceTimersByTimeAsync(CHECK_MS);
    newSocket.drop();

    expect(newSocket.closes).toEqual([{ code: 4003, reason: expect.any(String) }]);
    expect(oldSocket.closes).toHaveLength(0);
    expect(oldSocket.terminated).toBe(false);
    expect(registry.isRegisteredClient(CONNECTION_ID, oldAdapter)).toBe(true);
    expect(oldAdapter.isConnected()).toBe(true);
    expect(gateway.getConnectedAgents()).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('replaces an agent that answers the check but is already closing', async () => {
    const { registry, gateway, connect } = build();
    const oldSocket = await connect(true);
    const oldAdapter = registry.get(CONNECTION_ID);
    oldSocket.closesAfterPong = true;
    const newSocket = await connect(true);

    await jest.advanceTimersByTimeAsync(0);
    oldSocket.drop();

    expect(newSocket.closes).toHaveLength(0);
    expect(oldSocket.terminated).toBe(true);
    expect(registry.isListed(CONNECTION_ID)).toBe(true);
    expect(registry.isRegisteredClient(CONNECTION_ID, oldAdapter)).toBe(false);
    expect(gateway.getConnectedAgents()).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('registers the new connection at once when the old socket closes during the check', async () => {
    const { registry, gateway, connect } = build();
    const oldSocket = await connect();
    const oldAdapter = registry.get(CONNECTION_ID);
    await connect();

    await jest.advanceTimersByTimeAsync(1_000);
    oldSocket.drop();
    await jest.advanceTimersByTimeAsync(0);

    expect(registry.isListed(CONNECTION_ID)).toBe(true);
    expect(registry.isRegisteredClient(CONNECTION_ID, oldAdapter)).toBe(false);
    expect(gateway.getConnectedAgents()).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('leaves the old connection alone when the new socket closes during the check', async () => {
    const { registry, gateway, connect } = build();
    await connect();
    const oldAdapter = registry.get(CONNECTION_ID);
    const newSocket = await connect();

    await jest.advanceTimersByTimeAsync(1_000);
    newSocket.drop();
    await jest.advanceTimersByTimeAsync(CHECK_MS);

    expect(registry.isRegisteredClient(CONNECTION_ID, oldAdapter)).toBe(true);
    expect(gateway.getConnectedAgents()).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('checks the newest agent when a third hello arrives during a check', async () => {
    const { registry, connect } = build();
    const oldSocket = await connect();
    const second = await connect(true);
    await jest.advanceTimersByTimeAsync(1_000);
    const third = await connect(true);

    await jest.advanceTimersByTimeAsync(CHECK_MS);

    expect(oldSocket.terminated).toBe(true);
    expect(second.closes).toHaveLength(0);
    expect(third.closes).toEqual([{ code: 4003, reason: expect.any(String) }]);
    expect(registry.isListed(CONNECTION_ID)).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
  });

  describe('when registering takes a while', () => {
    function slowRegistration(registry: ConnectionRegistry): void {
      const register = registry.registerAgentConnection.bind(registry);
      jest.spyOn(registry, 'registerAgentConnection').mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return register(...args);
      });
    }

    it('registers one of two newcomers that replace a silent agent and turns the other away', async () => {
      const { registry, gateway, connect } = build();
      await connect();
      slowRegistration(registry);
      const second = await connect(true);
      await jest.advanceTimersByTimeAsync(1_000);
      const third = await connect(true);

      await jest.advanceTimersByTimeAsync(20_000);

      expect(second.closes).toHaveLength(0);
      expect(third.closes).toEqual([{ code: 4003, reason: expect.any(String) }]);
      expect(gateway.getConnectedAgents()).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);
    });

    it('registers one of two agents that connect together and turns the other away', async () => {
      const { registry, gateway, connect } = build();
      slowRegistration(registry);
      const first = await connect(true);
      await jest.advanceTimersByTimeAsync(100);
      const second = await connect(true);

      await jest.advanceTimersByTimeAsync(20_000);

      expect(first.closes).toHaveLength(0);
      expect(second.closes).toEqual([{ code: 4003, reason: expect.any(String) }]);
      expect(gateway.getConnectedAgents()).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);
    });

    it('does not hold up the next newcomer when one closes during its check', async () => {
      const { registry, gateway, connect } = build();
      const oldSocket = await connect();
      slowRegistration(registry);
      const second = await connect(true);
      await jest.advanceTimersByTimeAsync(100);
      const third = await connect(true);
      await jest.advanceTimersByTimeAsync(900);
      second.drop();

      await jest.advanceTimersByTimeAsync(CHECK_MS + 2_000);

      expect(oldSocket.terminated).toBe(true);
      expect(third.closes).toHaveLength(0);
      expect(gateway.getConnectedAgents()).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);
    });

    it('skips a newcomer that closed while it waited its turn', async () => {
      const { registry, gateway, connect } = build();
      await connect();
      slowRegistration(registry);
      const second = await connect();
      await jest.advanceTimersByTimeAsync(100);
      const third = await connect();
      await jest.advanceTimersByTimeAsync(100);
      const fourth = await connect();
      await jest.advanceTimersByTimeAsync(100);
      third.drop();

      await jest.advanceTimersByTimeAsync(13_800);

      expect(second.terminated).toBe(true);
      expect(fourth.closes).toHaveLength(0);
      expect(gateway.getConnectedAgents()).toHaveLength(1);
    });
  });

  it('ignores a pong timeout from the old socket after a reconnect', async () => {
    const { registry, connect } = build();
    const oldSocket = await connect();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(oldSocket.pings()).toBe(1);
    expect(jest.getTimerCount()).toBe(2);

    const newSocket = await connect();
    await jest.advanceTimersByTimeAsync(CHECK_MS);
    const adapter = registry.get(CONNECTION_ID);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(10_000);
    oldSocket.drop();

    expect(oldSocket.closes.some((c) => c.reason === 'Pong timeout')).toBe(false);
    expect(newSocket.closes).toHaveLength(0);
    expect(registry.isRegisteredClient(CONNECTION_ID, adapter)).toBe(true);
  });

  it('drops the old connection when the new one fails to register', async () => {
    const { registry, gateway, connect } = build();
    await connect();
    jest.spyOn(registry, 'registerAgentConnection').mockRejectedValueOnce(new Error('boom'));

    const newSocket = await connect();
    await jest.advanceTimersByTimeAsync(CHECK_MS);
    newSocket.drop();

    expect(newSocket.closes).toEqual([{ code: 4002, reason: 'Registration failed' }]);
    expect(registry.isListed(CONNECTION_ID)).toBe(false);
    expect(gateway.getConnectedAgents()).toHaveLength(0);
  });

  it('still unregisters the agent when its current socket closes', async () => {
    const { registry, gateway, connect } = build();
    const socket = await connect();

    socket.drop();
    await jest.advanceTimersByTimeAsync(30_000);

    expect(registry.isListed(CONNECTION_ID)).toBe(false);
    expect(gateway.getConnectedAgents()).toHaveLength(0);
    expect(socket.pings()).toBe(0);
  });
});

describe('agentConnectionId', () => {
  const identity = {
    platform: 'openeverest' as const,
    clusterId: '7d2c1f0e-k8s-uid',
    cluster: 'main',
    namespace: 'databases',
    instance: 'orders-cache',
    node: '07c37dfeb235213a872192d90877d0cd55635b91',
    nodeName: 'valkey-orders-cache-0',
  };

  it('keeps the token-based id for single-target agents', () => {
    expect(agentConnectionId('tok-1', 'Agent')).toBe('agent-tok-1');
    expect(agentConnectionName('Agent')).toBe('Agent');
  });

  it('derives the same id for the same node across tokens of the same name (rotation)', () => {
    const a = agentConnectionId('tok-1', 'openeverest', identity);
    const b = agentConnectionId('tok-2', 'openeverest', { ...identity });
    expect(a).toBe(b);
    expect(a).toMatch(/^agent-openeverest-[0-9a-f]{16}$/);
  });

  it('scopes the id by token name, so a token under another name cannot take a node over', () => {
    expect(agentConnectionId('tok-1', 'openeverest', identity)).not.toBe(agentConnectionId('tok-1', 'other', identity));
  });

  it('gives every node, instance, namespace and cluster its own id', () => {
    const base = agentConnectionId('tok-1', 'openeverest', identity);
    expect(agentConnectionId('tok-1', 'openeverest', { ...identity, node: 'other-node' })).not.toBe(base);
    expect(agentConnectionId('tok-1', 'openeverest', { ...identity, instance: 'sessions' })).not.toBe(base);
    expect(agentConnectionId('tok-1', 'openeverest', { ...identity, namespace: 'staging' })).not.toBe(base);
    expect(agentConnectionId('tok-1', 'openeverest', { ...identity, clusterId: 'another-cluster' })).not.toBe(base);
  });

  it('ignores the readable node name and falls back to the cluster name without a cluster id', () => {
    expect(agentConnectionId('tok-1', 'openeverest', { ...identity, nodeName: 'renamed' })).toBe(agentConnectionId('tok-1', 'openeverest', identity));
    const { clusterId: _omit, ...unlabelled } = identity;
    expect(agentConnectionId('tok-1', 'openeverest', unlabelled)).not.toBe(agentConnectionId('tok-1', 'openeverest', identity));
    expect(agentConnectionId('tok-1', 'openeverest', unlabelled)).toBe(agentConnectionId('tok-9', 'openeverest', { ...unlabelled, cluster: 'main' }));
  });

  it('names the connection after the namespace, instance and node', () => {
    expect(agentConnectionName('Agent', identity)).toBe('databases/orders-cache/valkey-orders-cache-0');
    const { nodeName: _omit, ...unnamed } = identity;
    expect(agentConnectionName('Agent', unnamed)).toBe(`databases/orders-cache/${identity.node}`);
  });
});

describe('validateIdentity', () => {
  const valid = { platform: 'openeverest', cluster: 'main', namespace: 'db', instance: 'orders', node: 'abc123', nodeName: 'valkey-orders-0', clusterId: '9336879f-70a0-49ff-8b7d-c52428770aa1' };

  it('accepts a well-formed identity and keeps only the known fields', () => {
    expect(validateIdentity({ ...valid, extra: 'x' })).toEqual(valid);
    expect(validateIdentity({ platform: 'openeverest', cluster: 'main', namespace: 'db', instance: 'orders', node: '10.0.0.1:6379' }))
      .toEqual({ platform: 'openeverest', cluster: 'main', namespace: 'db', instance: 'orders', node: '10.0.0.1:6379' });
  });

  it('keeps a primary or replica role', () => {
    expect(validateIdentity({ ...valid, role: 'primary' })).toEqual({ ...valid, role: 'primary' });
    expect(validateIdentity({ ...valid, role: 'replica' })).toEqual({ ...valid, role: 'replica' });
  });

  it.each([
    ['an unknown role', 'leader'],
    ['a non-string role', 1],
    ['an empty role', ''],
  ])('drops %s without rejecting the identity', (_label, role) => {
    expect(validateIdentity({ ...valid, role })).toEqual(valid);
  });

  it('keeps a memory limit in whole bytes, up to the largest a connection may be given', () => {
    expect(validateIdentity({ ...valid, memoryLimitBytes: 805306368 })).toEqual({ ...valid, memoryLimitBytes: 805306368 });
    expect(validateIdentity({ ...valid, memoryLimitBytes: MEMORY_LIMIT_MAX_BYTES })).toEqual({ ...valid, memoryLimitBytes: MEMORY_LIMIT_MAX_BYTES });
  });

  it.each([
    ['zero', 0],
    ['a negative limit', -1],
    ['a fraction of a byte', 1.5],
    ['a limit past 64 TiB, which the registry would not use', MEMORY_LIMIT_MAX_BYTES + 1],
    ['a limit of 1 PiB', 2 ** 50],
    ['infinity', Infinity],
    ['not a number', NaN],
    ['a string', '805306368'],
    ['null', null],
  ])('drops a memory limit that is %s without rejecting the identity', (_label, memoryLimitBytes) => {
    expect(validateIdentity({ ...valid, memoryLimitBytes })).toEqual(valid);
  });

  it.each([
    ['not an object', 'openeverest'],
    ['unknown platform', { ...valid, platform: 'other' }],
    ['missing node', { ...valid, node: undefined }],
    ['missing instance', { ...valid, instance: '' }],
    ['non-string namespace', { ...valid, namespace: 42 }],
    ['uppercase namespace', { ...valid, namespace: 'DB' }],
    ['namespace with a slash', { ...valid, namespace: 'db/x' }],
    ['node with whitespace', { ...valid, node: 'a b' }],
    ['over-long instance', { ...valid, instance: 'a'.repeat(254) }],
    ['bad cluster id', { ...valid, clusterId: 'id with spaces' }],
    ['bad node name', { ...valid, nodeName: '<script>' }],
  ])('rejects %s', (_label, raw) => {
    expect(validateIdentity(raw)).toBeNull();
  });
});

describe('AgentGateway identified agents', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const identity = { platform: 'openeverest', cluster: 'main', namespace: 'db', instance: 'vk', node: 'n1', nodeName: 'vk-0' };

  function connectIdentified(gateway: AgentGateway, tokenId: string, node: string, extra: Record<string, unknown> = {}): FakeSocket {
    const socket = new FakeSocket(true);
    (gateway as unknown as { onConnection: (ws: WebSocket, id: string, name: string) => void }).onConnection(
      socket as unknown as WebSocket,
      tokenId,
      'OpenEverest',
    );
    socket.emit('message', Buffer.from(JSON.stringify({
      type: 'agent_hello',
      version: '1.0.0',
      capabilities: [],
      valkey: { type: 'valkey', version: '8.0.0', tls: true, cluster: true },
      identity: { ...identity, ...extra, node },
      readOnly: true,
    })));
    return socket;
  }

  it('registers each node under its identity-derived id, read-only, over one token', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    connectIdentified(gateway, TOKEN_ID, 'n1');
    connectIdentified(gateway, TOKEN_ID, 'n2');
    await jest.advanceTimersByTimeAsync(0);

    const ids = gateway.getConnectedAgents().map((a) => a.id).sort();
    expect(ids).toEqual([
      agentConnectionId(TOKEN_ID, 'OpenEverest', { ...identity, node: 'n1' } as never),
      agentConnectionId(TOKEN_ID, 'OpenEverest', { ...identity, node: 'n2' } as never),
    ].sort());
    expect(registry.isListed(`agent-${TOKEN_ID}`)).toBe(false);
    const listed = registry.list().filter((c) => ids.includes(c.id));
    expect(listed.map((c) => c.readOnly)).toEqual([true, true]);
    expect(listed.map((c) => c.name)).toEqual(['db/vk/vk-0', 'db/vk/vk-0']);
  });

  it('lists each node with its validated identity, and a plain agent without one', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    connectIdentified(gateway, TOKEN_ID, 'n1', { role: 'primary', extra: 'x' });
    const plain = new FakeSocket(true);
    (gateway as unknown as { onConnection: (ws: WebSocket, id: string, name: string) => void }).onConnection(
      plain as unknown as WebSocket, 'tok-plain', 'Agent',
    );
    plain.hello();
    await jest.advanceTimersByTimeAsync(0);

    const id = agentConnectionId(TOKEN_ID, 'OpenEverest', { ...identity, node: 'n1' } as never);
    const listed = registry.list();
    expect(listed.find((c) => c.id === id)?.agentIdentity).toEqual({ ...identity, node: 'n1', role: 'primary' });
    const plainEntry = listed.find((c) => c.id === 'agent-tok-plain');
    expect(plainEntry).toBeDefined();
    expect(plainEntry).not.toHaveProperty('agentIdentity');
  });

  it('replaces a node\'s listed role when it reconnects after a failover', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    const first = connectIdentified(gateway, TOKEN_ID, 'n1', { role: 'primary' });
    await jest.advanceTimersByTimeAsync(0);
    first.drop();
    connectIdentified(gateway, TOKEN_ID, 'n1', { role: 'replica' });
    await jest.advanceTimersByTimeAsync(0);

    const id = agentConnectionId(TOKEN_ID, 'OpenEverest', { ...identity, node: 'n1' } as never);
    const listed = registry.list().filter((c) => c.id === id);
    expect(listed).toHaveLength(1);
    expect(listed[0].agentIdentity?.role).toBe('replica');
  });

  describe('with the memory limit of the node\'s pod in the hello', () => {
    const MiB = 2 ** 20;
    const id = agentConnectionId(TOKEN_ID, 'OpenEverest', { ...identity, node: 'n1' } as never);

    it('gives the connection that limit, as the platform\'s', async () => {
      const registry = buildRegistry();
      const gateway = new AgentGateway({} as never, registry);
      connectIdentified(gateway, TOKEN_ID, 'n1', { memoryLimitBytes: 768 * MiB });
      await jest.advanceTimersByTimeAsync(0);

      expect(registry.knownMemoryLimit(id, 'agent:0')).toEqual({ bytes: 768 * MiB, basis: 'platform' });
      expect(registry.list().find((c) => c.id === id)?.agentIdentity?.memoryLimitBytes).toBe(768 * MiB);
    });

    it('replaces it when the node reconnects with another, and clears it when it reconnects with none', async () => {
      const registry = buildRegistry();
      const gateway = new AgentGateway({} as never, registry);
      const first = connectIdentified(gateway, TOKEN_ID, 'n1', { memoryLimitBytes: 768 * MiB });
      await jest.advanceTimersByTimeAsync(0);

      first.drop();
      const resized = connectIdentified(gateway, TOKEN_ID, 'n1', { memoryLimitBytes: 1024 * MiB });
      await jest.advanceTimersByTimeAsync(0);
      expect(registry.knownMemoryLimit(id, 'agent:0')).toEqual({ bytes: 1024 * MiB, basis: 'platform' });

      resized.drop();
      connectIdentified(gateway, TOKEN_ID, 'n1');
      await jest.advanceTimersByTimeAsync(0);
      expect(registry.isListed(id)).toBe(true);
      expect(registry.knownMemoryLimit(id, 'agent:0')).toBeNull();
    });

    it('keeps no limit the registry would not use', async () => {
      const registry = buildRegistry();
      const gateway = new AgentGateway({} as never, registry);
      connectIdentified(gateway, TOKEN_ID, 'n1', { memoryLimitBytes: 2 ** 49 });
      await jest.advanceTimersByTimeAsync(0);

      expect(registry.list().find((c) => c.id === id)?.agentIdentity).toEqual({ ...identity, node: 'n1' });
      expect(registry.knownMemoryLimit(id, 'agent:0')).toBeNull();
    });
  });

  it('closes an agent whose identity is malformed before registering anything', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    const socket = new FakeSocket(true);
    (gateway as unknown as { onConnection: (ws: WebSocket, id: string, name: string) => void }).onConnection(
      socket as unknown as WebSocket, TOKEN_ID, 'OpenEverest',
    );
    socket.emit('message', Buffer.from(JSON.stringify({
      type: 'agent_hello', version: '1.0.0', capabilities: [],
      valkey: { type: 'valkey', version: '8.0.0', tls: true, cluster: true },
      identity: { platform: 'evil', cluster: 'main', namespace: 'db', instance: 'vk', node: 'n1' },
    })));
    await jest.advanceTimersByTimeAsync(0);

    expect(socket.closes).toEqual([{ code: 4004, reason: 'Invalid identity' }]);
    expect(gateway.getConnectedAgents()).toHaveLength(0);
    expect(registry.list()).toHaveLength(0);
  });

  it('caps identified connections per token, counting hellos whose registration is still pending', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    // All at once, before any registration settles: the cap must hold anyway.
    const sockets = Array.from({ length: MAX_CONNECTIONS_PER_TOKEN + 3 }, (_, i) => connectIdentified(gateway, TOKEN_ID, `n${i}`));
    const otherToken = connectIdentified(gateway, 'tok-other', 'other-n0');
    await jest.advanceTimersByTimeAsync(0);

    const refused = sockets.filter((s) => s.closes.some((c) => c.code === 4005));
    expect(refused).toHaveLength(3);
    expect(otherToken.closes).toHaveLength(0);
    expect(gateway.getConnectedAgents()).toHaveLength(MAX_CONNECTIONS_PER_TOKEN + 1);
  });

  it('lets a node reconnect at the cap, since it replaces its own entry', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    const first = Array.from({ length: MAX_CONNECTIONS_PER_TOKEN }, (_, i) => connectIdentified(gateway, TOKEN_ID, `n${i}`));
    await jest.advanceTimersByTimeAsync(0);
    expect(gateway.getConnectedAgents()).toHaveLength(MAX_CONNECTIONS_PER_TOKEN);

    // n0's socket went silent; its replacement must not be turned away as a 513th.
    first[0].answersPings = false;
    const again = connectIdentified(gateway, TOKEN_ID, 'n0');
    await jest.advanceTimersByTimeAsync(CHECK_MS);

    expect(again.closes).toHaveLength(0);
    expect(first[0].terminated).toBe(true);
    expect(gateway.getConnectedAgents()).toHaveLength(MAX_CONNECTIONS_PER_TOKEN);
  });

  it('frees a reserved slot when the socket closes before registration finishes', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    const sockets = Array.from({ length: MAX_CONNECTIONS_PER_TOKEN }, (_, i) => connectIdentified(gateway, TOKEN_ID, `n${i}`));
    // Drop one before its registration settled.
    sockets[0].drop();
    await jest.advanceTimersByTimeAsync(0);

    const next = connectIdentified(gateway, TOKEN_ID, 'late');
    await jest.advanceTimersByTimeAsync(0);

    expect(next.closes).toHaveLength(0);
    expect(gateway.getConnectedAgents()).toHaveLength(MAX_CONNECTIONS_PER_TOKEN);
  });

  it('welcomes a registered agent, saying whether its identity was understood', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    const identified = connectIdentified(gateway, TOKEN_ID, 'n1');
    const plain = new FakeSocket(true);
    (gateway as unknown as { onConnection: (ws: WebSocket, id: string, name: string) => void }).onConnection(
      plain as unknown as WebSocket, 'tok-plain', 'Agent',
    );
    plain.hello();
    await jest.advanceTimersByTimeAsync(0);

    const welcome = (socket: FakeSocket) => socket.sent.find((m) => m.type === 'welcome') as unknown as { identity: boolean; readOnly: boolean; serverVersion: string };
    expect(welcome(identified)).toMatchObject({ identity: true, readOnly: true });
    expect(welcome(plain)).toMatchObject({ identity: false, readOnly: false });
    expect(typeof welcome(plain).serverVersion).toBe('string');
  });

  it('lets a restarted agent on a new token of the same name take over the same node id', async () => {
    const registry = buildRegistry();
    const gateway = new AgentGateway({} as never, registry);
    const first = connectIdentified(gateway, 'tok-a', 'n1');
    await jest.advanceTimersByTimeAsync(0);
    const id = gateway.getConnectedAgents()[0].id;
    first.drop();

    connectIdentified(gateway, 'tok-b', 'n1');
    await jest.advanceTimersByTimeAsync(0);

    expect(gateway.getConnectedAgents().map((a) => a.id)).toEqual([id]);
    expect(registry.isListed(id)).toBe(true);
  });
});
