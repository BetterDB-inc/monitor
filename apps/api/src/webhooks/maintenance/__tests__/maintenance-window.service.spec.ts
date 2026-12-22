import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import {
  MAX_MAINTENANCE_WINDOW_MS,
  MAX_OPEN_MAINTENANCE_WINDOWS,
  DeliveryStatus,
  WebhookEventType,
  maintenanceWindowCovers,
  maintenanceWindowEffectiveEnd,
  maintenanceWindowState,
  type MaintenanceWindow,
} from '@betterdb/shared';
import { MemoryAdapter } from '../../../storage/adapters/memory.adapter';
import type { ConnectionRegistry } from '../../../connections/connection-registry.service';
import { MAINTENANCE_REPLAY_SETTLE_MS, MaintenanceWindowService } from '../maintenance-window.service';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
/** Held openers go out this long after the last covering window stops. */
const SETTLE = MAINTENANCE_REPLAY_SETTLE_MS;

function window(overrides: Partial<MaintenanceWindow> = {}): MaintenanceWindow {
  return {
    id: 'mw-1',
    name: 'Upgrade',
    reason: null,
    connectionId: 'conn-1',
    events: [],
    startsAt: NOW - HOUR,
    endsAt: NOW + HOUR,
    endedAt: null,
    createdBy: null,
    createdAt: NOW - HOUR,
    updatedAt: NOW - HOUR,
    ...overrides,
  };
}

describe('maintenance window helpers', () => {
  it('derives the state from start, end and an early end', () => {
    expect(maintenanceWindowState(window({ startsAt: NOW + 1 }), NOW)).toBe('scheduled');
    expect(maintenanceWindowState(window(), NOW)).toBe('active');
    expect(maintenanceWindowState(window({ startsAt: NOW }), NOW)).toBe('active');
    expect(maintenanceWindowState(window({ endsAt: NOW }), NOW)).toBe('ended');
    expect(maintenanceWindowState(window({ endedAt: NOW - 1 }), NOW)).toBe('ended');
  });

  it('uses the earlier of endsAt and endedAt as the effective end', () => {
    expect(maintenanceWindowEffectiveEnd(window())).toBe(NOW + HOUR);
    expect(maintenanceWindowEffectiveEnd(window({ endedAt: NOW }))).toBe(NOW);
    expect(maintenanceWindowEffectiveEnd(window({ endedAt: NOW + 2 * HOUR }))).toBe(NOW + HOUR);
  });

  it('covers only active windows, the right connection and the listed events', () => {
    const down = WebhookEventType.INSTANCE_DOWN;
    expect(maintenanceWindowCovers(window(), down, 'conn-1', NOW)).toBe(true);
    expect(maintenanceWindowCovers(window(), down, 'conn-2', NOW)).toBe(false);
    expect(maintenanceWindowCovers(window(), down, undefined, NOW)).toBe(false);
    expect(maintenanceWindowCovers(window({ connectionId: null }), down, 'conn-2', NOW)).toBe(true);
    expect(maintenanceWindowCovers(window({ connectionId: null }), down, undefined, NOW)).toBe(true);
    expect(maintenanceWindowCovers(window({ events: [WebhookEventType.MEMORY_CRITICAL] }), down, 'conn-1', NOW)).toBe(
      false,
    );
    expect(maintenanceWindowCovers(window({ startsAt: NOW + 1 }), down, 'conn-1', NOW)).toBe(false);
  });
});

