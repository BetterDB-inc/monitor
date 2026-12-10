import { hostname } from 'os';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import { REBALANCE_FOLLOW_MS } from '../../anomaly-detection/slot-rebalance-run';
import { PlacementRunnerService } from '../placement-runner.service';
import { PLACEMENT_GUARD_PING_MS } from '../placement-guard';

jest.mock('os', () => ({ ...jest.requireActual('os'), hostname: jest.fn(() => 'host-a') }));

describe('PlacementRunnerService', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('follows the slot moves for the anomaly service and ticks until the module stops', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn(), keepPingClients: jest.fn() };
    const activity = { record: jest.fn().mockResolvedValue(undefined) };
    const runner = new PlacementRunnerService(storage, anomaly as never, activity as never);
    const recover = jest.spyOn(runner, 'recover');
    const tick = jest.spyOn(runner, 'tick').mockResolvedValue(undefined);

    await runner.onModuleInit();

    expect(anomaly.setSlotMoveFollower).toHaveBeenCalledWith(runner);
    expect(recover).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(REBALANCE_FOLLOW_MS - 1);
    expect(tick).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(1);

    runner.onModuleDestroy();

    expect(anomaly.setSlotMoveFollower).toHaveBeenLastCalledWith(null);
    jest.advanceTimersByTime(REBALANCE_FOLLOW_MS * 3);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('runs the guard and the loop-delay histogram only while a step is guarded', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn(), keepPingClients: jest.fn() };
    const runner = new PlacementRunnerService(storage, anomaly as never, {} as never);
    jest.spyOn(runner, 'recover').mockResolvedValue(undefined);
    jest.spyOn(runner, 'tick').mockResolvedValue(undefined);
    const guard = jest.spyOn(runner, 'guard').mockResolvedValue(undefined);
    const histogram = (
      runner as unknown as { loopDelay: { enable: () => boolean; disable: () => boolean } }
    ).loopDelay;
    const enable = jest.spyOn(histogram, 'enable');
    const disable = jest.spyOn(histogram, 'disable');
    const guarding = (on: boolean) =>
      (runner as unknown as { onGuarded: (each: boolean) => void }).onGuarded(on);

    await runner.onModuleInit();
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);
    expect(guard).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();

    guarding(true);
    expect(enable).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);
    expect(guard).toHaveBeenCalledTimes(3);

    guarding(false);
    expect(disable).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledTimes(4);
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);
    expect(guard).toHaveBeenCalledTimes(4);

    guarding(true);
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS);
    expect(guard).toHaveBeenCalledTimes(5);
    await runner.onModuleDestroy();
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);

    expect(guard).toHaveBeenCalledTimes(5);
  });

  it('asks the proposer every 30 seconds until the module stops', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn(), keepPingClients: jest.fn() };
    const runner = new PlacementRunnerService(storage, anomaly as never, {} as never);
    jest.spyOn(runner, 'recover').mockResolvedValue(undefined);
    jest.spyOn(runner, 'tick').mockResolvedValue(undefined);
    jest.spyOn(runner, 'guard').mockResolvedValue(undefined);
    const propose = jest.spyOn(runner, 'propose').mockResolvedValue(undefined);

    await runner.onModuleInit();
    jest.advanceTimersByTime(30_000 - 1);
    expect(propose).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(propose).toHaveBeenCalledTimes(1);

    await runner.onModuleDestroy();
    jest.advanceTimersByTime(30_000 * 3);

    expect(propose).toHaveBeenCalledTimes(1);
  });

  it('starts no guard before the module starts or after it stopped', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn(), keepPingClients: jest.fn() };
    const runner = new PlacementRunnerService(storage, anomaly as never, {} as never);
    jest.spyOn(runner, 'recover').mockResolvedValue(undefined);
    jest.spyOn(runner, 'tick').mockResolvedValue(undefined);
    const guard = jest.spyOn(runner, 'guard').mockResolvedValue(undefined);
    jest.spyOn(runner, 'propose').mockResolvedValue(undefined);
    const guarding = (on: boolean) =>
      (runner as unknown as { onGuarded: (each: boolean) => void }).onGuarded(on);

    guarding(true);
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);
    expect(guard).not.toHaveBeenCalled();

    await runner.onModuleInit();
    await runner.onModuleDestroy();
    guarding(false);
    guarding(true);
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);

    expect(guard).not.toHaveBeenCalled();
  });

  it('writes the audit rows of the runner to the activity log', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const activity = { record: jest.fn().mockResolvedValue(undefined) };
    const runner = new PlacementRunnerService(storage, {} as never, activity as never);
    const input = {
      actor: { userId: 'u1', email: 'a@example.com', via: 'session' as const, tokenId: null },
      action: 'placement.action.start',
      statusCode: 200,
      ip: '',
    };

    (runner as unknown as { audit: (each: typeof input) => void }).audit(input);

    expect(activity.record).toHaveBeenCalledWith(input);
  });

  it('reads a stall that ends just before the event-loop lag is read', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const runner = new PlacementRunnerService(storage, {} as never, {} as never);
    const inside = runner as unknown as {
      loopDelay: { enable: () => void; disable: () => void };
      loopDelayMs: (reader: string) => number | Promise<number>;
    };
    inside.loopDelay.enable();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await inside.loopDelayMs('guard');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const until = performance.now() + 150;
    while (performance.now() < until);

    expect(await inside.loopDelayMs('guard')).toBeGreaterThan(100);
    inside.loopDelay.disable();
  });

  it('reads the event-loop lag without the 20 ms the histogram samples at', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const runner = new PlacementRunnerService(storage, {} as never, {} as never);
    const inside = runner as unknown as {
      loopDelay: { max: number; reset: () => void };
      loopDelayMs: (reader: string) => number | Promise<number>;
    };
    const reset = jest.fn();
    inside.loopDelay = { max: 95e6, reset };

    expect(await inside.loopDelayMs('guard')).toBe(75);
    expect(reset).toHaveBeenCalledTimes(1);

    inside.loopDelay = { max: 12e6, reset };
    expect(await inside.loopDelayMs('guard')).toBe(0);
  });

  it('keeps the lag one reader saw for the other until that one reads it', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const runner = new PlacementRunnerService(storage, {} as never, {} as never);
    const inside = runner as unknown as {
      loopDelay: { max: number; reset: () => void };
      loopDelayMs: (reader: string) => number | Promise<number>;
    };
    inside.loopDelay = { max: 0, reset: () => (inside.loopDelay.max = 0) };
    await inside.loopDelayMs('verify');

    inside.loopDelay.max = 170e6;
    expect(await inside.loopDelayMs('guard')).toBe(150);

    expect(await inside.loopDelayMs('verify')).toBe(150);
    expect(await inside.loopDelayMs('verify')).toBe(0);
    expect(await inside.loopDelayMs('guard')).toBe(0);
  });

  it('starts the guard without a lag from before it started', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn(), keepPingClients: jest.fn() };
    const runner = new PlacementRunnerService(storage, anomaly as never, {} as never);
    jest.spyOn(runner, 'recover').mockResolvedValue(undefined);
    jest.spyOn(runner, 'tick').mockResolvedValue(undefined);
    jest.spyOn(runner, 'propose').mockResolvedValue(undefined);
    jest.spyOn(runner, 'guard').mockResolvedValue(undefined);
    const inside = runner as unknown as {
      loopDelay: { max: number; reset: () => void; enable: () => void; disable: () => void };
      loopDelayMs: (reader: string) => number | Promise<number>;
      onGuarded: (each: boolean) => void;
    };
    inside.loopDelay = {
      max: 0,
      reset: () => (inside.loopDelay.max = 0),
      enable: () => undefined,
      disable: () => undefined,
    };
    await runner.onModuleInit();
    const read = (reader: string) => {
      const lag = inside.loopDelayMs(reader);
      jest.advanceTimersByTime(1);
      return lag;
    };

    inside.loopDelay.max = 170e6;
    await read('verify');
    inside.loopDelay.max = 120e6;
    inside.onGuarded(true);

    expect(await read('guard')).toBe(0);
    expect(await read('verify')).toBe(100);
    await runner.onModuleDestroy();
  });

  it('runs the loop-delay histogram while a move is verified, without the guard', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn(), keepPingClients: jest.fn() };
    const runner = new PlacementRunnerService(storage, anomaly as never, {} as never);
    jest.spyOn(runner, 'recover').mockResolvedValue(undefined);
    jest.spyOn(runner, 'tick').mockResolvedValue(undefined);
    jest.spyOn(runner, 'propose').mockResolvedValue(undefined);
    const guard = jest.spyOn(runner, 'guard').mockResolvedValue(undefined);
    const histogram = (
      runner as unknown as { loopDelay: { enable: () => boolean; disable: () => boolean } }
    ).loopDelay;
    const enable = jest.spyOn(histogram, 'enable');
    const disable = jest.spyOn(histogram, 'disable');
    const inside = runner as unknown as {
      onGuarded: (each: boolean) => void;
      onVerifying: (each: boolean) => void;
    };
    await runner.onModuleInit();

    inside.onVerifying(true);
    expect(enable).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(PLACEMENT_GUARD_PING_MS * 3);
    expect(guard).not.toHaveBeenCalled();

    inside.onGuarded(true);
    inside.onGuarded(false);
    expect(disable).not.toHaveBeenCalled();

    inside.onVerifying(false);
    expect(disable).toHaveBeenCalledTimes(1);
    await runner.onModuleDestroy();
  });

  it('stores PING baselines under the instance id and host, which survive a restart', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const license = { getInstanceId: () => 'instance-1' };
    const monitorIdOn = (host: string) => {
      jest.mocked(hostname).mockReturnValue(host);
      const runner = new PlacementRunnerService(
        storage,
        {} as never,
        {} as never,
        license as never,
      );
      return (runner as unknown as { monitorId: string }).monitorId;
    };

    expect(monitorIdOn('host-a')).toBe(monitorIdOn('host-a'));
    expect(monitorIdOn('host-a')).not.toBe(monitorIdOn('host-b'));
    expect(monitorIdOn('host-a')).toContain('instance-1');
  });
});
