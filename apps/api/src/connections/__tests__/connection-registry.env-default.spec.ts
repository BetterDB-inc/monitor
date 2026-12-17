jest.mock('../../database/adapters/unified.adapter');

import { Logger } from '@nestjs/common';
import { ConnectionRegistry } from '../connection-registry.service';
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
  jest.mocked(UnifiedDatabaseAdapter).mockImplementation(() => {
    let connected = false;
    return {
      connect: jest.fn(() => {
        if (calls++ < failures) return Promise.reject(new Error('refused'));
        connected = true;
        return Promise.resolve();
      }),
      disconnect: jest.fn().mockResolvedValue(undefined),
      isConnected: jest.fn(() => connected),
      getCapabilities: jest.fn().mockReturnValue({ dbType: 'valkey', version: '9.0.0' }),
    } as never;
  });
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
      .mockImplementation(
        () =>
          ({
            connect: jest.fn().mockRejectedValue(new Error('refused')),
            disconnect: jest.fn().mockResolvedValue(undefined),
            isConnected: jest.fn().mockReturnValue(false),
          }) as never,
      );
    const { registry } = build();
    await loadConnections(registry);
    expect(UnifiedDatabaseAdapter).toHaveBeenCalledWith(expect.objectContaining({ host: 'localhost' }));
    expect(registry.getStartupConnectionErrors()).toEqual([
      expect.objectContaining({ host: 'localhost', error: 'refused' }),
    ]);
    await registry.onModuleDestroy();
  });

  describe('a DB_HOST that cannot be reached at the first start', () => {
    beforeEach(() => {
      process.env.DB_HOST = 'valkey.internal';
    });

    it('is stored and registered anyway, as the default, for the health checks to reconnect', async () => {
      adapterFailing(1);
      const { registry, storage } = build();
      await loadConnections(registry);

      expect(storage.saveConnection).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'env-default', host: 'valkey.internal', isDefault: true }),
      );
      expect(registry.getConfig('env-default')).toEqual(
        expect.objectContaining({ credentialStatus: 'unknown' }),
      );
      expect(registry.getDefaultId()).toBe('env-default');
      expect(registry.getStartupConnectionErrors()).toEqual([
        expect.objectContaining({ name: 'Default', host: 'valkey.internal', error: 'refused' }),
      ]);
      // The adapter that failed is the one the health checks reconnect.
      const adapters = jest.mocked(UnifiedDatabaseAdapter).mock.results.map((each) => each.value);
      expect(adapters).toHaveLength(1);
      expect(registry.get('env-default')).toBe(adapters[0]);
      await registry.onModuleDestroy();
    });

    it('stores nothing when the credentials are refused', async () => {
      jest.mocked(UnifiedDatabaseAdapter).mockImplementation(
        () =>
          ({
            connect: jest.fn().mockRejectedValue(new Error('WRONGPASS invalid username-password pair')),
            disconnect: jest.fn().mockResolvedValue(undefined),
            isConnected: jest.fn().mockReturnValue(false),
          }) as never,
      );
      const { registry, storage } = build();
      await loadConnections(registry);
      expect(storage.saveConnection).not.toHaveBeenCalled();
      expect(registry.getConfig('env-default')).toBeNull();
      expect(registry.getStartupConnectionErrors()).toEqual([
        expect.objectContaining({ error: 'WRONGPASS invalid username-password pair' }),
      ]);
    });

    it('can be removed once DB_HOST is unset, as when it was mistyped', async () => {
      adapterFailing(1);
      const { registry, storage } = build();
      (storage as unknown as { deleteConnection: jest.Mock }).deleteConnection = jest.fn().mockResolvedValue(undefined);
      await loadConnections(registry);
      await expect(registry.removeConnection('env-default')).rejects.toThrow('while DB_HOST is set');
      delete process.env.DB_HOST;
      await registry.removeConnection('env-default');
      expect(registry.getConfig('env-default')).toBeNull();
      await registry.onModuleDestroy();
    });
    it('stores nothing when the settings cannot work', async () => {
      adapterFailing(0);
      const { registry, storage } = build({ authMode: 'certificate', tls: false });
      await loadConnections(registry);
      expect(UnifiedDatabaseAdapter).not.toHaveBeenCalled();
      expect(storage.saveConnection).not.toHaveBeenCalled();
      expect(registry.getConfig('env-default')).toBeNull();
      expect(registry.getStartupConnectionErrors()).toHaveLength(1);
    });

    it('keeps its row when other connections are added, so a restart still loads it', async () => {
      adapterFailing(1);
      const { registry, storage } = build();
      const deleteConnection = jest.fn().mockResolvedValue(undefined);
      (storage as unknown as { deleteConnection: jest.Mock }).deleteConnection = deleteConnection;
      await loadConnections(registry);
      storage.saveConnection.mockClear();
      const other = await registry.addConnection({ name: 'Other', host: 'other.internal', port: 6379 });
      // Adding another connection stores only that one and leaves the environment's row alone.
      expect(storage.saveConnection.mock.calls.map(([config]) => config.id)).toEqual([other]);
      expect(deleteConnection).not.toHaveBeenCalled();
      expect(registry.getConfig('env-default')).not.toBeNull();
      expect(registry.getDefaultId()).toBe('env-default');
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

    it('never sends the Sentinel credentials for a field left unset on a UI connection', () => {
      const { registry } = build();
      (registry as unknown as { configs: Map<string, unknown> }).configs.set('ui-sentinel', {
        id: 'ui-sentinel',
        name: 'Sentinel',
        host: 'sentinel.internal',
        port: 26379,
        username: 'sentinel-mon',
        password: 's-pw',
        nodePassword: 'data-pw',
      });
      expect(registry.sentinelDataNodeCredentials('ui-sentinel')).toEqual({
        username: undefined,
        password: 'data-pw',
      });
    });

    it('sends only the data-node credentials to the data nodes, never the seed ones', async () => {
      adapterFailing(0);
      const { registry } = build({ port: 26379, username: 'app', password: 's3cret', nodeUsername: 'app', nodePassword: 'node-pw' });
      await loadConnections(registry);
      expect(registry.sentinelDataNodeCredentials('env-default')).toEqual({ username: 'app', password: 'node-pw' });
      await registry.onModuleDestroy();
    });
    it('does not store the node password in plaintext when the stored one cannot be decrypted', async () => {
      const { registry, storage } = build({ port: 26379, password: '', nodePassword: 'node-pw' });
      const synced = await sync(registry, {
        id: 'env-default',
        name: 'Default',
        host: 'sentinel.internal',
        port: 26379,
        username: 'default',
        password: '',
        nodePassword: 'ciphertext',
        nodePasswordEncrypted: true,
      });
      expect(synced).toEqual(expect.objectContaining({ nodePassword: 'node-pw' }));
      expect(storage.saveConnection).not.toHaveBeenCalled();
    });

    it('does not rewrite a stored default whose empty data-node credentials match', async () => {
      const { registry, storage } = build({ port: 26379, nodeUsername: '', nodePassword: '' });
      const stored = {
        id: 'env-default',
        name: 'Default',
        host: 'sentinel.internal',
        port: 26379,
        username: 'default',
        password: 'pw',
        nodeUsername: '',
        nodePassword: '',
      };
      expect(await sync(registry, stored)).toBe(stored);
      expect(storage.saveConnection).not.toHaveBeenCalled();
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
