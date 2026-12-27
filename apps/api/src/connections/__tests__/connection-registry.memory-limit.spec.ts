jest.mock('../../database/adapters/unified.adapter');

import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import { ConnectionRegistry, ENV_DEFAULT_ID } from '../connection-registry.service';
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
    isConnected: () => true,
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

    it.each([0, -5, 1.5, '805306368', {}, Number.MAX_SAFE_INTEGER])('refuses %p', async (value) => {
      const { registry, storage } = build();
      put(registry, { id: 'a' });

      await expect(registry.setMemoryLimit('a', value)).rejects.toBeInstanceOf(BadRequestException);
      expect(storage.updateConnection).not.toHaveBeenCalled();
    });

    it('refuses a connection that is not there', async () => {
      const { registry } = build();

      await expect(registry.setMemoryLimit('gone', 768 * MiB)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('leaves the limit as it was when storing it fails', async () => {
      const { registry, storage } = build();
      put(registry, { id: 'a', memoryLimitBytes: 256 * MiB });
      storage.updateConnection.mockRejectedValue(new Error('storage down'));

      await expect(registry.setMemoryLimit('a', 768 * MiB)).rejects.toThrow('storage down');
      expect(registry.getConfig('a')?.memoryLimitBytes).toBe(256 * MiB);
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

    it('asks the platforms in the order added and skips one with no usable answer', () => {
      const { registry } = build();
      put(registry, { id: 'a' });
      registry.registerMemoryLimitSource(platform(null));
      registry.registerMemoryLimitSource(platform(0));
      registry.registerMemoryLimitSource(platform(2048 * MiB));
      registry.registerMemoryLimitSource(platform(4096 * MiB));

      expect(registry.knownMemoryLimit('a', 'h:1')).toEqual({
        bytes: 2048 * MiB,
        basis: 'platform',
      });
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
});
