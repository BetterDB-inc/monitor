import { Test, TestingModule } from '@nestjs/testing';
import { WebhookEventsProService } from '../webhook-events-pro.service';
import { WebhookDispatcherService } from '@app/webhooks/webhook-dispatcher.service';
import {
  PRO_EVENTS,
  WebhookEventType,
  PlacementActionStoppedData,
  getRequiredTierForEvent,
  Tier,
} from '@betterdb/shared';
import { LicenseService } from '@proprietary/licenses';

describe('WebhookEventsProService - dispatchPlacementActionStopped', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const data: PlacementActionStoppedData = {
    actionId: 'action-1',
    kind: 'spread',
    mode: 'approve',
    approvedBy: 'ui',
    state: 'failed',
    reason: 'ERR Target node is busy',
    sourceShardId: 'a0000000',
    moves: [
      { targetShardId: 'b0000000', targetAddr: '10.0.0.2:6379', slots: 10, state: 'done' },
      {
        targetShardId: 'c0000000',
        targetAddr: '10.0.0.3:6379',
        slots: 12,
        state: 'failed',
        message: 'ERR Target node is busy',
      },
    ],
    slots: 22,
    slotsMoved: 10,
    message:
      'Slot move off 10.0.0.1:6379 failed after moving 10 of 22 slots: 10 to 10.0.0.2:6379 moved, 12 to 10.0.0.3:6379 failed. ERR Target node is busy',
    startedAt: 1_700_000_000_000,
    timestamp: 1_700_000_300_000,
    instance: { host: '10.0.0.1', port: 6379 },
    connectionId: 'conn-7',
  };

  beforeEach(async () => {
    webhookDispatcher = { dispatchEvent: jest.fn().mockResolvedValue(undefined) };
    licenseService = { getLicenseTier: jest.fn().mockReturnValue('pro') };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookEventsProService,
        { provide: WebhookDispatcherService, useValue: webhookDispatcher },
        { provide: LicenseService, useValue: licenseService },
      ],
    }).compile();
    service = module.get(WebhookEventsProService);
  });

  it('is a Pro event, listed with the started one', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_STOPPED)).toBe(Tier.pro);
    expect(PRO_EVENTS).toContain(WebhookEventType.PLACEMENT_ACTION_STOPPED);
    expect(WebhookEventType.PLACEMENT_ACTION_STOPPED).toBe('placement.action.stopped');
  });

  it('dispatches how far the move got, with the slots moved as its value', async () => {
    await service.dispatchPlacementActionStopped(data);

    const { connectionId, ...payload } = data;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_STOPPED,
      { ...payload, metricType: 'placement_action', value: 10 },
      connectionId,
    );
  });

  it('skips the event without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementActionStopped(data);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});
