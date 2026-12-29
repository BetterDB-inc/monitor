import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { V1EnvVar } from '@kubernetes/client-node';
import { ProvisioningService } from '../provisioning.service';
import { cloudValkeyEnv } from '../sizing';

describe('setAppValkeyEnv', () => {
  const wanted = cloudValkeyEnv('vk1.valkey.example', '1gb');
  const other: V1EnvVar = { name: 'STORAGE_TYPE', value: 'postgres' };
  let env: V1EnvVar[];
  let warn: ReturnType<typeof vi.fn>;
  let appsApi: Record<
    'readNamespacedDeployment' | 'replaceNamespacedDeployment',
    ReturnType<typeof vi.fn>
  >;

  const set = () => {
    // Without the constructor, which needs a kubeconfig.
    const service = Object.create(ProvisioningService.prototype);
    Object.assign(service, { appsApi, logger: { warn }, sleep: async () => undefined });
    return service.setAppValkeyEnv('tenant-a', wanted) as Promise<void>;
  };
  const written = () =>
    appsApi.replaceNamespacedDeployment.mock.calls.map(
      ([{ body }]) => body.spec.template.spec.containers[0].env,
    );

  beforeEach(() => {
    env = [other];
    warn = vi.fn();
    appsApi = {
      readNamespacedDeployment: vi.fn(async () => ({
        spec: { template: { spec: { containers: [{ name: 'betterdb', env: [...env] }] } } },
      })),
      replaceNamespacedDeployment: vi.fn(async () => undefined),
    };
  });

  it('adds the env of the new instance and keeps the rest', async () => {
    await set();
    expect(written()).toEqual([[other, ...wanted]]);
  });

  it('takes the place of the env of an earlier instance', async () => {
    env = [...cloudValkeyEnv('vk0.valkey.example', '256mb'), other];
    await set();
    expect(written()).toEqual([[other, ...wanted]]);
  });

  it('does not restart an app that has it already', async () => {
    env = [other, ...wanted];
    await set();
    expect(written()).toEqual([]);
  });

  it('reads the Deployment again after a conflict', async () => {
    appsApi.replaceNamespacedDeployment.mockRejectedValueOnce({ body: { reason: 'Conflict' } });
    await set();
    expect(appsApi.readNamespacedDeployment).toHaveBeenCalledTimes(2);
    expect(written()).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves an app that is not deployed yet to createDeployment', async () => {
    appsApi.readNamespacedDeployment.mockRejectedValue({ body: { reason: 'NotFound' } });
    await set();
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not fail the instance when the app cannot be updated', async () => {
    appsApi.replaceNamespacedDeployment.mockRejectedValue(new Error('forbidden'));
    await expect(set()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
