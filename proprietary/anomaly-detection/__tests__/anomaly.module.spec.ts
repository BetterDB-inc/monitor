import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { MemoryLimitSource } from '@app/connections/memory-limit';
import { PodMemoryLimitService } from '../../actions/operators/pod-memory-limit';
import { AnomalyModule } from '../anomaly.module';

interface FactoryProvider {
  provide: unknown;
  useFactory: (registry: unknown) => PodMemoryLimitService;
  inject: unknown[];
}

describe('AnomalyModule', () => {
  it('gives the connection registry the pod lookup as its one memory limit source', () => {
    const providers = Reflect.getMetadata('providers', AnomalyModule) as FactoryProvider[];
    const [provider, ...others] = providers.filter(
      (each) => each.provide === PodMemoryLimitService,
    );
    expect(others).toEqual([]);
    expect(provider.inject).toEqual([ConnectionRegistry]);
    const registry = { registerMemoryLimitSource: jest.fn(), getConfig: jest.fn() };

    const pods = provider.useFactory(registry);

    expect(pods).toBeInstanceOf(PodMemoryLimitService);
    expect(registry.registerMemoryLimitSource).toHaveBeenCalledTimes(1);
    const source: MemoryLimitSource = registry.registerMemoryLimitSource.mock.calls[0][0];
    const peek = jest
      .spyOn(pods, 'peek')
      .mockReturnValue({ bytes: 805_306_368, namespace: 'db', pod: 'valkey-0', container: null });

    // The source reads the config of the connection it is asked about from the registry.
    registry.getConfig.mockReturnValue({ id: 'a', host: '10.244.1.7', port: 6379 });
    expect(source.limitBytes('a', '10.244.1.7:6379')).toBe(805_306_368);
    expect(registry.getConfig).toHaveBeenLastCalledWith('a');
    expect(peek).toHaveBeenCalledWith('10.244.1.7', 6379);

    registry.getConfig.mockReturnValue({ id: 'b', host: 'agent', port: 0 });
    expect(source.limitBytes('b', '10.244.1.7:6379')).toBeNull();
    expect(registry.getConfig).toHaveBeenLastCalledWith('b');
    expect(peek).toHaveBeenCalledTimes(1);
  });
});
