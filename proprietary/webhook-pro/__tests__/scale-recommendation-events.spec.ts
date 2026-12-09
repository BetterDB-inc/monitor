import { Test, TestingModule } from '@nestjs/testing';
import { WebhookEventsProService } from '../webhook-events-pro.service';
import { WebhookDispatcherService } from '@app/webhooks/webhook-dispatcher.service';
import {
  WebhookEventType,
  getRequiredTierForEvent,
  Tier,
  type ScaleRecommendationClearedWebhookData,
  type ScaleRecommendationWebhookData,
} from '@betterdb/shared';
import { LicenseService } from '@proprietary/licenses';

describe('WebhookEventsProService - scaling recommendation events', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock; dispatchScopedCopies: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const data: ScaleRecommendationWebhookData = {
    clusterId: 'seed',
    clusterName: 'orders',
    direction: 'out',
    currentShards: 3,
    targetShards: 5,
    uncappedTarget: 5,
    rules: ['cpu'],
    cpu: { avg: 0.75, max: 0.8 },
    memory: { avg: null, max: null },
    link: 'https://monitor.example.com/cluster?connection=seed',
    message: 'orders: Add 2 shards (3 to 5).',
    timestamp: 1_700_000_000_000,
    instance: { host: '10.0.0.1', port: 6379 },
    connectionId: 'seed',
    alsoScopedTo: ['member-1', 'member-2'],
  };

  beforeEach(async () => {
    webhookDispatcher = {
      dispatchEvent: jest.fn().mockResolvedValue(true),
      dispatchScopedCopies: jest.fn().mockResolvedValue(true),
    };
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

  it('are Pro events', () => {
    expect(getRequiredTierForEvent(WebhookEventType.SCALE_RECOMMENDED)).toBe(Tier.pro);
    expect(getRequiredTierForEvent(WebhookEventType.SCALE_RECOMMENDATION_CLEARED)).toBe(Tier.pro);
  });

  it('files the event under the seed and copies it to the webhooks of the other members', async () => {
    await service.dispatchScaleRecommended(data);
    const { connectionId, alsoScopedTo, ...payload } = data;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.SCALE_RECOMMENDED,
      payload,
      connectionId,
    );
    expect(webhookDispatcher.dispatchScopedCopies).toHaveBeenCalledWith(
      WebhookEventType.SCALE_RECOMMENDED,
      payload,
      alsoScopedTo,
    );
  });

  it('sends the cleared event with its reason', async () => {
    const cleared: ScaleRecommendationClearedWebhookData = {
      ...data,
      reason: 'acted_on',
      shardsAfter: 5,
    };
    await service.dispatchScaleRecommendationCleared(cleared);
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.SCALE_RECOMMENDATION_CLEARED,
      expect.objectContaining({ reason: 'acted_on', shardsAfter: 5 }),
      'seed',
    );
  });

  it('carries the direction of a scale-in recommendation, and the scale-out reason it cleared on', async () => {
    const scaleIn: ScaleRecommendationClearedWebhookData = {
      ...data,
      direction: 'in',
      currentShards: 5,
      targetShards: 4,
      uncappedTarget: 4,
      rules: ['cpu', 'memory'],
      cpu: { avg: 0.3, max: 0.35 },
      memory: { avg: 0.3, max: 0.35 },
      reason: 'scale_out',
      shardsAfter: null,
      message:
        'orders: the cluster now needs more shards, so the recommendation to remove one is cleared.',
    };
    await service.dispatchScaleRecommendationCleared(scaleIn);
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.SCALE_RECOMMENDATION_CLEARED,
      expect.objectContaining({ direction: 'in', targetShards: 4, reason: 'scale_out' }),
      'seed',
    );
  });

  it('sends nothing on Community', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchScaleRecommended(data);
    await service.dispatchScaleRecommendationCleared({ ...data, reason: 'cleared', shardsAfter: null });
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
    expect(webhookDispatcher.dispatchScopedCopies).not.toHaveBeenCalled();
  });
});
