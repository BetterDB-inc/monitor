jest.mock('../../database/adapters/unified.adapter');

import { BadRequestException, Logger } from '@nestjs/common';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import { CHILD_CONNECT_TIMEOUT_MS, ConnectionRegistry } from '../connection-registry.service';
import { UnifiedDatabaseAdapter } from '../../database/adapters/unified.adapter';
import { ExternalMetricsStore } from '../../external-metrics/external-metrics-store';
import { collectionAmong } from '../../cluster/node-collection';

function build(env: Record<string, string> = {}) {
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
  const registry = new ConnectionRegistry(storage as never, config as never, tracker as never, {} as never, new ExternalMetricsStore());
  return { registry, storage };
}

type Internals = {
  configs: Map<string, DatabaseConnectionConfig>;
  connections: Map<string, unknown>;
  defaultId: string | null;
  loadConnections: () => Promise<void>;
};

function put(registry: ConnectionRegistry, config: Partial<DatabaseConnectionConfig> & { id: string }): void {
  const full: DatabaseConnectionConfig = { name: config.id, host: 'h', port: 1, isDefault: false, createdAt: 1, ...config };
  const internals = registry as unknown as Internals;
  internals.configs.set(full.id, full);
  internals.connections.set(full.id, { isConnected: () => true, disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) });
}

const seed = { id: 'seed', name: 'prod', host: 'seed.local', port: 7001, username: 'u', password: 'p', tls: true };

