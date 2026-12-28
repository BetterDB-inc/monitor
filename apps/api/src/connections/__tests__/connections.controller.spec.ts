import type { RequestWithActor } from '../../auth/guards/actor.guard';
import { BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { ConnectionsController } from '../connections.controller';
import { ROLES_KEY } from '../../auth/guards/roles.decorator';
import { ConnectionRegistry } from '../connection-registry.service';
import {
  CAPABILITY_TEST_COMMAND,
  RuntimeCapabilityTracker,
} from '../runtime-capability-tracker.service';
import {
  DISCOVERED_MAX_DISMISSALS,
  DiscoveredInstancesStore,
} from '../../external-metrics/discovered-instances.store';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { DismissDiscoveredDto, SetManagedByDto, SetMemoryLimitDto, SetNodeAvailabilityZonesDto } from '../../common/dto/connections.dto';
import type { DatabaseConnectionConfig } from '@betterdb/shared';

interface AdapterStub {
  call: jest.Mock;
}

interface SetupOptions {
  callImpl?: (...args: unknown[]) => Promise<unknown>;
  hasConfig?: boolean;
}

function setup(opts: SetupOptions = {}) {
  const adapter: AdapterStub = {
    call: jest.fn().mockImplementation(opts.callImpl ?? (async () => 'OK')),
  };
  const registry = {
    getConfig: jest.fn().mockReturnValue(opts.hasConfig === false ? undefined : { id: 'conn-1' }),
    get: jest.fn().mockReturnValue(adapter),
    setAutoRegister: jest.fn(),
    setNodeAvailabilityZones: jest.fn(),
    setManagedBy: jest.fn(),
    setMemoryLimit: jest.fn(),
    setDefault: jest.fn(),
    list: jest.fn().mockReturnValue([]),
    getDefaultId: jest.fn().mockReturnValue(null),
    getAutoRegisterNodesDefault: jest.fn().mockReturnValue(true),
    getAutoRegisterSentinelNodesDefault: jest.fn().mockReturnValue(false),
  } as unknown as ConnectionRegistry;
  const tracker = new RuntimeCapabilityTracker();
  const controller = new ConnectionsController(registry, tracker);
  return { controller, registry, tracker, adapter };
}

describe('ConnectionsController.retryCapability', () => {
  describe('argument validation', () => {
    it('rejects an unknown capability key with 400', async () => {
      const { controller } = setup();
      await expect(controller.retryCapability('conn-1', 'canTimeTravel')).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
      });
    });

    it('returns 404 when the connection is unknown', async () => {
      const { controller } = setup({ hasConfig: false });
      await expect(controller.retryCapability('missing', 'canSlowLog')).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
      });
    });
  });

  describe('success — probe accepts the command', () => {
    it('returns { available: true } and re-enables the capability', async () => {
      const { controller, tracker } = setup({ callImpl: async () => 0 });
      // Pre-disable to prove the call re-enables it.
      tracker.recordFailure('conn-1', 'canSlowLog', new Error("ERR unknown command 'SLOWLOG'"));
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(false);

      const result = await controller.retryCapability('conn-1', 'canSlowLog');

      expect(result).toEqual({ available: true });
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(true);
      expect(tracker.getDisabledReasons('conn-1').canSlowLog).toBeUndefined();
    });

    it('sends the command + args from CAPABILITY_TEST_COMMAND', async () => {
      const { controller, adapter } = setup();
      await controller.retryCapability('conn-1', 'canClusterSlotStats');
      const [command, ...args] = CAPABILITY_TEST_COMMAND.canClusterSlotStats;
      expect(adapter.call).toHaveBeenCalledWith(command, args);
    });
  });

  describe('blocked-pattern failure — probe rejected by server', () => {
    it('returns { available: false, reason } and records the failure', async () => {
      const { controller, tracker } = setup({
        callImpl: async () => {
          throw new Error("ERR Command is not available: 'SLOWLOG'");
        },
      });

      const result = await controller.retryCapability('conn-1', 'canSlowLog');

      expect(result).toEqual({
        available: false,
        reason: "ERR Command is not available: 'SLOWLOG'",
      });
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(false);
      expect(tracker.getDisabledReasons('conn-1').canSlowLog?.reason).toBe(
        "ERR Command is not available: 'SLOWLOG'",
      );
    });

    it('classifies "cluster support disabled" as a definitive rejection', async () => {
      const { controller, tracker } = setup({
        callImpl: async () => {
          throw new Error('ERR This instance has cluster support disabled');
        },
      });

      const result = await controller.retryCapability('conn-1', 'canClusterSlotStats');

      expect(result.available).toBe(false);
      expect(tracker.isAvailable('conn-1', 'canClusterSlotStats')).toBe(false);
    });
  });

  describe('transient failure — non-blocked error', () => {
    it('returns { available: "unknown", reason } and leaves capability state untouched', async () => {
      const { controller, tracker } = setup({
        callImpl: async () => {
          throw new Error('ECONNRESET');
        },
      });
      // Ensure no prior recorded state.
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(true);

      const result = await controller.retryCapability('conn-1', 'canSlowLog');

      expect(result).toEqual({ available: 'unknown', reason: 'ECONNRESET' });
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(true);
      expect(tracker.getDisabledReasons('conn-1').canSlowLog).toBeUndefined();
    });

    it('preserves a previously-disabled state on transient errors', async () => {
      const { controller, tracker } = setup({
        callImpl: async () => {
          throw new Error('Connection timeout');
        },
      });
      tracker.recordFailure(
        'conn-1',
        'canSlowLog',
        new Error("ERR Command is not available: 'SLOWLOG'"),
      );

      const result = await controller.retryCapability('conn-1', 'canSlowLog');

      expect(result.available).toBe('unknown');
      // Still disabled — transient failure must not re-enable.
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(false);
    });
  });

  describe('non-Error rejection values', () => {
    it('handles string rejections', async () => {
      const { controller } = setup({
        callImpl: async () => {
          throw 'plain-string-error';
        },
      });
      const result = await controller.retryCapability('conn-1', 'canSlowLog');
      expect(result.available).toBe('unknown');
      expect(result.reason).toBe('plain-string-error');
    });
  });

  describe('probe timeout', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('aborts a hung probe and returns "unknown" so the endpoint never pins forever', async () => {
      const { controller, tracker } = setup({
        // never resolves — simulates a hung adapter.call
        callImpl: () => new Promise(() => undefined),
      });
      tracker.recordFailure(
        'conn-1',
        'canSlowLog',
        new Error("ERR Command is not available: 'SLOWLOG'"),
      );

      const pending = controller.retryCapability('conn-1', 'canSlowLog');
      await jest.advanceTimersByTimeAsync(5000);
      const result = await pending;

      expect(result.available).toBe('unknown');
      expect(result.reason).toMatch(/timed out/i);
      // Prior disabled state must be preserved across a timeout.
      expect(tracker.isAvailable('conn-1', 'canSlowLog')).toBe(false);
    });
  });
});