describe('MaintenanceWindowService', () => {
  let storage: MemoryAdapter;
  let registry: { getConfig: jest.Mock };
  let service: MaintenanceWindowService;
  let replay: jest.Mock;

  beforeEach(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    storage = new MemoryAdapter();
    await storage.initialize();
    registry = { getConfig: jest.fn().mockReturnValue({ id: 'conn-1' }) };
    service = new MaintenanceWindowService(storage, registry as unknown as ConnectionRegistry);
    replay = jest.fn().mockResolvedValue(true);
    service.setReplayHandler(replay);
    await service.refresh();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
  });

  const create = (overrides: Record<string, unknown> = {}) =>
    service.create({ name: 'Upgrade', connectionId: 'conn-1', endsAt: NOW + HOUR, ...overrides } as never, 'ops@example.com');

  describe('create', () => {
    it('starts now by default, records the creator and silences matching events at once', async () => {
      const created = await create({ reason: '  CHG-1  ', events: ['instance.down', 'instance.down'] });
      expect(created).toMatchObject({
        name: 'Upgrade',
        reason: 'CHG-1',
        connectionId: 'conn-1',
        events: ['instance.down'],
        startsAt: NOW,
        endsAt: NOW + HOUR,
        endedAt: null,
        createdBy: 'ops@example.com',
        state: 'active',
      });
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')?.id).toBe(created.id);
      expect(service.findSuppressing(WebhookEventType.MEMORY_CRITICAL, 'conn-1')).toBeNull();
    });

    it('stores a scheduled window that only silences once it starts', async () => {
      const created = await create({ startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR });
      expect(created.state).toBe('scheduled');
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')).toBeNull();
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1', NOW + HOUR)?.id).toBe(created.id);
    });

    it('covers every connection when connectionId is omitted', async () => {
      await create({ connectionId: undefined });
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'any')).not.toBeNull();
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, undefined)).not.toBeNull();
    });

    it('rejects a start in the past, an empty or reversed range and a window over 7 days', async () => {
      await expect(create({ startsAt: NOW - 10 * 60_000 })).rejects.toThrow(/past/);
      await expect(create({ startsAt: NOW + HOUR, endsAt: NOW + HOUR })).rejects.toThrow(/after startsAt/);
      await expect(create({ endsAt: NOW + MAX_MAINTENANCE_WINDOW_MS + 1 })).rejects.toThrow(/7 days/);
      await expect(create({ endsAt: NOW + MAX_MAINTENANCE_WINDOW_MS })).resolves.toBeDefined();
    });

    it('tolerates a few minutes of clock skew on the start', async () => {
      await expect(create({ startsAt: NOW - 60_000 })).resolves.toMatchObject({ state: 'active' });
    });

    it('rejects an unknown connection', async () => {
      registry.getConfig.mockReturnValue(null);
      await expect(create({ connectionId: 'ghost' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it(`caps open windows at ${MAX_OPEN_MAINTENANCE_WINDOWS}`, async () => {
      const repo = storage.getMaintenanceWindowRepository();
      for (let i = 0; i < MAX_OPEN_MAINTENANCE_WINDOWS; i++) {
        await repo.save(window({ id: `open-${i}` }));
      }
      await repo.save(window({ id: 'old', endsAt: NOW - 1 }));
      await expect(create()).rejects.toThrow(/At most 100/);
    });
  });

  describe('names', () => {
    it('rejects a blank name on create and update, leaving the stored name unchanged', async () => {
      await expect(service.create({ name: '   ', endsAt: NOW + HOUR } as never, null)).rejects.toThrow(BadRequestException);
      const created = await create();
      await expect(service.update(created.id, { name: '   ' } as never)).rejects.toThrow(BadRequestException);
      expect((await service.get(created.id)).name).toBe('Upgrade');
    });
  });

  describe('update, end and delete', () => {
    it('extends an active window and refuses to move its start', async () => {
      const created = await create();
      const extended = await service.update(created.id, { endsAt: NOW + 2 * HOUR, name: 'Longer' });
      expect(extended).toMatchObject({ endsAt: NOW + 2 * HOUR, name: 'Longer', state: 'active' });
      await expect(service.update(created.id, { startsAt: NOW + HOUR })).rejects.toThrow(/before the window starts/);
    });

    it('moves the start of a scheduled window', async () => {
      const created = await create({ startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR });
      const moved = await service.update(created.id, { startsAt: NOW + 30 * 60_000 });
      expect(moved.startsAt).toBe(NOW + 30 * 60_000);
    });

    it('refuses to end a window through update or to touch an ended one', async () => {
      const created = await create({ startsAt: NOW - 60_000 });
      await expect(service.update(created.id, { endsAt: NOW - 1 })).rejects.toThrow(/end it now/);
      await service.end(created.id);
      await expect(service.update(created.id, { name: 'x' })).rejects.toBeInstanceOf(ConflictException);
      await expect(service.end(created.id)).rejects.toBeInstanceOf(ConflictException);
    });

    it('ends a window early and stops silencing immediately', async () => {
      const created = await create();
      const ended = await service.end(created.id);
      expect(ended).toMatchObject({ endedAt: NOW, state: 'ended' });
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')).toBeNull();
    });

    it('cancels a scheduled window', async () => {
      const created = await create({ startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR });
      expect((await service.end(created.id)).state).toBe('ended');
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1', NOW + HOUR)).toBeNull();
    });

    it('deletes a window and 404s afterwards', async () => {
      const created = await create();
      await service.delete(created.id);
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')).toBeNull();
      await expect(service.get(created.id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.delete(created.id)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('list', () => {
    it('orders active, then scheduled, then the most recently ended', async () => {
      const repo = storage.getMaintenanceWindowRepository();
      await repo.save(window({ id: 'ended-old', startsAt: NOW - 5 * HOUR, endsAt: NOW - 4 * HOUR }));
      await repo.save(window({ id: 'ended-new', startsAt: NOW - 3 * HOUR, endsAt: NOW - 2 * HOUR }));
      await repo.save(window({ id: 'scheduled', startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR }));
      await repo.save(window({ id: 'active' }));

      expect((await service.list()).map((view) => view.id)).toEqual(['active', 'scheduled', 'ended-new', 'ended-old']);
      expect((await service.list('scheduled')).map((view) => view.id)).toEqual(['scheduled']);
    });

    it('returns at most 20 ended windows without a state filter', async () => {
      const repo = storage.getMaintenanceWindowRepository();
      for (let i = 0; i < 25; i++) {
        await repo.save(window({ id: `ended-${i}`, startsAt: NOW - 3 * HOUR + i, endsAt: NOW - HOUR + i }));
      }
      expect(await service.list()).toHaveLength(20);
      expect(await service.list('ended')).toHaveLength(25);
    });
  });

  describe('fail-open and refresh', () => {
    it('suppresses nothing until the first load succeeds', async () => {
      const failing = {
        getMaintenanceWindowRepository: () => ({ list: jest.fn().mockRejectedValue(new Error('down')) }),
      };
      const cold = new MaintenanceWindowService(failing as never);
      jest.spyOn((cold as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
      await cold.refresh();
      expect(cold.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')).toBeNull();
    });

    it('keeps the last good copy when a later refresh fails', async () => {
      await create();
      jest.spyOn(storage.getMaintenanceWindowRepository(), 'list').mockRejectedValueOnce(new Error('blip'));
      jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
      await service.refresh();
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')).not.toBeNull();
    });

    it('picks up windows written by another replica on refresh', async () => {
      await storage.getMaintenanceWindowRepository().save(window({ id: 'remote' }));
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')).toBeNull();
      await service.refresh();
      expect(service.findSuppressing(WebhookEventType.INSTANCE_DOWN, 'conn-1')?.id).toBe('remote');
    });
  });

  describe('replay of alerts that outlive the window', () => {
    const down = WebhookEventType.INSTANCE_DOWN;
    const up = WebhookEventType.INSTANCE_UP;

    it('sends a silenced opener that is still unresolved when the window ends, once, with the window attached', async () => {
      const created = await create();
      expect(service.evaluate(down, { message: 'down' }, 'conn-1', NOW)?.id).toBe(created.id);

      expect(await service.replayEnded(NOW + 30 * 60_000)).toBe(0);
      expect(replay).not.toHaveBeenCalled();

      expect(await service.replayEnded(NOW + HOUR)).toBe(0); // settling
      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(1);
      expect(replay).toHaveBeenCalledWith(
        down,
        {
          message: 'down',
          replayedAfterMaintenance: true,
          maintenanceWindow: { id: created.id, name: 'Upgrade', endedAt: NOW + HOUR },
        },
        'conn-1',
      );
      expect(await service.replayEnded(NOW + 2 * HOUR)).toBe(0);
      expect(replay).toHaveBeenCalledTimes(1);
    });

    it('forgets a silenced opener once its resolver arrives, and silences that resolver too', async () => {
      await create();
      expect(service.evaluate(WebhookEventType.WRITES_REJECTED, {}, 'conn-1', NOW)).not.toBeNull();
      expect(service.evaluate(WebhookEventType.WRITES_RECOVERED, {}, 'conn-1', NOW)).not.toBeNull();
      expect(service.pendingReplayCount()).toBe(0);
      expect(await service.replayEnded(NOW + HOUR)).toBe(0);
    });

    it('always sends the resolver of an opener that was sent before the window', async () => {
      expect(service.evaluate(down, {}, 'conn-1', NOW - 1)).toBeNull();
      service.settleOpener(down, 'conn-1', true);
      await create();
      // The incident instance.down opened must be able to close.
      expect(service.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
      // Only once: a later flap inside the window is silenced again.
      expect(service.evaluate(down, {}, 'conn-1', NOW)).not.toBeNull();
      expect(service.evaluate(up, {}, 'conn-1', NOW)).not.toBeNull();
    });

    it('keeps the sent-opener record when an escalated opener is silenced inside the window', async () => {
      const rejected = WebhookEventType.WRITES_REJECTED;
      const recovered = WebhookEventType.WRITES_RECOVERED;
      expect(service.evaluate(rejected, {}, 'conn-1', NOW - 1)).toBeNull();
      service.settleOpener(rejected, 'conn-1', true);
      await create();
      expect(service.evaluate(rejected, { escalated: true }, 'conn-1', NOW)).not.toBeNull();
      expect(service.evaluate(recovered, {}, 'conn-1', NOW)).toBeNull();
      expect(service.pendingReplayCount()).toBe(0);
    });

    it('silences the recovery of an opener first seen inside the window, with nothing to replay', async () => {
      await create();
      expect(service.evaluate(WebhookEventType.WRITES_REJECTED, {}, 'conn-1', NOW)).not.toBeNull();
      expect(service.evaluate(WebhookEventType.WRITES_RECOVERED, {}, 'conn-1', NOW)).not.toBeNull();
      expect(await service.replayEnded(NOW + HOUR)).toBe(0);
    });

    it('replays an escalated opener that is still open when the window ends', async () => {
      const rejected = WebhookEventType.WRITES_REJECTED;
      service.evaluate(rejected, {}, 'conn-1', NOW - 1);
      service.settleOpener(rejected, 'conn-1', true);
      await create();
      service.evaluate(rejected, { escalated: true }, 'conn-1', NOW);
      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(1);
      expect(replay).toHaveBeenCalledWith(
        rejected,
        expect.objectContaining({ escalated: true, replayedAfterMaintenance: true }),
        'conn-1',
      );
    });

    it('does not count an opener as sent until the dispatcher marks it', async () => {
      expect(service.evaluate(down, {}, 'conn-1', NOW - 1)).toBeNull();
      service.settleOpener(down, 'conn-1', false);
      await create();
      expect(service.evaluate(up, {}, 'conn-1', NOW)).not.toBeNull();
    });

    it('does not track events that open nothing', async () => {
      await create();
      expect(service.evaluate(WebhookEventType.MEMORY_CRITICAL, {}, 'conn-1', NOW)).not.toBeNull();
      expect(service.pendingReplayCount()).toBe(0);
    });

    it('keeps openers per connection', async () => {
      await create({ connectionId: undefined });
      service.evaluate(down, {}, 'conn-1', NOW);
      service.evaluate(down, {}, 'conn-2', NOW);
      service.evaluate(up, {}, 'conn-1', NOW);
      expect(service.pendingReplayCount()).toBe(1);
      await service.replayEnded(NOW + HOUR + SETTLE);
      expect(replay).toHaveBeenCalledWith(down, expect.any(Object), 'conn-2');
    });

    it('names the overlapping window that ends last and waits for it', async () => {
      await create();
      const overlap = await create({ name: 'Overlap', endsAt: NOW + 3 * HOUR });
      expect(service.evaluate(down, {}, 'conn-1', NOW)?.id).toBe(overlap.id);

      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(0);
      expect(await service.replayEnded(NOW + 3 * HOUR + SETTLE)).toBe(1);
    });

    it('waits when the window it was silenced by ends but a later one still covers it', async () => {
      await create();
      service.evaluate(down, {}, 'conn-1', NOW);
      await create({ name: 'Follow-up', startsAt: NOW + 30 * 60_000, endsAt: NOW + 2 * HOUR });

      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(0);
      expect(await service.replayEnded(NOW + 2 * HOUR + SETTLE)).toBe(1);
      expect(replay.mock.calls[0][1]).toMatchObject({ maintenanceWindow: { name: 'Follow-up' } });
    });

    it('replays after the settle period when a window is ended or deleted by hand', async () => {
      const ended = await create();
      service.evaluate(down, {}, 'conn-1', NOW);
      await service.end(ended.id, NOW + 1);
      await service.lastReplay;
      expect(replay).not.toHaveBeenCalled();
      expect(await service.replayEnded(NOW + 1 + SETTLE)).toBe(1);

      const deleted = await create();
      service.evaluate(WebhookEventType.FAILOVER_STARTED, {}, 'conn-1', NOW + 2);
      await service.delete(deleted.id, NOW + 3);
      await service.lastReplay;
      expect(replay).toHaveBeenCalledTimes(1);
      expect(await service.replayEnded(NOW + 3 + SETTLE)).toBe(1);
      expect(replay).toHaveBeenCalledTimes(2);
      expect(replay).toHaveBeenLastCalledWith(WebhookEventType.FAILOVER_STARTED, expect.any(Object), 'conn-1');
    });

    it('drops a held-back alert whose replay fails instead of retrying it forever', async () => {
      await create();
      replay.mockRejectedValueOnce(new Error('dispatch failed'));
      jest.spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
      service.evaluate(down, {}, 'conn-1', NOW);
      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(0);
      expect(service.pendingReplayCount()).toBe(0);
    });
  });

  describe('replay claims, coverage and window writes', () => {
    const down = WebhookEventType.INSTANCE_DOWN;
    const up = WebhookEventType.INSTANCE_UP;

    it('does not replay an opener that recovered while an earlier replay was being sent', async () => {
      await create({ connectionId: undefined });
      service.evaluate(down, { node: 'a' }, 'conn-1', NOW);
      service.evaluate(down, { node: 'b' }, 'conn-2', NOW);
      replay.mockImplementation(async (_event: unknown, data: { node: string }) => {
        // conn-2 recovers inside the (still covering at NOW) window while conn-1's replay is in flight.
        if (data.node === 'a') expect(service.evaluate(up, {}, 'conn-2', NOW)).not.toBeNull();
        return true;
      });

      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(1);
      expect(replay).toHaveBeenCalledTimes(1);
      expect(replay.mock.calls[0][2]).toBe('conn-1');
    });

    it('sends each held opener once when two replays overlap', async () => {
      await create();
      service.evaluate(down, {}, 'conn-1', NOW);
      const [first, second] = await Promise.all([
        service.replayEnded(NOW + HOUR + SETTLE),
        service.replayEnded(NOW + HOUR + SETTLE),
      ]);
      expect(first + second).toBe(1);
      expect(replay).toHaveBeenCalledTimes(1);
    });

    it('releases an opener whose window another replica deleted, once the list reloads', async () => {
      const created = await create();
      service.evaluate(down, {}, 'conn-1', NOW);
      await storage.getMaintenanceWindowRepository().delete(created.id);
      expect(await service.replayEnded(NOW + 60_000)).toBe(0); // cache still has it
      await service.refresh();
      expect(await service.replayEnded(NOW + 60_000)).toBe(0); // settle starts now
      expect(await service.replayEnded(NOW + 60_000 + SETTLE)).toBe(1);
      expect(replay.mock.calls[0][1]).toMatchObject({
        maintenanceWindow: { id: created.id, endedAt: NOW + 60_000 },
      });
    });

    it('releases an opener whose event an edit removed from the window, unless another window covers it', async () => {
      const created = await create();
      const other = await create({ events: [down], endsAt: NOW + 30 * 60_000 });
      service.evaluate(down, {}, 'conn-1', NOW);
      await service.update(created.id, { events: [WebhookEventType.MEMORY_CRITICAL] });
      expect(await service.replayEnded(NOW + 60_000)).toBe(0); // `other` still covers it
      await service.end(other.id, NOW + 60_000);
      expect(await service.replayEnded(NOW + 60_000 + SETTLE)).toBe(1);
    });

    it('rejects a window that has already ended, and dates a Date cannot hold', async () => {
      await expect(create({ startsAt: NOW - 60_000, endsAt: NOW - 1 })).rejects.toThrow(/future/);
      await expect(
        create({ startsAt: 8_640_000_000_000_000, endsAt: 8_640_000_000_000_001 }),
      ).rejects.toThrow(/valid dates/);
      expect(await storage.getMaintenanceWindowRepository().list()).toHaveLength(0);
    });

    it('applies its own writes to the cache even when the reload after them fails', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const list = jest
        .spyOn(storage.getMaintenanceWindowRepository(), 'list')
        .mockResolvedValueOnce([]) // create's open-window count
        .mockRejectedValue(new Error('db down')); // every reload after a write
      const created = await create();
      expect(service.findSuppressing(down, 'conn-1')?.id).toBe(created.id);
      await service.end(created.id, NOW + 1);
      expect(service.findSuppressing(down, 'conn-1', NOW + 1)).toBeNull();
      list.mockRestore();
    });

    it('does not let a stale edit reopen an ended window or recreate a deleted one', async () => {
      const repo = storage.getMaintenanceWindowRepository();
      const created = await create();
      const stale = await repo.get(created.id);
      await service.end(created.id, NOW + 1);
      // The edit read the row before the end landed.
      jest.spyOn(repo, 'get').mockResolvedValueOnce(stale);
      await expect(service.update(created.id, { name: 'Renamed' })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect((await repo.get(created.id))?.endedAt).toBe(NOW + 1);

      const second = await create();
      const staleSecond = await repo.get(second.id);
      await service.delete(second.id);
      jest.spyOn(repo, 'get').mockResolvedValueOnce(staleSecond);
      await expect(service.update(second.id, { name: 'Renamed' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(await repo.get(second.id)).toBeNull();
    });

    it('returns from end before held-back alerts finish sending', async () => {
      const created = await create();
      service.evaluate(down, {}, 'conn-1', NOW);
      let release: (value: boolean) => void = () => undefined;
      replay.mockReturnValue(new Promise<boolean>((resolve) => (release = resolve)));
      await expect(service.end(created.id, NOW + 1)).resolves.toMatchObject({ state: 'ended' });
      const replaying = service.replayEnded(NOW + 1 + SETTLE);
      expect(replay).toHaveBeenCalledTimes(1);
      release(true);
      await expect(replaying).resolves.toBe(1);
    });

    it('cancels a held opener whose recovery is reported during the settle period, and silences the recovery', async () => {
      const created = await create();
      service.evaluate(WebhookEventType.WRITES_REJECTED, {}, 'conn-1', NOW);
      await service.end(created.id, NOW + 1);
      expect(await service.replayEnded(NOW + 15_000)).toBe(0);

      // writes.recovered is reported a quiet period later, after the window ended.
      const recovered = service.evaluate(WebhookEventType.WRITES_RECOVERED, {}, 'conn-1', NOW + 61_000);
      expect(recovered?.id).toBe(created.id);
      expect(service.pendingReplayCount()).toBe(0);
      expect(await service.replayEnded(NOW + 1 + SETTLE)).toBe(0);
      expect(replay).not.toHaveBeenCalled();
    });

    it('silences the recovery of a held opener even when the window lists only the opener', async () => {
      await create({ events: [down] });
      expect(service.evaluate(down, {}, 'conn-1', NOW)).not.toBeNull();
      expect(service.evaluate(up, {}, 'conn-1', NOW + 1)).not.toBeNull();
      expect(service.pendingReplayCount()).toBe(0);
    });

    it('sends a recovery after the window when its opener was never held', async () => {
      const created = await create();
      await service.end(created.id, NOW + 1);
      expect(service.evaluate(up, {}, 'conn-1', NOW + 2)).toBeNull();
    });

    it('advances the version even when the competing write shares its millisecond', async () => {
      const repo = storage.getMaintenanceWindowRepository();
      const created = await create();
      const stale = await repo.get(created.id);
      // Same millisecond as the row's own updatedAt.
      await service.end(created.id, stale!.updatedAt);
      expect((await repo.get(created.id))!.updatedAt).toBe(stale!.updatedAt + 1);
      jest.spyOn(repo, 'get').mockResolvedValueOnce(stale);
      await expect(service.update(created.id, { name: 'Renamed' }, stale!.updatedAt)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect((await repo.get(created.id))?.endedAt).toBe(stale!.updatedAt);
    });

    it('refuses a manual retry only while the suppressed opener is held', async () => {
      await create();
      service.evaluate(down, { message: 'down' }, 'conn-1', NOW);
      expect(service.isHeld(down, { message: 'down' }, 'conn-1')).toBe(true);
      expect(service.isHeld(down, {}, 'conn-2')).toBe(false);
      expect(service.isHeld(WebhookEventType.MEMORY_CRITICAL, {}, 'conn-1')).toBe(false);
      await service.replayEnded(NOW + HOUR + SETTLE);
      expect(service.isHeld(down, {}, 'conn-1')).toBe(false);
    });
  });

  describe('replication divergence, per replica', () => {
    const divergence = WebhookEventType.REPLICATION_DIVERGENCE;
    const recovered = WebhookEventType.REPLICATION_RECOVERED;
    const r1 = { replica: '10.0.0.1:6379' };
    const r2 = { replica: '10.0.0.2:6379' };

    it("one replica's recovery does not cancel another replica's held divergence", async () => {
      // R1 paged before the window.
      expect(service.evaluate(divergence, r1, 'primary', NOW - 1)).toBeNull();
      service.settleOpener(divergence, 'primary', true, r1);
      await create({ connectionId: 'primary' });
      // R2 diverges inside the window and is held.
      expect(service.evaluate(divergence, r2, 'primary', NOW)).not.toBeNull();

      // R1 recovers inside the window: sent (its incident must close), R2 still held.
      expect(service.evaluate(recovered, r1, 'primary', NOW)).toBeNull();
      expect(service.pendingReplayCount()).toBe(1);

      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(1);
      expect(replay).toHaveBeenCalledWith(divergence, expect.objectContaining(r2), 'primary');
    });

    it("one replica's recovery does not consume another replica's delivered mark", async () => {
      expect(service.evaluate(divergence, r1, 'primary', NOW - 1)).toBeNull();
      service.settleOpener(divergence, 'primary', true, r1);
      await create({ connectionId: 'primary' });
      expect(service.evaluate(divergence, r2, 'primary', NOW)).not.toBeNull();

      // R2 recovers first: silenced, like its opener.
      expect(service.evaluate(recovered, r2, 'primary', NOW)).not.toBeNull();
      // R1's recovery still goes out.
      expect(service.evaluate(recovered, r1, 'primary', NOW)).toBeNull();
      expect(await service.replayEnded(NOW + HOUR + SETTLE)).toBe(0);
    });
  });

  describe('in-flight openers', () => {
    const down = WebhookEventType.INSTANCE_DOWN;
    const up = WebhookEventType.INSTANCE_UP;

    it('sends the resolver of an opener that has not settled yet', async () => {
      expect(service.evaluate(down, {}, 'conn-1', NOW - 1)).toBeNull();
      await create();
      expect(service.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
    });

    it('counts several in-flight openers for one key', async () => {
      service.evaluate(down, {}, 'conn-1', NOW - 1);
      service.evaluate(down, {}, 'conn-1', NOW - 1);
      service.settleOpener(down, 'conn-1', false);
      await create();
      expect(service.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
    });
  });

  describe('lifecycle state rebuilt on startup', () => {
    const down = WebhookEventType.INSTANCE_DOWN;
    const up = WebhookEventType.INSTANCE_UP;
    let restarted: MaintenanceWindowService;

    afterEach(() => restarted?.onModuleDestroy());

    async function record(
      eventType: WebhookEventType,
      status: DeliveryStatus,
      at: number,
      responseBody?: string,
    ): Promise<void> {
      const spy = jest.spyOn(Date, 'now').mockReturnValue(at);
      const webhook = await storage.createWebhook({
        name: 'hook',
        url: 'https://example.com/h',
        enabled: true,
        events: [eventType],
      } as never);
      await storage.createDelivery({
        webhookId: webhook.id,
        eventType,
        payload: { event: eventType, timestamp: at, data: { message: 'x' } },
        status,
        attempts: 0,
        responseBody,
        connectionId: 'conn-1',
      });
      spy.mockReturnValue(NOW);
    }

    async function restart(at: number = NOW): Promise<void> {
      jest.spyOn(Date, 'now').mockReturnValue(at);
      restarted = new MaintenanceWindowService(storage, registry as unknown as ConnectionRegistry);
      restarted.setReplayHandler(replay);
      await restarted.onModuleInit();
    }

    const suppressedBody = (id: string) => `Suppressed by maintenance window "Upgrade" (${id})`;

    it('holds a stored silenced opener and replays it when its window ends', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW, suppressedBody(created.id));
      await restart();
      expect(restarted.pendingReplayCount()).toBe(1);
      expect(await restarted.replayEnded(NOW + HOUR + SETTLE)).toBe(1);
      expect(replay).toHaveBeenCalledWith(
        down,
        expect.objectContaining({ message: 'x', replayedAfterMaintenance: true }),
        'conn-1',
      );
    });

    it('holds nothing when the silenced opener was followed by its resolver', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW - 2, suppressedBody(created.id));
      await record(up, DeliveryStatus.SUPPRESSED, NOW - 1, suppressedBody(created.id));
      await restart();
      expect(restarted.pendingReplayCount()).toBe(0);
      expect(await restarted.replayEnded(NOW + HOUR)).toBe(0);
      expect(replay).not.toHaveBeenCalled();
    });

    it('sends the resolver of an opener that was delivered before the window', async () => {
      await record(down, DeliveryStatus.SUCCESS, NOW - 1);
      await create();
      await restart();
      expect(restarted.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
    });

    it('keeps the delivered mark when an escalated opener was suppressed after it paged', async () => {
      await record(down, DeliveryStatus.SUCCESS, NOW - 2);
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW - 1, suppressedBody(created.id));
      await restart();
      expect(restarted.pendingReplayCount()).toBe(1);
      // the recovery must go out so the incident opened before the window can close
      expect(restarted.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
      expect(restarted.pendingReplayCount()).toBe(0);
    });

    it('sends the resolver of an opener delivered more than 7 days before the restart', async () => {
      await record(down, DeliveryStatus.SUCCESS, NOW - 8 * 24 * HOUR);
      await create();
      await restart();
      expect(restarted.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
    });

    it('forgets an opener whose resolver is newer', async () => {
      await record(down, DeliveryStatus.SUCCESS, NOW - 3);
      await record(up, DeliveryStatus.SUCCESS, NOW - 2);
      await create();
      await restart();
      expect(restarted.evaluate(up, {}, 'conn-1', NOW)?.id).toBeDefined();
    });

    it('holds a restored opener while the window list cannot be loaded, then replays after the window ends', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW, suppressedBody(created.id));
      const list = jest
        .spyOn(storage.getMaintenanceWindowRepository(), 'list')
        .mockRejectedValue(new Error('db down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await restart();

      expect(restarted.pendingReplayCount()).toBe(1);
      expect(await restarted.replayEnded(NOW + 60_000)).toBe(0);
      expect(replay).not.toHaveBeenCalled();

      list.mockRestore();
      await restarted.refresh();
      expect(await restarted.replayEnded(NOW + 60_000)).toBe(0);
      expect(await restarted.replayEnded(NOW + HOUR + SETTLE)).toBe(1);
    });

    it('does not restore an opener that was already replayed', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW - 2, suppressedBody(created.id));
      await record(down, DeliveryStatus.SUCCESS, NOW - 1); // the replay after the window
      await restart();
      expect(restarted.pendingReplayCount()).toBe(0);
      expect(await restarted.replayEnded(NOW + 2 * HOUR)).toBe(0);
      // still open and delivered: its recovery goes out
      expect(restarted.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
    });

    it('orders by event time, so a suppressed row inserted late does not outlive its resolver', async () => {
      const created = await create();
      await record(up, DeliveryStatus.SUCCESS, NOW - 1);
      // Retried from the storage buffer: inserted after the resolver, but happened before it.
      const spy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
      const webhook = await storage.createWebhook({
        name: 'hook',
        url: 'https://example.com/h',
        enabled: true,
        events: [down],
      } as never);
      await storage.createDelivery({
        webhookId: webhook.id,
        eventType: down,
        payload: { event: down, timestamp: NOW - 2, data: { message: 'x' } },
        status: DeliveryStatus.SUPPRESSED,
        attempts: 0,
        responseBody: suppressedBody(created.id),
        connectionId: 'conn-1',
      });
      spy.mockRestore();
      await restart();
      expect(restarted.pendingReplayCount()).toBe(0);
    });

    it('rebuilds divergence per replica', async () => {
      const created = await create();
      const spy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
      const webhook = await storage.createWebhook({
        name: 'hook',
        url: 'https://example.com/h',
        enabled: true,
        events: [WebhookEventType.REPLICATION_DIVERGENCE],
      } as never);
      const save = (eventType: WebhookEventType, replica: string, at: number, status: DeliveryStatus) =>
        storage.createDelivery({
          webhookId: webhook.id,
          eventType,
          payload: { event: eventType, timestamp: at, data: { replica } },
          status,
          attempts: 0,
          responseBody: status === DeliveryStatus.SUPPRESSED ? suppressedBody(created.id) : undefined,
          connectionId: 'conn-1',
        });
      await save(WebhookEventType.REPLICATION_DIVERGENCE, 'r1', NOW - 3, DeliveryStatus.SUCCESS);
      await save(WebhookEventType.REPLICATION_DIVERGENCE, 'r2', NOW - 2, DeliveryStatus.SUPPRESSED);
      // r1 recovered: must not clear r2's held opener.
      await save(WebhookEventType.REPLICATION_RECOVERED, 'r1', NOW - 1, DeliveryStatus.SUCCESS);
      spy.mockRestore();
      await restart();
      expect(restarted.pendingReplayCount()).toBe(1);
      expect(restarted.isHeld(WebhookEventType.REPLICATION_DIVERGENCE, { replica: 'r2' }, 'conn-1')).toBe(true);
    });

    it('replays on the first tick an opener whose window ended during downtime', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW, suppressedBody(created.id));
      await restart(NOW + 2 * HOUR);
      expect(await restarted.replayEnded(NOW + 2 * HOUR)).toBe(1);
    });

    it('waits the settle period from startup when the window was deleted before the restart', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW, suppressedBody(created.id));
      await storage.getMaintenanceWindowRepository().delete(created.id);

      const boot = NOW + 30 * 60_000; // silenced long before the restart
      await restart(boot);
      expect(await restarted.replayEnded(boot)).toBe(0);
      expect(await restarted.replayEnded(boot + SETTLE - 1)).toBe(0);
      expect(replay).not.toHaveBeenCalled();
      expect(await restarted.replayEnded(boot + SETTLE)).toBe(1);
    });

    it('cancels that opener when its recovery arrives while it settles', async () => {
      const created = await create();
      await record(down, DeliveryStatus.SUPPRESSED, NOW, suppressedBody(created.id));
      await storage.getMaintenanceWindowRepository().delete(created.id);

      const boot = NOW + 30 * 60_000;
      await restart(boot);
      expect(await restarted.replayEnded(boot)).toBe(0);
      expect(restarted.evaluate(up, {}, 'conn-1', boot + 60_000)).not.toBeNull();
      expect(await restarted.replayEnded(boot + SETTLE)).toBe(0);
      expect(replay).not.toHaveBeenCalled();
    });

    it('settles from the end of the last window that covered the opener, not the one it names', async () => {
      const named = await create();
      const followUp = await create({ name: 'Follow-up', startsAt: NOW + 1, endsAt: NOW + 2 * HOUR });
      await create({ name: 'Other events', events: [up], endsAt: NOW + 2 * HOUR + 5_000 });
      await record(down, DeliveryStatus.SUPPRESSED, NOW, suppressedBody(named.id));

      const boot = NOW + 2 * HOUR + 10_000; // 10s after the follow-up ended
      await restart(boot);
      expect(await restarted.replayEnded(boot)).toBe(0);
      expect(await restarted.replayEnded(NOW + 2 * HOUR + SETTLE)).toBe(1);
      expect(replay.mock.calls[0][1]).toMatchObject({
        maintenanceWindow: { id: followUp.id, endedAt: NOW + 2 * HOUR },
      });
    });

    it('does not suppress resolvers, and warns, when the rebuild query fails', async () => {
      await create();
      jest.spyOn(storage, 'getLatestLifecycleDeliveries').mockRejectedValue(new Error('db down'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await restart();
      expect(restarted.evaluate(up, {}, 'conn-1', NOW)).toBeNull();
      expect(warn).toHaveBeenCalled();
    });
  });
});
