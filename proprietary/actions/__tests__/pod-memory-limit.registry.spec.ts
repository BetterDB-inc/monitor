jest.mock('@app/database/adapters/unified.adapter');

import type { DatabaseConnectionConfig } from '@betterdb/shared';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { ExternalMetricsStore } from '@app/external-metrics/external-metrics-store';
import { PodMemoryLimitService, podMemoryLimitSource } from '../operators/pod-memory-limit';

const MI = 2 ** 20;
const IP = '10.244.1.7';
const NODE = `${IP}:6379`;

const pod = {
  metadata: { name: 'valkey-0', namespace: 'db' },
  spec: {
    containers: [
      {
        name: 'valkey',
        ports: [{ containerPort: 6379 }],
        resources: { limits: { memory: '768Mi' } },
      },
    ],
  },
  status: { phase: 'Running', podIP: IP, podIPs: [{ ip: IP }] },
};

const tunnel = {
  enabled: true,
  host: 'bastion',
  port: 22,
  username: 'ops',
  authMethod: 'password' as const,
};

// The registry as the API runs it, with the pod lookup as its memory limit source, as the
// anomaly module registers it.
function build() {
  const registry = new ConnectionRegistry(
    { getConnections: jest.fn().mockResolvedValue([]) } as never,
    { get: jest.fn() } as never,
    { getCapabilities: jest.fn().mockReturnValue(null) } as never,
    {} as never,
    new ExternalMetricsStore(),
  );
  const kube = { get: jest.fn(async () => ({ items: [pod] }) as never) };
  const pods = new PodMemoryLimitService({ kube, env: {}, ownNamespace: () => 'db' });
  registry.registerMemoryLimitSource(podMemoryLimitSource(pods, (id) => registry.getConfig(id)));
  return { registry, kube };
}

function put(
  registry: ConnectionRegistry,
  config: Partial<DatabaseConnectionConfig> & { id: string },
): void {
  const full: DatabaseConnectionConfig = {
    name: config.id,
    host: IP,
    port: 6379,
    isDefault: false,
    createdAt: 1,
    ...config,
  };
  (registry as unknown as { configs: Map<string, DatabaseConnectionConfig> }).configs.set(
    full.id,
    full,
  );
}

const member = (id: string, over: Partial<DatabaseConnectionConfig> = {}) => ({
  id,
  membership: { seedId: 'seed', nodeId: id, origin: 'auto' as const, source: 'cluster' as const },
  ...over,
});

const read = () => new Promise((done) => setImmediate(done));

describe('ConnectionRegistry.knownMemoryLimit with the pod lookup', () => {
  it('has no limit on the first poll and the limit of the pod on the next', async () => {
    const { registry, kube } = build();
    put(registry, { id: 'a' });

    expect(registry.knownMemoryLimit('a', NODE)).toBeNull();
    await read();

    expect(registry.knownMemoryLimit('a', NODE)).toEqual({ bytes: 768 * MI, basis: 'platform' });
    expect(kube.get).toHaveBeenCalledTimes(1);
  });

  it("takes the connection's own limit and does not ask for the pod", async () => {
    const { registry, kube } = build();
    put(registry, { id: 'a', memoryLimitBytes: 512 * MI });

    expect(registry.knownMemoryLimit('a', NODE)).toEqual({ bytes: 512 * MI, basis: 'explicit' });
    await read();

    expect(kube.get).not.toHaveBeenCalled();
  });

  it('looks for the pod of a member whose seed goes through an SSH tunnel', async () => {
    const { registry, kube } = build();
    put(registry, { id: 'seed', host: 'valkey.example', sshTunnel: tunnel });
    put(registry, member('m1'));

    expect(registry.knownMemoryLimit('seed', NODE)).toBeNull();
    await read();
    expect(kube.get).not.toHaveBeenCalled();

    expect(registry.knownMemoryLimit('m1', NODE)).toBeNull();
    await read();

    expect(registry.knownMemoryLimit('m1', NODE)).toEqual({ bytes: 768 * MI, basis: 'platform' });
    expect(registry.knownMemoryLimit('seed', NODE)).toBeNull();
  });

  it('does not look for the pod of a member that is not dialled, whatever its seed', async () => {
    const { registry, kube } = build();
    put(registry, { id: 'seed' });
    put(registry, member('tunnelled', { sshTunnel: tunnel }));
    put(registry, member('pushed', { connectionType: 'external' }));

    expect(registry.knownMemoryLimit('tunnelled', NODE)).toBeNull();
    expect(registry.knownMemoryLimit('pushed', NODE)).toBeNull();
    await read();

    expect(kube.get).not.toHaveBeenCalled();
  });
});
