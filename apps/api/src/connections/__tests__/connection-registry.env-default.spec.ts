jest.mock('../../database/adapters/unified.adapter');

import { Logger } from '@nestjs/common';
import {
  ConnectionRegistry,
  ENV_DEFAULT_RETRY_MAX_MS,
  ENV_DEFAULT_RETRY_MIN_MS,
} from '../connection-registry.service';
import { UnifiedDatabaseAdapter } from '../../database/adapters/unified.adapter';
import { ExternalMetricsStore } from '../../external-metrics/external-metrics-store';

function build(database: Record<string, unknown> = {}) {
  const storage = {
    saveConnection: jest.fn().mockResolvedValue(undefined),
    getConnections: jest.fn().mockResolvedValue([]),
    updateConnection: jest.fn().mockResolvedValue(undefined),
  };
  const tracker = { removeConnection: jest.fn(), resetConnection: jest.fn(), getCapabilities: jest.fn() };
  const config = {
    get: jest.fn((key: string) =>
      key === 'database'
        ? { host: process.env.DB_HOST || 'localhost', port: 6379, username: 'default', password: 'pw', ...database }
        : undefined,
    ),
  };
  const registry = new ConnectionRegistry(
    storage as never,
    config as never,
    tracker as never,
    {} as never,
    new ExternalMetricsStore(),
  );
  return { registry, storage };
}

const loadConnections = (registry: ConnectionRegistry) =>
  (registry as unknown as { loadConnections: () => Promise<void> }).loadConnections();

// An adapter whose connect() fails `failures` times, then succeeds.
function adapterFailing(failures: number) {
  let calls = 0;
  jest.mocked(UnifiedDatabaseAdapter).mockImplementation(
    () =>
      ({
        connect: jest.fn(() => (calls++ < failures ? Promise.reject(new Error('refused')) : Promise.resolve())),
        disconnect: jest.fn().mockResolvedValue(undefined),
        isConnected: jest.fn().mockReturnValue(true),
        getCapabilities: jest.fn().mockReturnValue({ dbType: 'valkey', version: '9.0.0' }),
      }) as never,
  );
}

// Run the pending retry timer and let the async attempt settle.
async function runRetry(ms: number) {
  await jest.advanceTimersByTimeAsync(ms);
}