describe('ConnectionRegistry membership', () => {
  beforeEach(() => jest.mocked(UnifiedDatabaseAdapter).mockClear());

  it('adds a managed child that inherits seed credentials and TLS', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' });
    const child = registry.getConfig(id)!;
    expect(child).toMatchObject({
      name: 'prod · 10.0.0.2:7002',
      host: '10.0.0.2',
      port: 7002,
      username: 'u',
      password: 'p',
      tls: true,
      connectionType: 'direct',
      isDefault: false,
      membership: { seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' },
    });
    expect(storage.saveConnection).toHaveBeenCalledWith(expect.objectContaining({ id, membership: child.membership }));
  });

  it('keeps an unreachable managed child with a failed credential status', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
      () => ({ connect: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) }) as never,
    );
    const id = await registry.addManagedChild('seed', { host: '10.0.0.9', port: 7009, nodeId: 'n9', source: 'cluster' });
    expect(registry.getConfig(id)?.credentialStatus).toBe('unknown');
    expect(storage.saveConnection).toHaveBeenCalled();
  });

  it('bounds a managed child connect whose connect and disconnect never complete', async () => {
    jest.useFakeTimers();
    try {
      const { registry, storage } = build();
      put(registry, seed);
      const disconnect = jest.fn(() => new Promise(() => undefined));
      jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
        () => ({ connect: jest.fn(() => new Promise(() => undefined)), disconnect }) as never,
      );
      const pending = registry.addManagedChild('seed', { host: '10.0.0.9', port: 7009, nodeId: 'n9', source: 'cluster' });
      await jest.advanceTimersByTimeAsync(CHILD_CONNECT_TIMEOUT_MS);
      const id = await pending;
      expect(disconnect).toHaveBeenCalled();
      expect(registry.getConfig(id)?.credentialStatus).toBe('unknown');
      expect(storage.saveConnection).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds retirement when the child disconnect never completes', async () => {
    jest.useFakeTimers();
    try {
      const { registry } = build();
      put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
      (registry as unknown as Internals).connections.set('auto', { disconnect: jest.fn(() => new Promise(() => undefined)) });
      const pending = registry.retireChild('auto');
      await jest.advanceTimersByTimeAsync(CHILD_CONNECT_TIMEOUT_MS);
      await pending;
      expect(registry.getConfig('auto')?.membership?.retiredAt).toEqual(expect.any(Number));
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds the startup connect of a managed child that never answers', async () => {
    jest.useFakeTimers();
    try {
      const { registry, storage } = build();
      storage.getConnections.mockResolvedValue([
        { id: 'auto', name: 'auto', host: 'h', port: 1, isDefault: false, createdAt: 1, membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } },
      ]);
      jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
        () => ({ connect: jest.fn(() => new Promise(() => undefined)), disconnect: jest.fn().mockResolvedValue(undefined) }) as never,
      );
      const pending = (registry as unknown as Internals).loadConnections();
      await jest.advanceTimersByTimeAsync(CHILD_CONNECT_TIMEOUT_MS);
      await pending;
      expect(registry.getConfig('auto')?.credentialStatus).toBe('unknown');
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds a manual reconnect of a member that never answers', async () => {
    jest.useFakeTimers();
    try {
      const { registry } = build();
      put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
      const disconnect = jest.fn().mockResolvedValue(undefined);
      jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
        () => ({ connect: jest.fn(() => new Promise(() => undefined)), disconnect }) as never,
      );
      const pending = registry.reconnect('auto');
      const outcome = expect(pending).rejects.toThrow(/timed out/);
      await jest.advanceTimersByTimeAsync(CHILD_CONNECT_TIMEOUT_MS);
      await outcome;
      expect(disconnect).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds a reactivation connect that never completes', async () => {
    jest.useFakeTimers();
    try {
      const { registry } = build();
      put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'old', origin: 'auto', source: 'cluster', retiredAt: 5 } });
      const disconnect = jest.fn().mockResolvedValue(undefined);
      jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
        () => ({ connect: jest.fn(() => new Promise(() => undefined)), disconnect }) as never,
      );
      const pending = registry.reactivateChild('auto', { host: '10.0.0.2', port: 7002, nodeId: 'new', source: 'cluster' });
      await jest.advanceTimersByTimeAsync(CHILD_CONNECT_TIMEOUT_MS);
      await pending;
      expect(disconnect).toHaveBeenCalled();
      expect(registry.getConfig('auto')?.membership).toEqual({ seedId: 'seed', nodeId: 'new', origin: 'auto', source: 'cluster' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('disconnects and forgets a managed child when persisting it fails', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    const disconnect = jest.fn().mockResolvedValue(undefined);
    jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
      () => ({ connect: jest.fn().mockResolvedValue(undefined), disconnect }) as never,
    );
    storage.saveConnection.mockRejectedValueOnce(new Error('disk full'));
    await expect(registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' })).rejects.toThrow('disk full');
    expect(disconnect).toHaveBeenCalled();
    expect(registry.listMembers('seed')).toEqual([]);
    expect((registry as unknown as Internals).connections.size).toBe(1);
  });

  it('stamps sentinel group and role on an auto child', async () => {
    const { registry } = build();
    put(registry, seed);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.5', port: 6379, nodeId: 'r1', source: 'sentinel', group: 'mymaster', role: 'replica' });
    expect(registry.getConfig(id)?.membership).toEqual({ seedId: 'seed', nodeId: 'r1', origin: 'auto', source: 'sentinel', group: 'mymaster', role: 'replica' });
  });

  it('refreshChild replaces role and keeps retiredAt absent', async () => {
    const { registry } = build();
    put(registry, seed);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.5', port: 6379, nodeId: 'r1', source: 'sentinel', group: 'mymaster', role: 'replica' });
    await registry.refreshChild(id, { host: '10.0.0.5', port: 6379, nodeId: 'r1', source: 'sentinel', group: 'mymaster', role: 'primary' });
    expect(registry.getConfig(id)?.membership?.role).toBe('primary');
  });

  it('stores the announced hostname and verifies the child against it', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'node-2.cluster.local' });
    expect(registry.getConfig(id)?.membership?.hostname).toBe('node-2.cluster.local');
    expect(storage.saveConnection).toHaveBeenCalledWith(expect.objectContaining({ membership: expect.objectContaining({ hostname: 'node-2.cluster.local' }) }));
    expect(UnifiedDatabaseAdapter).toHaveBeenCalledWith(expect.objectContaining({ host: '10.0.0.2', tls: true, tlsServername: 'node-2.cluster.local' }));
  });

  it('reconnects a TLS child against its new hostname when the hostname changes', async () => {
    const { registry } = build();
    put(registry, seed);
    const stale = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    const fresh = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(() => stale as never).mockImplementationOnce(() => fresh as never);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' });
    await registry.refreshChild(id, { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'node-2.cluster.local' });
    expect(registry.getConfig(id)?.membership?.hostname).toBe('node-2.cluster.local');
    expect(UnifiedDatabaseAdapter).toHaveBeenLastCalledWith(expect.objectContaining({ tlsServername: 'node-2.cluster.local' }));
    expect(stale.disconnect).toHaveBeenCalled();
    expect((registry as unknown as Internals).connections.get(id)).toBe(fresh);
  });

  it('drops the stored hostname when the node stops announcing one', async () => {
    const { registry } = build();
    put(registry, seed);
    const working = () => ({ connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) }) as never;
    jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(working).mockImplementationOnce(working);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'node-2.cluster.local' });
    await registry.refreshChild(id, { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' });
    expect(registry.getConfig(id)?.membership).toEqual({ seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' });
  });

  it('keeps the previous hostname when the hostname reconnect fails so the next sync retries', async () => {
    const { registry } = build();
    put(registry, seed);
    const stale = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    const failing = { connect: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), disconnect: jest.fn().mockResolvedValue(undefined) };
    const fresh = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    jest
      .mocked(UnifiedDatabaseAdapter)
      .mockImplementationOnce(() => stale as never)
      .mockImplementationOnce(() => failing as never)
      .mockImplementationOnce(() => fresh as never);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'old.cluster.local' });
    const desired = { host: '10.0.0.2', port: 7002, nodeId: 'n3', source: 'cluster' as const, hostname: 'node-2.cluster.local' };

    await expect(registry.refreshChild(id, desired)).resolves.toBeUndefined();
    expect(registry.getConfig(id)?.membership).toMatchObject({ nodeId: 'n3', hostname: 'old.cluster.local' });
    expect((registry as unknown as Internals).connections.get(id)).toBe(stale);

    await registry.refreshChild(id, desired);
    expect(UnifiedDatabaseAdapter).toHaveBeenLastCalledWith(expect.objectContaining({ tlsServername: 'node-2.cluster.local' }));
    expect(registry.getConfig(id)?.membership?.hostname).toBe('node-2.cluster.local');
    expect((registry as unknown as Internals).connections.get(id)).toBe(fresh);
  });

  it('retries the hostname reconnect after the membership could not be stored', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    const stale = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    const unsaved = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    const fresh = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    jest
      .mocked(UnifiedDatabaseAdapter)
      .mockImplementationOnce(() => stale as never)
      .mockImplementationOnce(() => unsaved as never)
      .mockImplementationOnce(() => fresh as never);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' });
    const desired = { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' as const, hostname: 'node-2.cluster.local' };
    storage.updateConnection.mockRejectedValueOnce(new Error('SQLITE_BUSY'));

    await expect(registry.refreshChild(id, desired)).rejects.toThrow('SQLITE_BUSY');
    expect(registry.getConfig(id)?.membership?.hostname).toBeUndefined();
    expect((registry as unknown as Internals).connections.get(id)).toBe(unsaved);

    await registry.refreshChild(id, desired);
    expect(registry.getConfig(id)?.membership?.hostname).toBe('node-2.cluster.local');
    expect((registry as unknown as Internals).connections.get(id)).toBe(fresh);
  });

  it('retries the hostname reconnect when both the reconnect and the following write fail', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    const stale = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    const failing = { connect: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), disconnect: jest.fn().mockResolvedValue(undefined) };
    const fresh = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    jest
      .mocked(UnifiedDatabaseAdapter)
      .mockImplementationOnce(() => stale as never)
      .mockImplementationOnce(() => failing as never)
      .mockImplementationOnce(() => fresh as never);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'old.cluster.local' });
    const desired = { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' as const, hostname: 'node-2.cluster.local' };
    storage.updateConnection.mockClear();
    storage.updateConnection.mockRejectedValueOnce(new Error('SQLITE_BUSY'));

    await expect(registry.refreshChild(id, desired)).rejects.toThrow('SQLITE_BUSY');
    expect(registry.getConfig(id)?.membership?.hostname).toBe('old.cluster.local');
    expect(storage.updateConnection).not.toHaveBeenCalledWith(id, { membership: expect.objectContaining({ hostname: 'node-2.cluster.local' }) });

    await registry.refreshChild(id, desired);
    expect(registry.getConfig(id)?.membership?.hostname).toBe('node-2.cluster.local');
    expect(storage.updateConnection).toHaveBeenLastCalledWith(id, { membership: expect.objectContaining({ hostname: 'node-2.cluster.local' }) });
    expect((registry as unknown as Internals).connections.get(id)).toBe(fresh);
  });

  it('never stores a hostname the child could not be reconnected against', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    jest
      .mocked(UnifiedDatabaseAdapter)
      .mockImplementationOnce(() => ({ connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) }) as never)
      .mockImplementationOnce(() => ({ connect: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), disconnect: jest.fn().mockResolvedValue(undefined) }) as never);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'old.cluster.local' });
    await registry.refreshChild(id, { host: '10.0.0.2', port: 7002, nodeId: 'n3', source: 'cluster', hostname: 'node-2.cluster.local' });
    expect(storage.updateConnection).not.toHaveBeenCalledWith(id, { membership: expect.objectContaining({ hostname: 'node-2.cluster.local' }) });
    expect(storage.updateConnection).toHaveBeenLastCalledWith(id, { membership: expect.objectContaining({ nodeId: 'n3', hostname: 'old.cluster.local' }) });
  });

  it('reconnects against the new hostname when the credentials recover in the same refresh', async () => {
    const { registry, storage } = build();
    const membership = { seedId: 'seed', nodeId: 'n2', origin: 'auto' as const, source: 'cluster' as const, hostname: 'old.cluster.local' };
    put(registry, { id: 'auto', tls: true, credentialStatus: 'decryption_failed', membership });
    storage.getConnections.mockResolvedValue([{ id: 'auto', name: 'auto', host: 'h', port: 1, isDefault: false, createdAt: 1, tls: true, membership }]);
    const fresh = { connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) };
    jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(() => fresh as never);

    await registry.refreshChild('auto', { host: 'h', port: 1, nodeId: 'n2', source: 'cluster', hostname: 'node-2.cluster.local' });

    expect(UnifiedDatabaseAdapter).toHaveBeenLastCalledWith(expect.objectContaining({ tlsServername: 'node-2.cluster.local' }));
    expect(registry.getConfig('auto')).toMatchObject({ credentialStatus: 'valid', membership: { hostname: 'node-2.cluster.local' } });
  });

  it('leaves no hostname behind when the first hostname reconnect fails', async () => {
    const { registry } = build();
    put(registry, seed);
    jest
      .mocked(UnifiedDatabaseAdapter)
      .mockImplementationOnce(() => ({ connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn().mockResolvedValue(undefined), getCapabilities: () => ({}) }) as never)
      .mockImplementationOnce(() => ({ connect: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), disconnect: jest.fn().mockResolvedValue(undefined) }) as never);
    const id = await registry.addManagedChild('seed', { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' });
    await registry.refreshChild(id, { host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'node-2.cluster.local' });
    expect(UnifiedDatabaseAdapter).toHaveBeenLastCalledWith(expect.objectContaining({ tlsServername: 'node-2.cluster.local' }));
    expect(registry.getConfig(id)?.membership).toEqual({ seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' });
  });

  it.each([
    ['the hostname is unchanged', { tls: true }, { hostname: 'node-2.cluster.local' }, 'node-2.cluster.local'],
    ['the child does not use TLS', { tls: false }, {}, 'node-2.cluster.local'],
    ['the child is retired', { tls: true }, { retiredAt: 5 }, 'node-2.cluster.local'],
    ['the connection was adopted', { tls: true }, { origin: 'adopted' as const }, 'node-2.cluster.local'],
  ])('does not reconnect on refresh when %s', async (_case, config, membership, hostname) => {
    const { registry } = build();
    put(registry, { id: 'auto', ...config, membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster', ...membership } });
    await registry.refreshChild('auto', { host: 'h', port: 1, nodeId: 'b', source: 'cluster', hostname });
    expect(registry.getConfig('auto')?.membership).toMatchObject({ nodeId: 'b', hostname });
    expect(UnifiedDatabaseAdapter).not.toHaveBeenCalled();
  });

  it('reactivates a retired child against the hostname it now announces', async () => {
    const { registry } = build();
    put(registry, { id: 'auto', tls: true, membership: { seedId: 'seed', nodeId: 'old', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    await registry.reactivateChild('auto', { host: 'h', port: 1, nodeId: 'new', source: 'cluster', hostname: 'node-2.cluster.local' });
    expect(UnifiedDatabaseAdapter).toHaveBeenCalledWith(expect.objectContaining({ tlsServername: 'node-2.cluster.local' }));
    expect(registry.getConfig('auto')?.membership?.hostname).toBe('node-2.cluster.local');
  });

  describe('certificate hint', () => {
    const altnameError = new Error("Hostname/IP does not match certificate's altnames: IP: 10.0.0.2 is not in the cert's list");

    async function warningFor(node: Parameters<ConnectionRegistry['addManagedChild']>[1], error: Error): Promise<string> {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const { registry } = build();
        put(registry, seed);
        jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(() => ({ connect: jest.fn().mockRejectedValue(error) }) as never);
        await registry.addManagedChild('seed', node);
        return warn.mock.calls.map(([message]) => String(message)).join('\n');
      } finally {
        warn.mockRestore();
      }
    }

    it('points a cluster at cluster-announce-hostname when the certificate does not cover the announced IP', async () => {
      const warning = await warningFor({ host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' }, altnameError);
      expect(warning).toContain('cluster-announce-hostname');
    });

    it('points a Sentinel group at hostname announcement', async () => {
      const warning = await warningFor({ host: '10.0.0.2', port: 6379, nodeId: 'r1', source: 'sentinel', group: 'mymaster', role: 'replica' }, altnameError);
      expect(warning).toContain('announce-hostnames');
    });

    it('adds no hint when the node already announces a hostname', async () => {
      const warning = await warningFor({ host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster', hostname: 'node-2.cluster.local' }, altnameError);
      expect(warning).not.toContain('cluster-announce-hostname');
    });

    it('adds no hint to an unrelated connect failure', async () => {
      const warning = await warningFor({ host: '10.0.0.2', port: 7002, nodeId: 'n2', source: 'cluster' }, new Error('ECONNREFUSED'));
      expect(warning).toContain('ECONNREFUSED');
      expect(warning).not.toContain('cluster-announce-hostname');
    });
  });

  it('hides retired auto children from list() but not adopted ones', () => {
    const { registry } = build();
    put(registry, seed);
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    put(registry, { id: 'adopted', membership: { seedId: 'seed', nodeId: 'b', origin: 'adopted', source: 'cluster', retiredAt: 5 } });
    expect(registry.list().map((c) => c.id)).toEqual(['seed', 'adopted']);
    expect(registry.list({ includeRetired: true }).map((c) => c.id)).toEqual(['seed', 'auto', 'adopted']);
  });

  it('reports listed and auto-registered connections like list() does', () => {
    const { registry } = build();
    put(registry, seed);
    put(registry, { id: 'live', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'b', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    put(registry, { id: 'adopted', membership: { seedId: 'seed', nodeId: 'c', origin: 'adopted', source: 'cluster', retiredAt: 5 } });
    expect(['seed', 'live', 'auto', 'adopted', 'deleted', ''].filter((id) => registry.isListed(id))).toEqual([
      'seed',
      'live',
      'adopted',
    ]);
    expect(['seed', 'live', 'auto', 'adopted', ''].filter((id) => registry.isAutoRegistered(id))).toEqual([
      'live',
      'auto',
    ]);
  });

  describe('the node a connection was seen reading', () => {
    it('remembers the node a connection was seen reading', () => {
      const { registry } = build();
      put(registry, seed);

      registry.noteObservedNodeId('seed', 'node-a');

      expect(registry.getObservedNodeId('seed')).toBe('node-a');
      expect(registry.getObservedNodeId('another')).toBeUndefined();
    });

    it('forgets the node when the connection is seen reading none', () => {
      const { registry } = build();
      put(registry, seed);
      registry.noteObservedNodeId('seed', 'node-a');

      registry.noteObservedNodeId('seed', undefined);

      expect(registry.getObservedNodeId('seed')).toBeUndefined();
    });

    it('forgets the node when the connection is removed', async () => {
      const { registry } = build();
      put(registry, seed);
      registry.noteObservedNodeId('seed', 'node-a');

      await registry.removeConnection('seed');

      expect(registry.getObservedNodeId('seed')).toBeUndefined();
      expect(registry.findIdObservingNode('node-a')).toBeNull();
    });

    describe('when topology sync changes the child', () => {
      const child = { id: 'child', host: '10.0.0.2', port: 7002 };
      const membershipOf = (nodeId: string) => ({ seedId: 'seed', nodeId, origin: 'auto' as const, source: 'cluster' as const });
      const nodeAt = (id: string, flags: string[]) => ({ id, address: '10.0.0.2:7002@17002', flags });
      const desired = (nodeId: string) => ({ host: '10.0.0.2', port: 7002, nodeId, source: 'cluster' as const });

      it('forgets the node of a child that is retired', async () => {
        const { registry } = build();
        put(registry, seed);
        put(registry, { ...child, membership: membershipOf('node-n') });
        registry.noteObservedNodeId('child', 'node-n');

        await registry.retireChild('child');

        expect(registry.getObservedNodeId('child')).toBeUndefined();
      });

      it('counts a child reactivated for a new node at its address as reading that node at once', async () => {
        const { registry } = build();
        put(registry, seed);
        put(registry, { ...child, membership: { ...membershipOf('node-n'), retiredAt: 5 } });
        registry.noteObservedNodeId('child', 'node-n');

        await registry.reactivateChild('child', desired('node-m'));

        expect(registry.getObservedNodeId('child')).toBeUndefined();
        expect(collectionAmong(nodeAt('node-m', ['master']), 'seed', registry)).toEqual({
          collected: true,
          connectionId: 'child',
        });
        expect(collectionAmong(nodeAt('node-n', ['master', 'fail']), 'seed', registry)).toEqual({ collected: false });
      });

      it('forgets the node of a child refreshed to another node', async () => {
        const { registry } = build();
        put(registry, seed);
        put(registry, { ...child, membership: membershipOf('node-n') });
        registry.noteObservedNodeId('child', 'node-n');

        await registry.refreshChild('child', desired('node-m'));

        expect(registry.getObservedNodeId('child')).toBeUndefined();
        expect(collectionAmong(nodeAt('node-m', ['master']), 'seed', registry)).toEqual({
          collected: true,
          connectionId: 'child',
        });
        expect(collectionAmong(nodeAt('node-n', ['master', 'fail']), 'seed', registry)).toEqual({ collected: false });
      });

      it('keeps the node of a child refreshed for the same node', async () => {
        const { registry } = build();
        put(registry, seed);
        put(registry, { ...child, membership: membershipOf('node-n') });
        registry.noteObservedNodeId('child', 'node-n');

        await registry.refreshChild('child', { ...desired('node-n'), role: 'replica' });

        expect(registry.getObservedNodeId('child')).toBe('node-n');
      });
    });

    it('finds the listed connection that was seen reading a node', () => {
      const { registry } = build();
      put(registry, seed);
      put(registry, { id: 'retired', membership: { seedId: 'seed', nodeId: 'b', origin: 'auto', source: 'cluster', retiredAt: 5 } });
      registry.noteObservedNodeId('seed', 'node-a');
      registry.noteObservedNodeId('retired', 'node-b');

      expect(registry.findIdObservingNode('node-a')).toBe('seed');
      expect(registry.findIdObservingNode('node-b')).toBeNull();
      expect(registry.findIdObservingNode('node-c')).toBeNull();
    });
  });

  it('uses data node credentials for children when the seed has them', async () => {
    const { registry, storage } = build();
    const seedId = await registry.addConnection({ name: 's', host: 's1', port: 26379, username: 'sentinel-user', password: 'sentinel-pass', nodeUsername: 'app', nodePassword: 'secret' });
    expect(registry.getConfig(seedId)).toMatchObject({ nodeUsername: 'app', nodePassword: 'secret' });
    expect(storage.saveConnection).toHaveBeenCalledWith(expect.objectContaining({ id: seedId, nodeUsername: 'app', nodePassword: 'secret' }));
    expect(storage.saveConnection.mock.calls[0][0].nodePasswordEncrypted).toBeFalsy();
    const id = await registry.addManagedChild(seedId, { host: 'h', port: 6379, nodeId: 'n', source: 'sentinel', group: 'g', role: 'replica' });
    expect(registry.getConfig(id)).toEqual(expect.objectContaining({ username: 'app', password: 'secret' }));
    expect(registry.getConfig(id)?.nodePassword).toBeUndefined();
  });

  it('falls back to the seed credentials', async () => {
    const { registry } = build();
    const seedId = await registry.addConnection({ name: 's', host: 's1', port: 26379, username: 'u', password: 'p' });
    const id = await registry.addManagedChild(seedId, { host: 'h', port: 6379, nodeId: 'n', source: 'sentinel' });
    expect(registry.getConfig(id)).toEqual(expect.objectContaining({ username: 'u', password: 'p' }));
  });

  it('connects data nodes without a username when the seed node username is empty', async () => {
    const { registry } = build();
    const seedId = await registry.addConnection({ name: 's', host: 's1', port: 26379, username: 'sentinel-user', password: 'p', nodeUsername: '' });
    expect(registry.getConfig(seedId)?.nodeUsername).toBe('');
    const id = await registry.addManagedChild(seedId, { host: 'h', port: 6379, nodeId: 'n', source: 'sentinel' });
    expect(registry.getConfig(id)?.username).toBe('');
    expect(registry.getConfig(id)?.password).toBe('p');
  });

  it('falls back to the seed password when the data node password is still ciphertext', async () => {
    const { registry } = build();
    put(registry, { ...seed, nodeUsername: 'app', nodePassword: 'not-an-envelope', nodePasswordEncrypted: true });
    const id = await registry.addManagedChild('seed', { host: 'h', port: 6379, nodeId: 'n', source: 'sentinel' });
    expect(registry.getConfig(id)).toEqual(expect.objectContaining({ username: 'app', password: 'p' }));
  });

  it('keeps an encrypted data node password when no key is configured', async () => {
    const { registry, storage } = build();
    storage.getConnections.mockResolvedValue([{ ...seed, isDefault: true, createdAt: 1, nodeUsername: 'app', nodePassword: 'ciphertext', nodePasswordEncrypted: true }]);
    await (registry as unknown as Internals).loadConnections();
    const config = registry.getConfig('seed');
    expect(config).toMatchObject({ nodePassword: 'ciphertext', nodePasswordEncrypted: true, password: 'p' });
    expect(config?.credentialStatus).not.toBe('decryption_failed');
    const id = await registry.addManagedChild('seed', { host: 'h', port: 6379, nodeId: 'n', source: 'sentinel' });
    expect(registry.getConfig(id)).toEqual(expect.objectContaining({ username: 'app', password: 'p' }));
  });

  describe('a connection that answers outside the cluster', () => {
    const child = {
      id: 'child',
      host: '10.0.0.2',
      port: 7002,
      membership: { seedId: 'seed', nodeId: 'node-n', origin: 'auto' as const, source: 'cluster' as const },
    };
    const byHand = { id: 'by-hand', host: '10.0.0.3', port: 7003 };
    const failedN = { id: 'node-n', address: '10.0.0.2:7002@17002', flags: ['master', 'fail'] };
    const failedK = { id: 'node-k', address: '10.0.0.3:7003@17003', flags: ['master', 'fail'] };
    const registered = () => {
      const { registry } = build();
      put(registry, seed);
      put(registry, child);
      put(registry, byHand);
      return registry;
    };

    it('is not marked until a poll says so', () => {
      expect(registered().isOutsideCluster('child')).toBe(false);
    });

    it('is not counted for a failed node the cluster still lists at its address', () => {
      const registry = registered();

      registry.noteOutsideCluster('child', true);
      registry.noteOutsideCluster('by-hand', true);

      expect(collectionAmong(failedN, 'seed', registry)).toEqual({ collected: false });
      expect(collectionAmong(failedK, 'seed', registry)).toEqual({ collected: false });
    });

    it('is counted again once it answers as a node of the cluster', () => {
      const registry = registered();
      registry.noteOutsideCluster('child', true);

      registry.noteOutsideCluster('child', false);

      expect(collectionAmong(failedN, 'seed', registry)).toEqual({ collected: true, connectionId: 'child' });
    });

    it('forgets the mark when the connection is removed', async () => {
      const registry = registered();
      registry.noteOutsideCluster('by-hand', true);

      await registry.removeConnection('by-hand');

      expect(registry.isOutsideCluster('by-hand')).toBe(false);
    });
  });

  describe('an agent connection that is removed', () => {
    const agent = { id: 'agent-token-1', host: 'agent', port: 0 };

    it('forgets the node it was seen reading', () => {
      const { registry } = build();
      put(registry, agent);
      registry.noteObservedNodeId('agent-token-1', 'node-n');

      registry.removeAgentConnection('agent-token-1');

      expect(registry.getObservedNodeId('agent-token-1')).toBeUndefined();
      expect(registry.findIdObservingNode('node-n')).toBeNull();
    });

    it('forgets that it answered outside a cluster', () => {
      const { registry } = build();
      put(registry, agent);
      registry.noteOutsideCluster('agent-token-1', true);

      registry.removeAgentConnection('agent-token-1');

      expect(registry.isOutsideCluster('agent-token-1')).toBe(false);
    });
  });

  describe('the client registered under a connection id', () => {
    const clientOf = (name: string) => ({ name }) as never;

    it('is the one the agent connection was registered with', async () => {
      const { registry } = build();
      const client = clientOf('first');
      await registry.registerAgentConnection('agent-token-1', 'agent', client);

      expect(registry.isRegisteredClient('agent-token-1', client)).toBe(true);
    });

    it('is no longer the one of an agent connection that was removed', async () => {
      const { registry } = build();
      const client = clientOf('first');
      await registry.registerAgentConnection('agent-token-1', 'agent', client);

      registry.removeAgentConnection('agent-token-1');

      expect(registry.isRegisteredClient('agent-token-1', client)).toBe(false);
    });

    it('is the new one once the agent connection is registered again under the same id', async () => {
      const { registry } = build();
      const first = clientOf('first');
      const second = clientOf('second');
      await registry.registerAgentConnection('agent-token-1', 'agent', first);
      registry.removeAgentConnection('agent-token-1');

      await registry.registerAgentConnection('agent-token-1', 'agent', second);

      expect(registry.isRegisteredClient('agent-token-1', first)).toBe(false);
      expect(registry.isRegisteredClient('agent-token-1', second)).toBe(true);
    });
  });

  describe('sentinelDataNodeCredentials', () => {
    it('returns only the data node credentials the seed configures', () => {
      const { registry } = build();
      put(registry, { ...seed, nodeUsername: 'app', nodePassword: 'secret' });
      expect(registry.sentinelDataNodeCredentials('seed')).toEqual({ username: 'app', password: 'secret' });
    });

    it.each<[string, Partial<DatabaseConnectionConfig>]>([
      ['no data node credentials', {}],
      ['a still-encrypted data node password', { nodeUsername: 'app', nodePassword: 'c', nodePasswordEncrypted: true }],
      ['failed decryption', { nodeUsername: 'app', nodePassword: 's', credentialStatus: 'decryption_failed' }],
      ['an SSH tunnel', { nodeUsername: 'app', nodePassword: 's', sshTunnel: { enabled: true } as never }],
      ['an external connection', { nodeUsername: 'app', nodePassword: 's', connectionType: 'external' }],
    ])('returns null for a seed with %s', (_label, overrides) => {
      const { registry } = build();
      put(registry, { ...seed, ...overrides });
      expect(registry.sentinelDataNodeCredentials('seed')).toBeNull();
    });
  });

  it('never exposes the data node password in list()', () => {
    const { registry } = build();
    put(registry, { ...seed, nodeUsername: 'app', nodePassword: 'secret', nodePasswordEncrypted: true });
    const status = registry.list()[0];
    expect(status).not.toHaveProperty('nodePassword');
    expect(status).not.toHaveProperty('nodePasswordEncrypted');
    expect(JSON.stringify(registry.list())).not.toContain('secret');
  });

  it('exposes membership and the auto-register flag in list()', () => {
    const { registry } = build();
    put(registry, { ...seed, autoRegisterNodes: true });
    expect(registry.list()[0]).toMatchObject({ autoRegisterNodes: true });
  });

  it.each([
    ['a direct connection', { ...seed }, true],
    ['an agent connection', { ...seed, host: 'agent' }, false],
    ['a connection fed by pushed metrics', { ...seed, connectionType: 'external' as const }, false],
  ])('says in list() whether %s opens its own connections to data nodes', (_what, config, dials) => {
    const { registry } = build();
    put(registry, config);
    expect(registry.list()[0]).toMatchObject({ dialsDataNodes: dials });
  });

  it.each([
    ['dials', { ...seed }, true],
    ['does not dial', { ...seed, connectionType: 'external' as const }, false],
  ])('answers for a cluster node by its seed, which %s', (_what, seedConfig, dials) => {
    const { registry } = build();
    put(registry, seedConfig);
    put(registry, {
      id: 'child',
      host: '10.0.0.2',
      port: 7002,
      membership: { seedId: 'seed', nodeId: 'n2', origin: 'auto', source: 'cluster' },
    });
    expect(registry.list().find((status) => status.id === 'child')).toMatchObject({ dialsDataNodes: dials });
  });

  it('reads the auto-register env default as a boolean flag', () => {
    expect(build({ CLUSTER_AUTO_REGISTER_NODES: 'true' }).registry.getAutoRegisterNodesDefault()).toBe(true);
    expect(build({ CLUSTER_AUTO_REGISTER_NODES: 'false' }).registry.getAutoRegisterNodesDefault()).toBe(false);
    expect(build().registry.getAutoRegisterNodesDefault()).toBe(false);
  });

  it('ignores retired auto children in host:port lookups', () => {
    const { registry } = build();
    put(registry, { id: 'auto', host: '10.0.0.2', port: 7002, membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    expect(registry.findByHostPort('10.0.0.2', 7002)).toBeNull();
    expect(registry.findConfigByHostPort('10.0.0.2', 7002)).toBeNull();
    expect(registry.listMembers('seed').map((c) => c.id)).toEqual(['auto']);
  });

  it('retires an auto child by disconnecting it and persisting retiredAt', async () => {
    const { registry, storage } = build();
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    const adapter = (registry as unknown as Internals).connections.get('auto') as { disconnect: jest.Mock };
    await registry.retireChild('auto');
    expect(adapter.disconnect).toHaveBeenCalled();
    expect(registry.getConfig('auto')?.membership?.retiredAt).toEqual(expect.any(Number));
    expect(storage.updateConnection).toHaveBeenCalledWith('auto', { membership: expect.objectContaining({ retiredAt: expect.any(Number) }) });
  });

  it('retires an adopted child without disconnecting it', async () => {
    const { registry } = build();
    put(registry, { id: 'adopted', membership: { seedId: 'seed', nodeId: 'a', origin: 'adopted', source: 'cluster' } });
    const adapter = (registry as unknown as Internals).connections.get('adopted') as { disconnect: jest.Mock };
    await registry.retireChild('adopted');
    expect(adapter.disconnect).not.toHaveBeenCalled();
  });

  it('reactivates a retired auto child with a fresh adapter and node id', async () => {
    const { registry, storage } = build();
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'old', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    await registry.reactivateChild('auto', { host: '10.0.0.2', port: 7002, nodeId: 'new', source: 'cluster' });
    expect(registry.getConfig('auto')?.membership).toEqual({ seedId: 'seed', nodeId: 'new', origin: 'auto', source: 'cluster' });
    expect(UnifiedDatabaseAdapter).toHaveBeenCalledTimes(1);
    expect(storage.updateConnection).toHaveBeenCalledWith('auto', { membership: { seedId: 'seed', nodeId: 'new', origin: 'auto', source: 'cluster' } });
  });

  it('drops a reactivated adapter when the child was removed while connecting', async () => {
    const { registry, storage } = build();
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'old', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    const internals = registry as unknown as Internals;
    const disconnect = jest.fn().mockResolvedValue(undefined);
    jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
      () => ({
        connect: jest.fn(async () => {
          internals.configs.delete('auto');
          internals.connections.delete('auto');
        }),
        disconnect,
      }) as never,
    );
    await registry.reactivateChild('auto', { host: '10.0.0.2', port: 7002, nodeId: 'new', source: 'cluster' });
    expect(disconnect).toHaveBeenCalled();
    expect(internals.connections.has('auto')).toBe(false);
    expect(storage.updateConnection).not.toHaveBeenCalled();
  });

  it('removes a member child under its seed lock', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    let release!: () => void;
    const held = registry.withSeedLock('seed', () => new Promise<void>((resolve) => { release = resolve; }));
    const removal = registry.removeConnection('auto');
    await new Promise((resolve) => setImmediate(resolve));
    expect(storage.deleteConnection).not.toHaveBeenCalled();
    release();
    await Promise.all([held, removal]);
    expect(storage.deleteConnection).toHaveBeenCalledWith('auto');
  });

  it('removes a child while its seed lock is already held', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    await registry.withSeedLock('seed', () => registry.removeChild('auto'));
    expect(storage.deleteConnection).toHaveBeenCalledWith('auto');
    expect(registry.getConfig('auto')).toBeNull();
  });

  it('adopts an existing connection without touching anything else', async () => {
    const { registry } = build();
    put(registry, { id: 'manual', name: 'my node', password: 'mine' });
    await registry.adoptChild('manual', 'seed', { host: '10.0.0.2', port: 7002, nodeId: 'n3', source: 'cluster' });
    expect(registry.getConfig('manual')).toMatchObject({ name: 'my node', password: 'mine', membership: { seedId: 'seed', nodeId: 'n3', origin: 'adopted', source: 'cluster' } });
  });

  it('cascades seed removal: deletes auto children, detaches adopted ones', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    put(registry, { id: 'retired', membership: { seedId: 'seed', nodeId: 'r', origin: 'auto', source: 'cluster', retiredAt: 5 } });
    put(registry, { id: 'adopted', membership: { seedId: 'seed', nodeId: 'b', origin: 'adopted', source: 'cluster' } });
    await registry.removeConnection('seed');
    expect(storage.deleteConnection.mock.calls.map((c) => c[0]).sort()).toEqual(['auto', 'retired', 'seed']);
    expect(registry.getConfig('adopted')?.membership).toBeUndefined();
    expect(storage.updateConnection).toHaveBeenCalledWith('adopted', { membership: undefined });
  });

  it('sets and clears the auto-register flag on a seed only', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    await registry.setAutoRegister('seed', true);
    expect(registry.getConfig('seed')?.autoRegisterNodes).toBe(true);
    await registry.setAutoRegister('seed', null);
    expect(registry.getConfig('seed')?.autoRegisterNodes).toBeUndefined();
    expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { autoRegisterNodes: undefined });
    await expect(registry.setAutoRegister('auto', true)).rejects.toThrow('Auto-registration can only be set on a seed connection');
  });

  describe('node availability zones', () => {
    const zones = { '10.0.0.1:7001': 'us-east-1a' };
    const child = { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto' as const, source: 'cluster' as const } };

    it('stores a normalised map on the connection', async () => {
      const { registry, storage } = build();
      put(registry, seed);

      await registry.setNodeAvailabilityZones('seed', { ' 10.0.0.1:7001 ': ' us-east-1a ' });

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { nodeAvailabilityZones: zones });
      expect(registry.getNodeAvailabilityZones('seed')).toEqual(zones);
    });

    it('clears the map when given an empty one', async () => {
      const { registry, storage } = build();
      put(registry, { ...seed, nodeAvailabilityZones: zones });

      await registry.setNodeAvailabilityZones('seed', {});

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { nodeAvailabilityZones: undefined });
      expect(registry.getNodeAvailabilityZones('seed')).toBeUndefined();
    });

    it('rejects an invalid map without storing it', async () => {
      const { registry, storage } = build();
      put(registry, seed);

      await expect(registry.setNodeAvailabilityZones('seed', { '10.0.0.1': 'us-east-1a' })).rejects.toBeInstanceOf(BadRequestException);

      expect(storage.updateConnection).not.toHaveBeenCalled();
      expect(registry.getNodeAvailabilityZones('seed')).toBeUndefined();
    });

    it('rejects an unknown connection', async () => {
      const { registry } = build();

      await expect(registry.setNodeAvailabilityZones('missing', zones)).rejects.toThrow("Connection 'missing' not found.");
    });

    it.each([
      ['an agent connection', { id: 'remote', host: 'agent', port: 0 }],
      ['an external connection', { id: 'remote', connectionType: 'external' as const }],
    ])('rejects %s, which is not stored like a direct one', async (_case, config) => {
      const { registry, storage } = build();
      put(registry, config);

      await expect(registry.setNodeAvailabilityZones('remote', zones)).rejects.toThrow(
        'Availability zones can only be set on a direct connection',
      );
      await expect(registry.setNodeAvailabilityZones('remote', zones)).rejects.toBeInstanceOf(BadRequestException);

      expect(storage.updateConnection).not.toHaveBeenCalled();
      expect(registry.getNodeAvailabilityZones('remote')).toBeUndefined();
    });

    it('keeps a map that was set while the connection was reconnecting', async () => {
      const { registry } = build();
      put(registry, seed);
      let connected!: () => void;
      jest.mocked(UnifiedDatabaseAdapter).mockImplementationOnce(
        () =>
          ({
            connect: jest.fn(() => new Promise<void>((resolve) => (connected = resolve))),
            disconnect: jest.fn().mockResolvedValue(undefined),
          }) as never,
      );

      const reconnecting = registry.reconnect('seed');
      await registry.setNodeAvailabilityZones('seed', zones);
      connected();
      await reconnecting;

      expect(registry.getNodeAvailabilityZones('seed')).toEqual(zones);
    });

    it('keeps the stored map when the storage write fails', async () => {
      const { registry, storage } = build();
      put(registry, seed);
      storage.updateConnection.mockRejectedValueOnce(new Error('disk full'));

      await expect(registry.setNodeAvailabilityZones('seed', zones)).rejects.toThrow('disk full');

      expect(registry.getNodeAvailabilityZones('seed')).toBeUndefined();
    });

    it('stores a map set through a cluster member on its seed', async () => {
      const { registry, storage } = build();
      put(registry, seed);
      put(registry, child);

      await registry.setNodeAvailabilityZones('auto', zones);

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { nodeAvailabilityZones: zones });
      expect(registry.getConfig('auto')?.nodeAvailabilityZones).toBeUndefined();
    });

    it('rejects a map set through a member that is removed while the update waits for the seed lock', async () => {
      const { registry, storage } = build();
      put(registry, seed);
      put(registry, child);
      let release!: () => void;
      const held = registry.withSeedLock('seed', () => new Promise<void>((resolve) => { release = resolve; }));
      const removal = registry.removeConnection('auto');
      await new Promise((resolve) => setImmediate(resolve));
      const update = expect(registry.setNodeAvailabilityZones('auto', zones)).rejects.toThrow("Connection 'auto' not found.");
      release();

      await Promise.all([held, removal, update]);

      expect(storage.updateConnection).not.toHaveBeenCalled();
      expect(registry.getNodeAvailabilityZones('seed')).toBeUndefined();
    });

    it('gives a cluster member the map of its seed', () => {
      const { registry } = build();
      put(registry, { ...seed, nodeAvailabilityZones: zones });
      put(registry, child);

      expect(registry.getNodeAvailabilityZones('auto')).toEqual(zones);
    });

    it('uses the map of the default connection when no id is given', () => {
      const { registry } = build();
      put(registry, { ...seed, nodeAvailabilityZones: zones });
      (registry as unknown as Internals).defaultId = 'seed';

      expect(registry.getNodeAvailabilityZones()).toEqual(zones);
    });

    it('has no map for an unknown connection', () => {
      const { registry } = build();

      expect(registry.getNodeAvailabilityZones('missing')).toBeUndefined();
    });

    it('lists the map on the seed and on its members', () => {
      const { registry } = build();
      put(registry, { ...seed, nodeAvailabilityZones: zones });
      put(registry, child);

      const listed = registry.list();

      expect(listed.find((connection) => connection.id === 'seed')?.nodeAvailabilityZones).toEqual(zones);
      expect(listed.find((connection) => connection.id === 'auto')?.nodeAvailabilityZones).toEqual(zones);
    });
  });

  describe('managed by', () => {
    const managedBy = { kind: 'hyperspike' as const, namespace: 'valkey', name: 'cache', refreshSeconds: 60 };
    const child = { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto' as const, source: 'cluster' as const } };

    it('stores the setting on the connection', async () => {
      const { registry, storage } = build();
      put(registry, seed);

      await registry.setManagedBy('seed', managedBy);

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { managedBy });
      expect(registry.getManagedBy('seed')).toEqual(managedBy);
    });

    it('stores a setting without a refresh interval', async () => {
      const { registry, storage } = build();
      put(registry, seed);

      await registry.setManagedBy('seed', { kind: 'hyperspike', namespace: 'valkey', name: 'cache' });

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', {
        managedBy: { kind: 'hyperspike', namespace: 'valkey', name: 'cache' },
      });
    });

    it('clears the setting when given null', async () => {
      const { registry, storage } = build();
      put(registry, { ...seed, managedBy });

      await registry.setManagedBy('seed', null);

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { managedBy: undefined });
      expect(registry.getManagedBy('seed')).toBeUndefined();
    });

    it.each([
      ['a namespace with capitals and an underscore', { ...managedBy, namespace: 'Bad_NS' }, 'managedBy.namespace must be a Kubernetes namespace name'],
      ['a namespace with a slash', { ...managedBy, namespace: 'a/b' }, 'managedBy.namespace must be a Kubernetes namespace name'],
      ['a name that walks up the path', { ...managedBy, name: '../x' }, 'managedBy.name must be a Kubernetes object name'],
      ['a name with an empty label', { ...managedBy, name: 'cache..prod' }, 'managedBy.name must be a Kubernetes object name'],
      ['a label that ends with a dash', { ...managedBy, name: 'cache-.prod' }, 'managedBy.name must be a Kubernetes object name'],
      ['another operator', { ...managedBy, kind: 'opstree' }, 'managedBy.kind must be hyperspike'],
      ['a refresh interval of 0', { ...managedBy, refreshSeconds: 0 }, 'managedBy.refreshSeconds must be a whole number from 1 to 86400'],
      ['a fractional refresh interval', { ...managedBy, refreshSeconds: 1.5 }, 'managedBy.refreshSeconds must be a whole number from 1 to 86400'],
      ['a string', 'valkey/cache', 'managedBy must be an object'],
    ])('rejects %s without storing it', async (_case, value, message) => {
      const { registry, storage } = build();
      put(registry, seed);

      const update = registry.setManagedBy('seed', value);
      await expect(update).rejects.toBeInstanceOf(BadRequestException);
      await expect(update).rejects.toThrow(message);

      expect(storage.updateConnection).not.toHaveBeenCalled();
      expect(registry.getManagedBy('seed')).toBeUndefined();
    });

    it('rejects an unknown connection', async () => {
      const { registry } = build();

      await expect(registry.setManagedBy('missing', managedBy)).rejects.toThrow("Connection 'missing' not found.");
    });

    it.each([
      ['an agent connection', { id: 'remote', host: 'agent', port: 0 }],
      ['an external connection', { id: 'remote', connectionType: 'external' as const }],
    ])('rejects %s', async (_case, config) => {
      const { registry, storage } = build();
      put(registry, config);

      await expect(registry.setManagedBy('remote', managedBy)).rejects.toThrow(
        'The managing operator can only be set on a direct connection',
      );

      expect(storage.updateConnection).not.toHaveBeenCalled();
    });

    it('keeps the stored setting when the storage write fails', async () => {
      const { registry, storage } = build();
      put(registry, seed);
      storage.updateConnection.mockRejectedValueOnce(new Error('disk full'));

      await expect(registry.setManagedBy('seed', managedBy)).rejects.toThrow('disk full');

      expect(registry.getManagedBy('seed')).toBeUndefined();
    });

    it('stores a setting made through a cluster member on its seed', async () => {
      const { registry, storage } = build();
      put(registry, seed);
      put(registry, child);

      await registry.setManagedBy('auto', managedBy);

      expect(storage.updateConnection).toHaveBeenLastCalledWith('seed', { managedBy });
      expect(registry.getConfig('auto')?.managedBy).toBeUndefined();
      expect(registry.getManagedBy('auto')).toEqual(managedBy);
    });

    it('lists the setting on the seed and on its members, and leaves it out elsewhere', () => {
      const { registry } = build();
      put(registry, { ...seed, managedBy });
      put(registry, child);
      put(registry, { id: 'other' });

      const listed = registry.list();

      expect(listed.find((connection) => connection.id === 'seed')).toMatchObject({ managedBy });
      expect(listed.find((connection) => connection.id === 'auto')).toMatchObject({ managedBy });
      expect(listed.find((connection) => connection.id === 'other')).not.toHaveProperty('managedBy');
    });
  });

  it('serialises work under the same seed lock', async () => {
    const { registry } = build();
    const order: string[] = [];
    let release!: () => void;
    const first = registry.withSeedLock('seed', () => new Promise<void>((resolve) => {
      order.push('first-start');
      release = () => { order.push('first-end'); resolve(); };
    }));
    const second = registry.withSeedLock('seed', async () => { order.push('second'); });
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });

  it('refuses to make an auto child the default connection', async () => {
    const { registry } = build();
    put(registry, seed);
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    await expect(registry.setDefault('auto')).rejects.toBeInstanceOf(BadRequestException);
    expect(registry.getDefaultId()).toBeNull();
  });

  it('falls back to an active non-auto connection when the default is removed', async () => {
    const { registry } = build();
    put(registry, { id: 'first', isDefault: true });
    put(registry, { id: 'auto', membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } });
    put(registry, { id: 'retired', membership: { seedId: 'seed', nodeId: 'r', origin: 'adopted', source: 'cluster', retiredAt: 5 } });
    put(registry, { id: 'manual' });
    (registry as unknown as Internals).defaultId = 'first';
    await registry.removeConnection('first');
    expect(registry.getDefaultId()).toBe('manual');
  });

  it('picks an active non-auto connection as the startup default', async () => {
    const { registry, storage } = build();
    storage.getConnections.mockResolvedValue([
      { id: 'auto', name: 'auto', host: 'h', port: 1, isDefault: false, createdAt: 1, membership: { seedId: 'seed', nodeId: 'a', origin: 'auto', source: 'cluster' } },
      { id: 'seed', name: 'seed', host: 'h', port: 2, isDefault: false, createdAt: 1 },
    ]);
    await (registry as unknown as Internals).loadConnections();
    expect(registry.getDefaultId()).toBe('seed');
  });

  it('moves the default off a child when it is retired', async () => {
    const { registry } = build();
    put(registry, seed);
    put(registry, { id: 'adopted', membership: { seedId: 'seed', nodeId: 'b', origin: 'adopted', source: 'cluster' } });
    await registry.setDefault('adopted');
    await registry.retireChild('adopted');
    expect(registry.getDefaultId()).toBe('seed');
  });

  it('notifies removal listeners after a connection and its auto children are deleted', async () => {
    const { registry, storage } = build();
    put(registry, seed);
    put(registry, { id: 'child', membership: { seedId: 'seed', nodeId: 'c', origin: 'auto', source: 'cluster' } });
    const removed: string[] = [];
    registry.addConnectionRemovalListener((id) => {
      expect(storage.deleteConnection).toHaveBeenCalledWith(id);
      removed.push(id);
    });
    const unsubscribe = registry.addConnectionRemovalListener(() => {
      throw new Error('boom');
    });
    await registry.removeConnection('seed');
    expect(removed).toEqual(['child', 'seed']);
    unsubscribe();
  });

  it('logs a removal listener that rejects asynchronously', async () => {
    const { registry } = build();
    put(registry, seed);
    const warn = jest
      .spyOn((registry as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    registry.addConnectionRemovalListener(async () => {
      throw new Error('async boom');
    });
    await registry.removeConnection('seed');
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('async boom'));
  });
});
