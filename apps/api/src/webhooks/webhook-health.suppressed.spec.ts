import { DeliveryStatus, WebhookEventType, type Webhook, type WebhookDelivery } from '@betterdb/shared';
import type { StoragePort } from '../common/interfaces/storage-port.interface';
import { WebhookHealthService } from './webhook-health.service';
import type { WebhooksService } from './webhooks.service';
import { WebhooksController } from './webhooks.controller';
import { MemoryAdapter } from '../storage/adapters/memory.adapter';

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
  afterEach(() => jest.restoreAllMocks());

  it('samples the newest 100 real attempts, however many suppressed rows are newer', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    const hook = await storage.createWebhook({
      name: 'Ops',
      url: 'https://example.com/hook',
      enabled: true,
      events: [WebhookEventType.INSTANCE_DOWN],
      headers: {},
      retryPolicy: { maxRetries: 3, backoffMultiplier: 2, initialDelayMs: 1000, maxDelayMs: 60000 },
    });
    let clock = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock++);
    const record = async (status: DeliveryStatus, count: number) => {
      for (let i = 0; i < count; i++) {
        await storage.createDelivery({
          webhookId: hook.id,
          eventType: WebhookEventType.INSTANCE_DOWN,
          payload: { event: WebhookEventType.INSTANCE_DOWN, timestamp: clock, data: {} },
          status,
          attempts: 1,
        });
      }
    };
    await record(DeliveryStatus.SUCCESS, 96);
    await record(DeliveryStatus.FAILED, 4);
    await record(DeliveryStatus.SUPPRESSED, 96);

    const service = new WebhookHealthService(storage, {} as unknown as WebhooksService);
    const metrics = await service.checkWebhookHealth(hook);

    expect(metrics.totalDeliveries).toBe(100);
    expect(metrics.successfulDeliveries).toBe(96);
    expect(metrics.failedDeliveries).toBe(4);
    expect(metrics.isHealthy).toBe(true);
    await storage.close();
  });

  it('asks storage to leave suppressed rows out before the sample limit', async () => {
    const storage = { getDeliveriesByWebhook: jest.fn().mockResolvedValue([]) };
    const service = new WebhookHealthService(
      storage as unknown as StoragePort,
      {} as unknown as WebhooksService,
    );

    await service.checkWebhookHealth(webhook);

    expect(storage.getDeliveriesByWebhook).toHaveBeenCalledWith(
      webhook.id,
      100,
      0,
      undefined,
      DeliveryStatus.SUPPRESSED,
    );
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