describe('ConnectionRegistry env default connection', () => {
  const original = process.env.DB_HOST;

  beforeEach(() => {
    jest.mocked(UnifiedDatabaseAdapter).mockClear();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    if (original === undefined) delete process.env.DB_HOST;
    else process.env.DB_HOST = original;
    jest.restoreAllMocks();
  });

  it('waits for UI setup instead of connecting when DB_HOST is unset', async () => {
    delete process.env.DB_HOST;
    const { registry, storage } = build();
    await loadConnections(registry);
    expect(UnifiedDatabaseAdapter).not.toHaveBeenCalled();
    expect(storage.saveConnection).not.toHaveBeenCalled();
    expect(registry.getStartupConnectionErrors()).toEqual([]);
  });

  it('connects to a loopback DB_HOST the operator set', async () => {
    process.env.DB_HOST = 'localhost';
    jest
      .mocked(UnifiedDatabaseAdapter)
      .mockImplementation(() => ({ connect: jest.fn().mockRejectedValue(new Error('refused')) }) as never);
    const { registry } = build();
    await loadConnections(registry);
    expect(UnifiedDatabaseAdapter).toHaveBeenCalledWith(expect.objectContaining({ host: 'localhost' }));
    expect(registry.getStartupConnectionErrors()).toEqual([
      expect.objectContaining({ host: 'localhost', error: 'refused' }),
    ]);
    await registry.onModuleDestroy();
  });

  describe('retry after a failed boot connection', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      process.env.DB_HOST = 'valkey.internal';
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('keeps retrying with a doubling delay and connects once the database is up', async () => {
      adapterFailing(3);
      const { registry, storage } = build();
      await loadConnections(registry);
      expect(registry.getConfig()).toBeNull();

      await runRetry(ENV_DEFAULT_RETRY_MIN_MS); // 2nd attempt fails
      await runRetry(ENV_DEFAULT_RETRY_MIN_MS * 2); // 3rd attempt fails
      expect(storage.saveConnection).not.toHaveBeenCalled();
      await runRetry(ENV_DEFAULT_RETRY_MIN_MS * 4); // 4th attempt connects

      expect(storage.saveConnection).toHaveBeenCalledTimes(1);
      expect(registry.getDefaultId()).toBe('env-default');
      expect(registry.getStartupConnectionErrors()).toEqual([]);
      await registry.onModuleDestroy();
    });

    it('caps the delay between attempts', async () => {
      adapterFailing(Number.MAX_SAFE_INTEGER);
      const { registry } = build();
      await loadConnections(registry);
      for (let i = 0; i < 8; i++) {
        await runRetry(ENV_DEFAULT_RETRY_MAX_MS);
      }
      const attempts = jest.mocked(UnifiedDatabaseAdapter).mock.calls.length;
      await runRetry(ENV_DEFAULT_RETRY_MAX_MS);
      expect(jest.mocked(UnifiedDatabaseAdapter).mock.calls.length).toBe(attempts + 1);
      await registry.onModuleDestroy();
    });

    it('stops retrying on shutdown', async () => {
      adapterFailing(Number.MAX_SAFE_INTEGER);
      const { registry } = build();
      await loadConnections(registry);
      await registry.onModuleDestroy();
      const attempts = jest.mocked(UnifiedDatabaseAdapter).mock.calls.length;
      await runRetry(ENV_DEFAULT_RETRY_MAX_MS * 4);
      expect(jest.mocked(UnifiedDatabaseAdapter).mock.calls.length).toBe(attempts);
    });

    it('stops retrying when the same host and port were added as another connection', async () => {
      adapterFailing(1);
      const { registry, storage } = build();
      await loadConnections(registry);
      const id = await registry.addConnection({ name: 'From the UI', host: 'valkey.internal', port: 6379 });

      await runRetry(ENV_DEFAULT_RETRY_MAX_MS);
      expect(registry.getConfig('env-default')).toBeNull();
      expect(storage.saveConnection).toHaveBeenCalledTimes(1);
      expect(registry.getConfig(id)).not.toBeNull();
      await registry.onModuleDestroy();
    });

    it('does not take over a default the user chose while it was retrying', async () => {
      // Boot fails; the UI connection and the retry both connect.
      adapterFailing(1);
      const { registry } = build();
      await loadConnections(registry);
      const id = await registry.addConnection({ name: 'Other', host: 'other.internal', port: 6379, setAsDefault: true });

      await runRetry(ENV_DEFAULT_RETRY_MIN_MS);
      expect(registry.getConfig('env-default')).toEqual(expect.objectContaining({ isDefault: false }));
      expect(registry.getDefaultId()).toBe(id);
      await registry.onModuleDestroy();
    });
  });

  describe('data-node credentials from DB_NODE_USERNAME and DB_NODE_PASSWORD', () => {
    beforeEach(() => {
      process.env.DB_HOST = 'sentinel.internal';
    });

    it('stores them on the env default connection', async () => {
      adapterFailing(0);
      const { registry, storage } = build({ port: 26379, nodeUsername: '', nodePassword: 'node-pw' });
      await loadConnections(registry);
      expect(registry.getConfig('env-default')).toEqual(
        expect.objectContaining({ nodeUsername: '', nodePassword: 'node-pw' }),
      );
      expect(storage.saveConnection).toHaveBeenCalledWith(expect.objectContaining({ nodeUsername: '' }));
      await registry.onModuleDestroy();
    });

    const sync = (registry: ConnectionRegistry, config: Record<string, unknown>) =>
      (
        registry as unknown as { syncWithEnvironment: (c: unknown) => Promise<Record<string, unknown>> }
      ).syncWithEnvironment(config);

    it('updates a stored env default whose data-node credentials changed', async () => {
      const { registry, storage } = build({ port: 26379, nodeUsername: 'monitor', nodePassword: 'new' });
      const synced = await sync(registry, {
        id: 'env-default',
        name: 'Default',
        host: 'sentinel.internal',
        port: 26379,
        username: 'default',
        password: 'pw',
        nodeUsername: 'monitor',
        nodePassword: 'old',
      });
      expect(synced).toEqual(expect.objectContaining({ nodePassword: 'new', nodePasswordEncrypted: false }));
      expect(storage.saveConnection).toHaveBeenCalled();
    });

    it('logs auto-registered children in with them, not with the seed credentials', async () => {
      const { registry } = build({ port: 26379, nodeUsername: 'monitor', nodePassword: 'node-pw' });
      const child = {
        id: 'child-1',
        name: 'Default · valkey-0:6379',
        host: 'valkey-0',
        port: 6379,
        username: 'default',
        password: 'pw',
        membership: { seedId: 'env-default', origin: 'auto', nodeId: 'n1', source: 'sentinel' },
      };
      expect(await sync(registry, child)).toEqual(
        expect.objectContaining({ username: 'monitor', password: 'node-pw' }),
      );
    });

    it('leaves children on the seed credentials when they are unset', async () => {
      const { registry, storage } = build({ port: 26379 });
      const child = {
        id: 'child-1',
        name: 'Default · valkey-0:6379',
        host: 'valkey-0',
        port: 6379,
        username: 'default',
        password: 'pw',
        membership: { seedId: 'env-default', origin: 'auto', nodeId: 'n1', source: 'sentinel' },
      };
      expect(await sync(registry, child)).toBe(child);
      expect(storage.saveConnection).not.toHaveBeenCalled();
    });
  });
});
