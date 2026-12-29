jest.mock('../../database/adapters/unified.adapter');

import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import { ConnectionRegistry, ENV_DEFAULT_ID } from '../connection-registry.service';
import { UnifiedDatabaseAdapter } from '../../database/adapters/unified.adapter';
import { ExternalMetricsStore } from '../../external-metrics/external-metrics-store';

const MiB = 1024 * 1024;

function build(env: Record<string, unknown> = {}) {
  const storage = {
    saveConnection: jest.fn().mockResolvedValue(undefined),
    deleteConnection: jest.fn().mockResolvedValue(undefined),
    updateConnection: jest.fn().mockResolvedValue(undefined),
    getConnections: jest.fn().mockResolvedValue([]),
  };
  const tracker = {
    removeConnection: jest.fn(),
    resetConnection: jest.fn(),
    getCapabilities: jest.fn().mockReturnValue(null),
  };
  const config = { get: jest.fn((key: string) => env[key]) };
  const registry = new ConnectionRegistry(
    storage as never,
    config as never,
    tracker as never,
    {} as never,
    new ExternalMetricsStore(),
  );
  return { registry, storage };
}

type Internals = {
  configs: Map<string, DatabaseConnectionConfig>;
  connections: Map<string, unknown>;
};

function put(
  registry: ConnectionRegistry,
  config: Partial<DatabaseConnectionConfig> & { id: string },
  connected = true,
): void {
  const full: DatabaseConnectionConfig = {
    name: config.id,
    host: 'h',
    port: 1,
    isDefault: false,
    createdAt: 1,
    ...config,
  };
  const internals = registry as unknown as Internals;
  internals.configs.set(full.id, full);
  internals.connections.set(full.id, {
    isConnected: () => connected,
    disconnect: jest.fn().mockResolvedValue(undefined),
    getCapabilities: () => ({}),
  });
}

const member = (id: string, over: Partial<DatabaseConnectionConfig> = {}) => ({
  id,
  host: '10.0.0.2',
  port: 7002,
  membership: { seedId: 'seed', nodeId: id, origin: 'auto' as const, source: 'cluster' as const },
  ...over,
});

