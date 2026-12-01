import { Test, TestingModule } from '@nestjs/testing';
import { WebhookEventsProService } from '../webhook-events-pro.service';
import { WebhookDispatcherService } from '@app/webhooks/webhook-dispatcher.service';
import {
  WebhookEventType,
  PlacementActionStartedData,
  PlacementActionProposedData,
  getRequiredTierForEvent,
  Tier,
} from '@betterdb/shared';
import { LicenseService } from '@proprietary/licenses';

describe('WebhookEventsProService - dispatchPlacementActionStarted', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const data: PlacementActionStartedData = {
    actionId: 'action-1',
    kind: 'spread',
    mode: 'approve',
    approvedBy: 'ui',
    sourceShardId: 'a0000000',
    moves: [{ targetShardId: 'b0000000', targetAddr: '10.0.0.2:6379', slots: 10 }],
    slots: 10,
    message: 'Moving 10 slots off 10.0.0.1:6379 in 1 step: 10 to 10.0.0.2:6379.',
    timestamp: 1_700_000_000_000,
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

  it('is a Pro event', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_STARTED)).toBe(Tier.pro);
  });

  it('dispatches the action and its moves keyed to the connection', async () => {
    await service.dispatchPlacementActionStarted(data);

    const { connectionId, ...payload } = data;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_STARTED,
      { ...payload, metricType: 'placement_action', value: 10 },
      connectionId,
    );
  });

  it('skips the event without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementActionStarted(data);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});

describe('WebhookEventsProService - dispatchPlacementActionProposed', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const data: PlacementActionProposedData = {
    actionId: 'action-2',
    sourceShardId: 'a0000000',
    moves: [{ targetShardId: 'b0000000', targetAddr: '10.0.0.2:6379', slots: 10 }],
    slots: 10,
    message: 'Proposes moving 10 slots off 10.0.0.1:6379 in 1 step: 10 to 10.0.0.2:6379.',
    expiresAt: 1_700_001_800_000,
    timestamp: 1_700_000_000_000,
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

  it('is a Pro event', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_PROPOSED)).toBe(Tier.pro);
  });

  it('dispatches the proposal and its moves keyed to the connection', async () => {
    await service.dispatchPlacementActionProposed(data);

    const { connectionId, ...payload } = data;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_PROPOSED,
      { ...payload, metricType: 'placement_action', value: 10 },
      connectionId,
    );
  });

  it('skips the event without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementActionProposed(data);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});
