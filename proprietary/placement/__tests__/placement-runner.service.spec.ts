import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import { REBALANCE_FOLLOW_MS } from '../../anomaly-detection/slot-rebalance-run';
import { PlacementRunnerService } from '../placement-runner.service';

describe('PlacementRunnerService', () => {
  afterEach(() => jest.useRealTimers());

  it('follows the slot moves for the anomaly service and ticks until the module stops', async () => {
    jest.useFakeTimers();
    const storage = new MemoryAdapter();
    await storage.initialize();
    const anomaly = { setSlotMoveFollower: jest.fn() };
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
});