describe('ConnectionRegistry memory limit', () => {
  const savedHost = process.env.DB_HOST;

  afterEach(() => {
    if (savedHost === undefined) delete process.env.DB_HOST;
    else process.env.DB_HOST = savedHost;
    delete process.env.CLOUD_VALKEY_HOST;
    delete process.env.CLOUD_VALKEY_MEMORY_LIMIT_BYTES;
  });

  describe('setMemoryLimit', () => {
    it('stores the limit on the connection and lists it', async () => {
      const { registry, storage } = build();
      put(registry, { id: 'a' });

      await registry.setMemoryLimit('a', 768 * MiB);

      expect(storage.updateConnection).toHaveBeenCalledWith('a', { memoryLimitBytes: 768 * MiB });
      expect(registry.getConfig('a')?.memoryLimitBytes).toBe(768 * MiB);
      expect(registry.list().find((c) => c.id === 'a')?.memoryLimitBytes).toBe(768 * MiB);
    });

    it('clears the limit with null', async () => {
      const { registry, storage } = build();
      put(registry, { id: 'a', memoryLimitBytes: 768 * MiB });

      await registry.setMemoryLimit('a', null);

      expect(storage.updateConnection).toHaveBeenCalledWith('a', { memoryLimitBytes: undefined });
      expect(registry.getConfig('a')?.memoryLimitBytes).toBeUndefined();
      expect(registry.list().find((c) => c.id === 'a')).not.toHaveProperty('memoryLimitBytes');
    });

    it('keeps a member limit on the member, not on its seed', async () => {
      const { registry, storage } = build();
      put(registry, { id: 'seed' });
      put(registry, member('m1'));

      await registry.setMemoryLimit('m1', 512 * MiB);

      expect(storage.updateConnection).toHaveBeenCalledWith('m1', { memoryLimitBytes: 512 * MiB });
      expect(registry.getConfig('seed')?.memoryLimitBytes).toBeUndefined();
    });

    it.each([0, -5, 768, MiB - 1, 1.5, '805306368', {}, Number.MAX_SAFE_INTEGER])(
      'refuses %p',
      async (value) => {
        const { registry, storage } = build();
        put(registry, { id: 'a' });

        await expect(registry.setMemoryLimit('a', value)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(storage.updateConnection).not.toHaveBeenCalled();
      },
    );

    it('takes a limit of 1 MiB, the smallest', async () => {
      const { registry } = build();
      put(registry, { id: 'a' });

      await registry.setMemoryLimit('a', MiB);

      expect(registry.getConfig('a')?.memoryLimitBytes).toBe(MiB);
    });

    it('refuses a connection that is not there', async () => {
      const { registry } = build();

      await expect(registry.setMemoryLimit('gone', 768 * MiB)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('refuses an agent connection, which has no stored row to keep it in', async () => {
      const { registry, storage } = build();
      const adapter = { isConnected: () => true, getCapabilities: () => ({}) };
      await registry.registerAgentConnection('agent-1', 'Agent', adapter as never);

      await expect(registry.setMemoryLimit('agent-1', 768 * MiB)).rejects.toThrow(
        new BadRequestException('A memory limit cannot be stored for an agent connection'),
      );
      expect(storage.updateConnection).not.toHaveBeenCalled();
      expect(registry.knownMemoryLimit('agent-1', 'agent:0')).toBeNull();
    });

    it('leaves the limit as it was when storing it fails', async () => {
      const { registry, storage } = build();
      put(registry, { id: 'a', memoryLimitBytes: 256 * MiB });
      storage.updateConnection.mockRejectedValue(new Error('storage down'));

      await expect(registry.setMemoryLimit('a', 768 * MiB)).rejects.toThrow('storage down');
      expect(registry.getConfig('a')?.memoryLimitBytes).toBe(256 * MiB);
    });
  });

  describe('setMemoryLimit while something else changes the connection', () => {
    // Holds the write of the limit open until `stored()` is called.
    function slowStorage() {
      const built = build();
      let stored!: () => void;
      const gate = new Promise<void>((resolve) => {
        stored = resolve;
      });
      built.storage.updateConnection.mockImplementation(
        (_id: string, updates: Partial<DatabaseConnectionConfig>) =>
          'memoryLimitBytes' in updates ? gate : Promise.resolve(),
      );
      return { ...built, stored };
    }

    const flush = async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };

    const primary = {
      host: '10.0.0.2',
      port: 7002,
      nodeId: 'm1',
      source: 'cluster' as const,
      role: 'primary' as const,
    };

    it('waits for the lock of the seed, which a topology update of the member holds', async () => {
      const { registry, stored } = slowStorage();
      put(registry, { id: 'seed' });
      put(registry, member('m1'));

      const setting = registry.setMemoryLimit('m1', 512 * MiB);
      await flush();
      let refreshed = false;
      const refreshing = registry.withSeedLock('seed', async () => {
        await registry.refreshChild('m1', primary);
        refreshed = true;
      });
      await flush();

      expect(refreshed).toBe(false);

      stored();
      await Promise.all([setting, refreshing]);

      expect(registry.getConfig('m1')).toMatchObject({
        memoryLimitBytes: 512 * MiB,
        membership: { role: 'primary' },
      });
    });

    it('keeps what a reconnect changed while the limit was being stored', async () => {
      const { registry, stored } = slowStorage();
      put(registry, { id: 'a', credentialStatus: 'invalid', credentialError: 'WRONGPASS' });

      const setting = registry.setMemoryLimit('a', 512 * MiB);
      await flush();
      await registry.reconnect('a');
      stored();
      await setting;

      expect(registry.getConfig('a')).toMatchObject({
        memoryLimitBytes: 512 * MiB,
        credentialStatus: 'valid',
      });
    });

    it('is kept by a reconnect that was running when it was set', async () => {
      const { registry } = build();
      put(registry, { id: 'a' });
      let connected!: () => void;
      jest.mocked(UnifiedDatabaseAdapter.prototype.connect).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          connected = resolve;
        }),
      );

      const reconnecting = registry.reconnect('a');
      await flush();
      await registry.setMemoryLimit('a', 512 * MiB);
      connected();
      await reconnecting;

      expect(registry.getConfig('a')?.memoryLimitBytes).toBe(512 * MiB);
    });

    it('does not bring back a connection removed while the limit was being stored', async () => {
      const { registry, stored } = slowStorage();
      put(registry, { id: 'seed' });
      put(registry, member('m1'));

      const setting = registry.setMemoryLimit('m1', 512 * MiB);
      await flush();
      await registry.removeChild('m1');
      stored();
      await setting;

      expect(registry.getConfig('m1')).toBeNull();
      expect(registry.list({ includeRetired: true }).some((c) => c.id === 'm1')).toBe(false);
    });
  });

  describe('knownMemoryLimit', () => {
    const platform = (bytes: number | null) => ({ limitBytes: jest.fn().mockReturnValue(bytes) });

    it('is null when nothing gives a limit', () => {
      const { registry } = build();
      put(registry, { id: 'a' });

      expect(registry.knownMemoryLimit('a', 'h:1')).toBeNull();
      expect(registry.knownMemoryLimit('gone', 'h:1')).toBeNull();
    });

    it("takes the connection's own limit", () => {
      const { registry } = build();
      put(registry, { id: 'a', memoryLimitBytes: 768 * MiB });

      expect(registry.knownMemoryLimit('a', 'h:1')).toEqual({
        bytes: 768 * MiB,
        basis: 'explicit',
      });
    });

    it("gives a member its seed's limit, and its own once it has one", async () => {
      const { registry } = build();
      put(registry, { id: 'seed', memoryLimitBytes: 768 * MiB });
      put(registry, member('m1'));

      expect(registry.knownMemoryLimit('m1', '10.0.0.2:7002')).toEqual({
        bytes: 768 * MiB,
        basis: 'explicit',
      });

      await registry.setMemoryLimit('m1', 512 * MiB);

      expect(registry.knownMemoryLimit('m1', '10.0.0.2:7002')).toEqual({
        bytes: 512 * MiB,
        basis: 'explicit',
      });
      expect(registry.knownMemoryLimit('seed', 'h:1')).toEqual({
        bytes: 768 * MiB,
        basis: 'explicit',
      });
    });

    it("gives a node read through the seed the seed's limit", () => {
      const { registry } = build();
      put(registry, { id: 'seed', memoryLimitBytes: 768 * MiB });

      expect(registry.knownMemoryLimit('seed', '10.0.0.9:7009')).toEqual({
        bytes: 768 * MiB,
        basis: 'explicit',
      });
    });

    describe('for another node than the reading connection', () => {
      const explicit = (bytes: number) => ({ bytes, basis: 'explicit' });

      it("gives a node its own connection's limit when the seed reads it", () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(registry, member('m1', { memoryLimitBytes: 512 * MiB }), false);

        expect(registry.knownMemoryLimit('seed', '10.0.0.2:7002')).toEqual(explicit(512 * MiB));
      });

      it("gives an unregistered node the seed's limit, not that of the member reading it", () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(registry, member('m1', { memoryLimitBytes: 2048 * MiB }));

        expect(registry.knownMemoryLimit('m1', '10.0.0.9:7009')).toEqual(explicit(768 * MiB));
        expect(registry.knownMemoryLimit('m1', '10.0.0.2:7002')).toEqual(explicit(2048 * MiB));
      });

      it('gives it no limit when only the member reading it has one', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001 });
        put(registry, member('m1', { memoryLimitBytes: 2048 * MiB }));

        expect(registry.knownMemoryLimit('m1', '10.0.0.9:7009')).toBeNull();
      });

      it('finds the connection of a node by its cluster node id', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(
          registry,
          member('m1', { host: 'node-b.internal', port: 7002, memoryLimitBytes: 512 * MiB }),
        );

        expect(registry.knownMemoryLimit('seed', '10.0.0.2:7002')).toEqual(explicit(768 * MiB));
        expect(registry.knownMemoryLimit('seed', '10.0.0.2:7002', 'm1')).toEqual(
          explicit(512 * MiB),
        );
      });

      it('finds the connection of a node whatever the case of its host', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(
          registry,
          member('m1', { host: 'Node-B.internal', port: 7002, memoryLimitBytes: 512 * MiB }),
        );

        expect(registry.knownMemoryLimit('seed', 'node-b.INTERNAL:7002')).toEqual(
          explicit(512 * MiB),
        );
      });

      it("gives a registered node without a limit its seed's", () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(registry, member('m1', { memoryLimitBytes: 2048 * MiB }));
        put(registry, member('m2', { host: '10.0.0.3', port: 7003 }), false);

        expect(registry.knownMemoryLimit('m1', '10.0.0.3:7003')).toEqual(explicit(768 * MiB));
      });

      it("gives it its own seed's ahead of that of the connection reading it", () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(registry, member('m1'), false);
        put(registry, { id: 'other', host: '10.0.0.8', port: 7008, memoryLimitBytes: 4096 * MiB });

        expect(registry.knownMemoryLimit('other', '10.0.0.2:7002')).toEqual(explicit(768 * MiB));
      });

      it('finds a connection added by hand under a name by the node id it was seen with', () => {
        const { registry } = build();
        put(registry, { id: 'a', host: 'valkey-0.svc', port: 6379, memoryLimitBytes: 512 * MiB });
        put(registry, { id: 'b', host: 'valkey-1.svc', port: 6379, memoryLimitBytes: 2048 * MiB });
        registry.noteObservedNodeId('b', 'node-b');

        expect(registry.knownMemoryLimit('a', '10.0.0.3:6379', 'node-b')).toEqual(
          explicit(2048 * MiB),
        );
      });

      it('leaves out a connection through an SSH tunnel, whose address is in another network', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 4096 * MiB });
        put(registry, {
          id: 'tunnelled',
          host: '10.0.0.5',
          port: 6379,
          memoryLimitBytes: 256 * MiB,
          sshTunnel: { enabled: true, host: 'bastion', port: 22, username: 'u' } as never,
        });

        expect(registry.knownMemoryLimit('seed', '10.0.0.5:6379')).toEqual(explicit(4096 * MiB));
        expect(registry.knownMemoryLimit('tunnelled', '10.0.0.5:6379')).toEqual(
          explicit(256 * MiB),
        );
      });

      it('takes the limit of a connection added for the node by hand', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(registry, { id: 'byHand', host: '10.0.0.4', port: 7004, memoryLimitBytes: 512 * MiB });
        put(registry, { id: 'plain', host: '10.0.0.5', port: 7005 }, false);

        expect(registry.knownMemoryLimit('seed', '10.0.0.4:7004')).toEqual(explicit(512 * MiB));
        expect(registry.knownMemoryLimit('seed', '10.0.0.5:7005')).toEqual(explicit(768 * MiB));
      });

      it('leaves out a retired member', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001, memoryLimitBytes: 768 * MiB });
        put(
          registry,
          member('m1', {
            memoryLimitBytes: 512 * MiB,
            membership: {
              seedId: 'seed',
              nodeId: 'm1',
              origin: 'auto',
              source: 'cluster',
              retiredAt: 1,
            },
          }),
          false,
        );

        expect(registry.knownMemoryLimit('seed', '10.0.0.2:7002', 'm1')).toEqual(
          explicit(768 * MiB),
        );
      });

      it('asks the platform with the reading connection and the address of the node', () => {
        const { registry } = build();
        put(registry, { id: 'seed', host: '10.0.0.1', port: 7001 });
        put(registry, member('m1', { memoryLimitBytes: 2048 * MiB }));
        const source = platform(1024 * MiB);
        registry.registerMemoryLimitSource(source);

        expect(registry.knownMemoryLimit('m1', '10.0.0.9:7009')).toEqual({
          bytes: 1024 * MiB,
          basis: 'platform',
        });
        expect(source.limitBytes).toHaveBeenCalledWith('m1', '10.0.0.9:7009');
      });
    });

    it('takes a platform limit when the connection has none', () => {
      const { registry } = build();
      put(registry, { id: 'a' });
      const source = platform(1024 * MiB);
      registry.registerMemoryLimitSource(source);

      expect(registry.knownMemoryLimit('a', '10.0.0.1:6379')).toEqual({
        bytes: 1024 * MiB,
        basis: 'platform',
      });
      expect(source.limitBytes).toHaveBeenCalledWith('a', '10.0.0.1:6379');
    });

    it("takes the limit the connection's agent read from the node's pod", () => {
      const { registry } = build();
      const identity = {
        platform: 'openeverest' as const,
        cluster: 'main',
        namespace: 'db',
        instance: 'cache',
        node: 'cache-0',
      };
      put(registry, { id: 'a', agentIdentity: { ...identity, memoryLimitBytes: 768 * MiB } });
      put(registry, { id: 'b', agentIdentity: identity });
      put(registry, {
        id: 'c',
        memoryLimitBytes: 512 * MiB,
        agentIdentity: { ...identity, memoryLimitBytes: 768 * MiB },
      });

      expect(registry.knownMemoryLimit('a', 'h:1')).toEqual({
        bytes: 768 * MiB,
        basis: 'platform',
      });
      expect(registry.knownMemoryLimit('b', 'h:1')).toBeNull();
      expect(registry.knownMemoryLimit('c', 'h:1')).toEqual({
        bytes: 512 * MiB,
        basis: 'explicit',
      });
    });

    it("takes the connection's limit ahead of the platform's, also when it comes from the seed", () => {
      const { registry } = build();
      put(registry, { id: 'seed', memoryLimitBytes: 768 * MiB });
      put(registry, member('m1'));
      const source = platform(1024 * MiB);
      registry.registerMemoryLimitSource(source);

      expect(registry.knownMemoryLimit('seed', 'h:1')?.basis).toBe('explicit');
      expect(registry.knownMemoryLimit('m1', '10.0.0.2:7002')).toEqual({
        bytes: 768 * MiB,
        basis: 'explicit',
      });
      expect(source.limitBytes).not.toHaveBeenCalled();
    });

    it('drops a limit that is another container\'s, also from the list, until it changes', () => {
      const { registry } = build();
      put(registry, { id: 'a', host: 'Proxy.svc', port: 6379 });
      const source = platform(128 * MiB);
      registry.registerMemoryLimitSource(source);
      const listed = () => registry.list().find((c) => c.id === 'a')?.inheritedMemoryLimit;
      expect(listed()?.bytes).toBe(128 * MiB);

      registry.rejectPlatformMemoryLimit('a', 'proxy.svc:6379', 128 * MiB);
      expect(registry.knownMemoryLimit('a', 'Proxy.svc:6379')).toBeNull();
      expect(listed()).toBeUndefined();

      source.limitBytes.mockReturnValue(null);
      expect(listed()).toBeUndefined();
      source.limitBytes.mockReturnValue(128 * MiB);
      expect(listed()).toBeUndefined();

      source.limitBytes.mockReturnValue(1024 * MiB);
      expect(listed()?.bytes).toBe(1024 * MiB);
      source.limitBytes.mockReturnValue(128 * MiB);
      expect(listed()?.bytes).toBe(128 * MiB);
    });

    it('knows the limit of the instance BetterDB Cloud provisioned, and of no other', () => {
      process.env.CLOUD_VALKEY_HOST = 'vk1.valkey.example';
      process.env.CLOUD_VALKEY_MEMORY_LIMIT_BYTES = String(1536 * MiB);
      const { registry } = build();
      put(registry, { id: 'cloud', host: 'VK1.valkey.example', port: 6379 });
      put(registry, { id: 'own', host: 'redis.example', port: 6379 });

      expect(registry.knownMemoryLimit('cloud', 'VK1.valkey.example:6379')).toEqual({
        bytes: 1536 * MiB,
        basis: 'platform',
      });
      expect(registry.knownMemoryLimit('own', 'redis.example:6379')).toBeNull();

      delete process.env.CLOUD_VALKEY_HOST;
      expect(registry.knownMemoryLimit('cloud', 'VK1.valkey.example:6379')).toBeNull();
    });

    it('asks the platforms in the order added and skips one with no usable answer', () => {
      const { registry } = build();
      put(registry, { id: 'a' });
      registry.registerMemoryLimitSource(platform(null));
      registry.registerMemoryLimitSource(platform(0));
      registry.registerMemoryLimitSource(platform(768));
      registry.registerMemoryLimitSource(platform(2048 * MiB));
      registry.registerMemoryLimitSource(platform(4096 * MiB));

      expect(registry.knownMemoryLimit('a', 'h:1')).toEqual({
        bytes: 2048 * MiB,
        basis: 'platform',
      });
    });

    it('goes on without a platform that throws', () => {
      const { registry } = build();
      put(registry, { id: 'a' });
      registry.registerMemoryLimitSource({
        limitBytes: () => {
          throw new Error('no answer');
        },
      });
      registry.registerMemoryLimitSource(platform(2048 * MiB));

      expect(registry.knownMemoryLimit('a', 'h:1')?.bytes).toBe(2048 * MiB);
      expect(registry.list()).toHaveLength(1);
    });

    describe('DB_MEMORY_LIMIT_BYTES', () => {
      const env = { database: { memoryLimitBytes: 768 * MiB } };

      it('is the limit of the connection from the environment and of its members', () => {
        process.env.DB_HOST = 'valkey';
        const { registry } = build(env);
        put(registry, { id: ENV_DEFAULT_ID });
        put(
          registry,
          member('m1', {
            membership: { seedId: ENV_DEFAULT_ID, nodeId: 'm1', origin: 'auto', source: 'cluster' },
          }),
        );
        put(registry, { id: 'other' });

        expect(registry.knownMemoryLimit(ENV_DEFAULT_ID, 'h:1')).toEqual({
          bytes: 768 * MiB,
          basis: 'explicit',
        });
        expect(registry.knownMemoryLimit('m1', '10.0.0.2:7002')).toEqual({
          bytes: 768 * MiB,
          basis: 'explicit',
        });
        expect(registry.knownMemoryLimit('other', 'h:1')).toBeNull();
      });

      it('is the limit of a node a member of that connection reads', () => {
        process.env.DB_HOST = 'valkey';
        const { registry } = build(env);
        put(registry, { id: ENV_DEFAULT_ID, host: 'valkey', port: 6379 });
        put(
          registry,
          member('m1', {
            memoryLimitBytes: 2048 * MiB,
            membership: { seedId: ENV_DEFAULT_ID, nodeId: 'm1', origin: 'auto', source: 'cluster' },
          }),
        );

        expect(registry.knownMemoryLimit('m1', '10.0.0.9:7009')).toEqual({
          bytes: 768 * MiB,
          basis: 'explicit',
        });
      });

      it('is the limit of that node also when a connection with another limit reads it', () => {
        process.env.DB_HOST = 'valkey';
        const { registry } = build(env);
        put(registry, { id: ENV_DEFAULT_ID, host: '10.0.0.1', port: 6379 }, false);
        put(registry, { id: 'other', memoryLimitBytes: 4096 * MiB });

        expect(registry.knownMemoryLimit('other', '10.0.0.1:6379')?.bytes).toBe(768 * MiB);
      });

      it('gives way to a limit set on the connection', () => {
        process.env.DB_HOST = 'valkey';
        const { registry } = build(env);
        put(registry, { id: ENV_DEFAULT_ID, memoryLimitBytes: 512 * MiB });

        expect(registry.knownMemoryLimit(ENV_DEFAULT_ID, 'h:1')).toEqual({
          bytes: 512 * MiB,
          basis: 'explicit',
        });
      });

      it('is not used once DB_HOST is unset', () => {
        delete process.env.DB_HOST;
        const { registry } = build(env);
        put(registry, { id: ENV_DEFAULT_ID });

        expect(registry.knownMemoryLimit(ENV_DEFAULT_ID, 'h:1')).toBeNull();
      });
    });
  });

  describe('the limit listed for a connection with none of its own', () => {
    const listed = (registry: ConnectionRegistry, id: string) =>
      registry.list().find((c) => c.id === id);
    const env = { database: { memoryLimitBytes: 768 * MiB } };

    it("is its seed's", async () => {
      const { registry } = build();
      put(registry, { id: 'seed', memoryLimitBytes: 768 * MiB });
      put(registry, member('m1'));

      expect(listed(registry, 'm1')).toMatchObject({
        inheritedMemoryLimit: { bytes: 768 * MiB, source: 'seed' },
      });
      expect(listed(registry, 'm1')).not.toHaveProperty('memoryLimitBytes');
      expect(listed(registry, 'seed')).not.toHaveProperty('inheritedMemoryLimit');
    });

    it('is DB_MEMORY_LIMIT_BYTES for the connection from the environment and its members', () => {
      process.env.DB_HOST = 'valkey';
      const { registry } = build(env);
      put(registry, { id: ENV_DEFAULT_ID, host: 'valkey', port: 6379 });
      put(
        registry,
        member('m1', {
          membership: { seedId: ENV_DEFAULT_ID, nodeId: 'm1', origin: 'auto', source: 'cluster' },
        }),
      );
      put(registry, { id: 'other', host: 'other', port: 6379 });

      const fromEnv = { bytes: 768 * MiB, source: 'environment' };
      expect(listed(registry, ENV_DEFAULT_ID)?.inheritedMemoryLimit).toEqual(fromEnv);
      expect(listed(registry, 'm1')?.inheritedMemoryLimit).toEqual(fromEnv);
      expect(listed(registry, 'other')).not.toHaveProperty('inheritedMemoryLimit');
    });

    it('is what a platform reports for the address of the connection', () => {
      const { registry } = build();
      put(registry, { id: 'a', host: '10.0.0.1', port: 6379 });
      const source = { limitBytes: jest.fn().mockReturnValue(1024 * MiB) };
      registry.registerMemoryLimitSource(source);

      expect(listed(registry, 'a')?.inheritedMemoryLimit).toEqual({
        bytes: 1024 * MiB,
        source: 'platform',
      });
      expect(source.limitBytes).toHaveBeenCalledWith('a', '10.0.0.1:6379');
    });

    it('gives way to one set on the connection, and is back once that is cleared', async () => {
      process.env.DB_HOST = 'valkey';
      const { registry } = build(env);
      put(registry, { id: ENV_DEFAULT_ID, host: 'valkey', port: 6379 });

      await registry.setMemoryLimit(ENV_DEFAULT_ID, 512 * MiB);
      expect(listed(registry, ENV_DEFAULT_ID)?.memoryLimitBytes).toBe(512 * MiB);
      expect(listed(registry, ENV_DEFAULT_ID)).not.toHaveProperty('inheritedMemoryLimit');

      await registry.setMemoryLimit(ENV_DEFAULT_ID, null);
      expect(listed(registry, ENV_DEFAULT_ID)).not.toHaveProperty('memoryLimitBytes');
      expect(listed(registry, ENV_DEFAULT_ID)?.inheritedMemoryLimit).toEqual({
        bytes: 768 * MiB,
        source: 'environment',
      });
    });
  });
});
