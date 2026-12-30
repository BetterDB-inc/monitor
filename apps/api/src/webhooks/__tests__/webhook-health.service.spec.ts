import { DeliveryStatus } from '@betterdb/shared';
import { WebhookHealthService } from '../webhook-health.service';

describe('WebhookHealthService.checkAllWebhooksHealth', () => {
  const failed = (i: number) => ({ id: `d${i}`, status: DeliveryStatus.FAILED, createdAt: i }) as any;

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
});
