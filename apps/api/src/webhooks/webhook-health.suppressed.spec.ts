import { DeliveryStatus, WebhookEventType, type Webhook, type WebhookDelivery } from '@betterdb/shared';
import type { StoragePort } from '../common/interfaces/storage-port.interface';
import { WebhookHealthService } from './webhook-health.service';
import type { WebhooksService } from './webhooks.service';
import { WebhooksController } from './webhooks.controller';

const webhook = { id: 'wh-1', name: 'Ops', enabled: true } as Webhook;

function delivery(overrides: Partial<WebhookDelivery>): WebhookDelivery {
  return {
    id: `d-${Math.random()}`,
    webhookId: webhook.id,
    eventType: WebhookEventType.INSTANCE_DOWN,
    payload: { event: WebhookEventType.INSTANCE_DOWN, timestamp: 0, data: {} },
    status: DeliveryStatus.SUCCESS,
    attempts: 1,
    createdAt: 0,
    ...overrides,
  } as WebhookDelivery;
}

describe('WebhookHealthService with suppressed deliveries', () => {
  it('does not count suppressed deliveries against a webhook', async () => {
    const storage = {
      getDeliveriesByWebhook: jest.fn().mockResolvedValue([
        ...Array.from({ length: 60 }, (_, i) =>
          delivery({ status: DeliveryStatus.SUPPRESSED, createdAt: 100 + i }),
        ),
        ...Array.from({ length: 3 }, (_, i) => delivery({ status: DeliveryStatus.SUCCESS, createdAt: i })),
      ]),
    };
    const service = new WebhookHealthService(
      storage as unknown as StoragePort,
      {} as unknown as WebhooksService,
    );

    const metrics = await service.checkWebhookHealth(webhook);

    expect(metrics.totalDeliveries).toBe(3);
    expect(metrics.successRate).toBe(1);
    expect(metrics.isHealthy).toBe(true);
  });
});

describe('WebhooksController deliveries status filter', () => {
  it('passes the status query through to the service', async () => {
    const service = {
      getWebhook: jest.fn().mockResolvedValue(webhook),
      getDeliveries: jest.fn().mockResolvedValue([]),
    };
    const controller = new WebhooksController(
      service as unknown as WebhooksService,
      {} as never,
      {} as never,
    );

    await controller.getWebhookDeliveries('wh-1', {
      limit: 10,
      offset: 5,
      status: DeliveryStatus.SUPPRESSED,
    } as never);

    expect(service.getDeliveries).toHaveBeenCalledWith('wh-1', 10, 5, DeliveryStatus.SUPPRESSED);
  });
});