describe('ConnectionsController.retryCapability — HttpException shapes', () => {
  it('uses HttpException so Nest maps it to a JSON error body', async () => {
    const { controller } = setup();
    try {
      await controller.retryCapability('conn-1', 'canMagic');
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
    }
  });
});

describe('ConnectionsController.setAutoRegister', () => {
  it('forwards the flag to the registry', async () => {
    const { controller, registry } = setup();
    await controller.setAutoRegister('seed', { enabled: true });
    expect(registry.setAutoRegister).toHaveBeenCalledWith('seed', true);
  });

  it('maps a registry rejection to 400', async () => {
    const { controller, registry } = setup();
    (registry.setAutoRegister as jest.Mock).mockRejectedValueOnce(
      new Error('Auto-registration can only be set on a seed connection'),
    );
    await expect(controller.setAutoRegister('child', { enabled: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('ConnectionsController.setNodeAvailabilityZones', () => {
  const zones = { '10.0.0.1:7001': 'us-east-1a' };

  it('forwards the map to the registry', async () => {
    const { controller, registry } = setup();

    await expect(controller.setNodeAvailabilityZones('seed', { zones })).resolves.toEqual({ success: true });
    expect(registry.setNodeAvailabilityZones).toHaveBeenCalledWith('seed', zones);
  });

  it('passes a validation rejection through as 400', async () => {
    const { controller, registry } = setup();
    (registry.setNodeAvailabilityZones as jest.Mock).mockRejectedValueOnce(
      new BadRequestException("Invalid node address '10.0.0.1': expected host:port"),
    );

    await expect(controller.setNodeAvailabilityZones('seed', { zones: { '10.0.0.1': 'a' } })).rejects.toMatchObject({
      status: 400,
      message: "Invalid node address '10.0.0.1': expected host:port",
    });
  });

  it('passes an unknown connection through as 404', async () => {
    const { controller, registry } = setup();
    (registry.setNodeAvailabilityZones as jest.Mock).mockRejectedValueOnce(new NotFoundException("Connection 'x' not found."));

    await expect(controller.setNodeAvailabilityZones('x', { zones })).rejects.toMatchObject({ status: 404 });
  });

  it('does not report a storage failure as a bad request', async () => {
    const { controller, registry } = setup();
    const failure = new Error('disk full');
    (registry.setNodeAvailabilityZones as jest.Mock).mockRejectedValueOnce(failure);

    await expect(controller.setNodeAvailabilityZones('seed', { zones })).rejects.toBe(failure);
  });

  it.each([[undefined], ['us-east-1a'], [null]])('rejects a body whose zones are %p', async (value) => {
    const errors = await validate(plainToInstance(SetNodeAvailabilityZonesDto, { zones: value }));

    expect(errors.map((error) => error.property)).toEqual(['zones']);
  });

  it('accepts a body with a zone map', async () => {
    await expect(validate(plainToInstance(SetNodeAvailabilityZonesDto, { zones }))).resolves.toEqual([]);
  });
});

describe('ConnectionsController.setManagedBy', () => {
  const noSignIn = { actor: null } as unknown as RequestWithActor;

  it('refuses a member who is not an admin and changes nothing', async () => {
    const { controller, registry } = setup();
    const member = { actor: { role: 'member' } } as unknown as RequestWithActor;
    await expect(controller.setManagedBy('seed', { managedBy: null }, member)).rejects.toMatchObject({
      status: 403,
    });
    expect(registry.setManagedBy).not.toHaveBeenCalled();
  });

  const managedBy = { kind: 'hyperspike' as const, namespace: 'valkey', name: 'cache' };

  it('forwards the setting to the registry', async () => {
    const { controller, registry } = setup();

    await expect(controller.setManagedBy('seed', { managedBy }, noSignIn)).resolves.toEqual({ success: true });
    expect(registry.setManagedBy).toHaveBeenCalledWith('seed', managedBy);
  });

  it('forwards null to clear the setting', async () => {
    const { controller, registry } = setup();

    await expect(controller.setManagedBy('seed', { managedBy: null }, noSignIn)).resolves.toEqual({ success: true });
    expect(registry.setManagedBy).toHaveBeenCalledWith('seed', null);
  });

  it('passes a validation rejection through as 400', async () => {
    const { controller, registry } = setup();
    (registry.setManagedBy as jest.Mock).mockRejectedValueOnce(
      new BadRequestException('managedBy.name must be a Kubernetes object name'),
    );

    await expect(controller.setManagedBy('seed', { managedBy: { ...managedBy, name: '../x' } }, noSignIn)).rejects.toMatchObject({
      status: 400,
      message: 'managedBy.name must be a Kubernetes object name',
    });
  });

  it('passes an unknown connection through as 404', async () => {
    const { controller, registry } = setup();
    (registry.setManagedBy as jest.Mock).mockRejectedValueOnce(new NotFoundException("Connection 'x' not found."));

    await expect(controller.setManagedBy('x', { managedBy }, noSignIn)).rejects.toMatchObject({ status: 404 });
  });

  it.each([[undefined], ['valkey/cache'], [['valkey', 'cache']]])('rejects a body whose managedBy is %p', async (value) => {
    const errors = await validate(plainToInstance(SetManagedByDto, { managedBy: value }));

    expect(errors.map((error) => error.property)).toEqual(['managedBy']);
  });

  it.each([[managedBy], [null]])('accepts a body whose managedBy is %p', async (value) => {
    await expect(validate(plainToInstance(SetManagedByDto, { managedBy: value }))).resolves.toEqual([]);
  });
});

describe('ConnectionsController.list', () => {
  it('lists retired children for the UI', () => {
    const { controller, registry } = setup();
    controller.list();
    expect(registry.list).toHaveBeenCalledWith({ includeRetired: true });
  });

  it('exposes the env default for auto-registration', () => {
    const { controller } = setup();
    expect(controller.list().autoRegisterNodesDefault).toBe(true);
  });

  it('exposes the env default for Sentinel auto-registration', () => {
    const { controller } = setup();
    expect(controller.list().autoRegisterSentinelNodesDefault).toBe(false);
  });
});

describe('ConnectionsController.setDefault', () => {
  it('passes a bad request from the registry through as 400', async () => {
    const { controller, registry } = setup();
    jest.mocked(registry.setDefault).mockRejectedValue(new BadRequestException('auto child'));
    await expect(controller.setDefault('auto')).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
  });
});

describe('ConnectionsController discovered instances', () => {
  const buildRegistry = () =>
    new ConnectionRegistry({} as never, {} as never, {} as never, {} as never, {} as never);
  const make = (discovered?: DiscoveredInstancesStore, registry = buildRegistry()) =>
    new ConnectionsController(registry, {} as never, discovered);
  const seedConfig = (registry: ConnectionRegistry, host: string, port: number) => {
    const config: DatabaseConnectionConfig = { id: 'seeded-1', name: 'Seeded', host, port, isDefault: false, createdAt: 1 };
    (registry as unknown as { configs: Map<string, DatabaseConnectionConfig> }).configs.set(config.id, config);
  };

  it('restricts listing and dismissing discovered instances to admins', () => {
    expect(Reflect.getMetadata(ROLES_KEY, ConnectionsController.prototype.listDiscovered)).toEqual(['admin']);
    expect(Reflect.getMetadata(ROLES_KEY, ConnectionsController.prototype.dismissDiscovered)).toEqual(['admin']);
  });

  it('lists discovered instances when enabled', () => {
    const discovered = new DiscoveredInstancesStore(true);
    discovered.record({ host: 'cache', port: 6379 }, {}, 1, Date.now());
    const response = make(discovered).listDiscovered();
    expect(response.enabled).toBe(true);
    expect(response.instances.map((i) => i.host)).toEqual(['cache']);
  });

  it('hides discovered instances whose address is already registered', () => {
    const discovered = new DiscoveredInstancesStore(true);
    discovered.record({ host: 'cache', port: 6379 }, {}, 1, Date.now());
    discovered.record({ host: 'other', port: 6379 }, {}, 1, Date.now());
    const registry = buildRegistry();
    seedConfig(registry, 'CACHE', 6379);
    expect(make(discovered, registry).listDiscovered().instances.map((i) => i.host)).toEqual(['other']);
  });

  it.each([
    ['disabled', new DiscoveredInstancesStore(false)],
    ['absent', undefined],
  ])('reports disabled when the store is %s', (_label, discovered) => {
    expect(make(discovered).listDiscovered()).toEqual({ enabled: false, instances: [] });
  });

  it('dismisses an instance', () => {
    const discovered = new DiscoveredInstancesStore(true);
    discovered.record({ host: 'cache', port: 6379 }, {}, 1, Date.now());
    make(discovered).dismissDiscovered({ host: 'cache', port: 6379 });
    expect(discovered.list(Date.now())).toEqual([]);
  });

  it('rejects a dismissal with 409 when too many are held', () => {
    const discovered = new DiscoveredInstancesStore(true);
    for (let i = 0; i < DISCOVERED_MAX_DISMISSALS; i += 1) discovered.dismiss(`h${i}`, 6379, Date.now());
    expect(() => make(discovered).dismissDiscovered({ host: 'cache', port: 6379 })).toThrow(
      expect.objectContaining({ status: HttpStatus.CONFLICT }),
    );
  });

  it.each([
    [{ host: '', port: 6379 }],
    [{ host: 'cache', port: 0 }],
    [{ host: 'cache', port: 70000 }],
    [{ host: 'cache' }],
    [{ host: 'a'.repeat(254), port: 6379 }],
    [{ host: 'cache', port: 1.5 }],
  ])('rejects an invalid dismiss body %j', async (body) => {
    const errors = await validate(plainToInstance(DismissDiscoveredDto, body));
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('ConnectionsController.setMemoryLimit', () => {
  it('forwards the limit to the registry', async () => {
    const { controller, registry } = setup();

    await expect(controller.setMemoryLimit('seed', { memoryLimitBytes: 805306368 })).resolves.toEqual({
      success: true,
    });
    expect(registry.setMemoryLimit).toHaveBeenCalledWith('seed', 805306368);
  });

  it('forwards null to clear the limit', async () => {
    const { controller, registry } = setup();

    await expect(controller.setMemoryLimit('seed', { memoryLimitBytes: null })).resolves.toEqual({
      success: true,
    });
    expect(registry.setMemoryLimit).toHaveBeenCalledWith('seed', null);
  });

  it.each([
    ['whole bytes', { memoryLimitBytes: 805306368 }],
    ['1 MiB', { memoryLimitBytes: 1048576 }],
    ['null', { memoryLimitBytes: null }],
  ])('accepts a body with %s', async (_label, body) => {
    await expect(validate(plainToInstance(SetMemoryLimitDto, body))).resolves.toEqual([]);
  });

  it.each([
    ['no limit', {}],
    ['zero', { memoryLimitBytes: 0 }],
    ['MiB sent as bytes', { memoryLimitBytes: 768 }],
    ['less than 1 MiB', { memoryLimitBytes: 1048575 }],
    ['a fraction', { memoryLimitBytes: 1.5 }],
    ['text', { memoryLimitBytes: '805306368' }],
    ['more than any node has', { memoryLimitBytes: 2 ** 60 }],
  ])('refuses a body with %s', async (_label, body) => {
    expect(await validate(plainToInstance(SetMemoryLimitDto, body))).not.toEqual([]);
  });
});
