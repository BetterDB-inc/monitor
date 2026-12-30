import { DeliveryStatus } from '@betterdb/shared';
import { WebhookHealthService } from '../webhook-health.service';

const HOUR = 60 * 60 * 1000;

describe('WebhookHealthService.checkAllWebhooksHealth', () => {
  const failed = (i: number) =>
    ({ id: `d${i}`, status: DeliveryStatus.FAILED, createdAt: Date.now() - i * 1000 }) as any;

  it('checks and auto-disables unhealthy webhooks on every connection, not just the default one', async () => {
    const webhooks = [
      { id: 'default-hook', name: 'default', enabled: true, connectionId: 'env-default' },
      { id: 'other-hook', name: 'other', enabled: true, connectionId: 'conn-2' },
    ] as any[];
    const webhooksService = {
      getWebhooksForAllConnections: jest.fn().mockResolvedValue(webhooks),
      getAllWebhooks: jest.fn().mockResolvedValue([webhooks[0]]),
      getWebhook: jest.fn(async (id: string) => webhooks.find((w) => w.id === id)),
      updateWebhook: jest.fn().mockResolvedValue(undefined),
    };
    const storageClient = {
      getDeliveriesByWebhook: jest.fn().mockResolvedValue([1, 2, 3, 4, 5].map(failed)),
    };
    const service = new WebhookHealthService(storageClient as any, webhooksService as any);

    await service.checkAllWebhooksHealth();

    expect(webhooksService.getWebhooksForAllConnections).toHaveBeenCalled();
    expect(webhooksService.getAllWebhooks).not.toHaveBeenCalled();
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('default-hook', { enabled: false });
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('other-hook', { enabled: false });
  });

  function setup(webhook: Record<string, unknown>, deliveries: unknown[] | Error) {
    const webhooks = [{ id: 'hook', name: 'hook', enabled: true, updatedAt: 0, ...webhook }] as any[];
    const webhooksService = {
      getWebhooksForAllConnections: jest.fn().mockResolvedValue(webhooks),
      getWebhook: jest.fn(async (id: string) => webhooks.find((w) => w.id === id)),
      updateWebhook: jest.fn().mockResolvedValue(undefined),
    };
    const storageClient = {
      getDeliveriesByWebhook:
        deliveries instanceof Error
          ? jest.fn().mockRejectedValue(deliveries)
          : jest.fn().mockResolvedValue(deliveries),
    };
    const service = new WebhookHealthService(storageClient as any, webhooksService as any);
    return { service, webhooksService, storageClient };
  }

  const delivery = (i: number, status: DeliveryStatus, createdAt: number) =>
    ({ id: `d${i}`, status, createdAt }) as any;

  it('does not disable a webhook again for failures from before it was re-enabled', async () => {
    const now = Date.now();
    const oldFailures = [1, 2, 3, 4, 5].map((i) => delivery(i, DeliveryStatus.FAILED, now - HOUR - i));
    const { service, webhooksService } = setup({ updatedAt: now - HOUR }, oldFailures);

    await service.checkAllWebhooksHealth();

    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('still disables a re-enabled webhook that keeps failing after it was re-enabled', async () => {
    const now = Date.now();
    const newFailures = [1, 2, 3, 4, 5].map((i) => delivery(i, DeliveryStatus.FAILED, now - i));
    const { service, webhooksService } = setup({ updatedAt: now - HOUR }, newFailures);

    await service.checkAllWebhooksHealth();

    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  it('ignores deliveries older than 24 hours', async () => {
    const now = Date.now();
    // One recent success after a day-old outage: the outage must not count.
    const deliveries = [
      delivery(0, DeliveryStatus.SUCCESS, now - 1000),
      ...[1, 2, 3, 4, 5, 6].map((i) => delivery(i, DeliveryStatus.FAILED, now - 25 * HOUR - i)),
    ];
    const { service, webhooksService } = setup({}, deliveries);

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 1, successRate: 1, isHealthy: true });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('leaves pending and retrying deliveries out of the success rate', async () => {
    const now = Date.now();
    const deliveries = [
      delivery(0, DeliveryStatus.PENDING, now - 1000),
      delivery(1, DeliveryStatus.RETRYING, now - 2000),
      delivery(2, DeliveryStatus.RETRYING, now - 3000),
      delivery(3, DeliveryStatus.SUCCESS, now - 4000),
    ];
    const { service, webhooksService } = setup({}, deliveries);

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 1, successRate: 1, isHealthy: true });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('counts dead-lettered deliveries as finished but not successful', async () => {
    const now = Date.now();
    const deliveries = [
      delivery(0, DeliveryStatus.DEAD_LETTER, now - 1000),
      delivery(1, DeliveryStatus.DEAD_LETTER, now - 2000),
      delivery(2, DeliveryStatus.SUCCESS, now - 3000),
    ];
    const { service, webhooksService } = setup({}, deliveries);

    await service.checkAllWebhooksHealth();

    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  it('does not disable a webhook when its deliveries cannot be read', async () => {
    const { service, webhooksService, storageClient } = setup({}, new Error('storage down'));

    await service.checkAllWebhooksHealth();

    expect(storageClient.getDeliveriesByWebhook).toHaveBeenCalled();
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });
});
