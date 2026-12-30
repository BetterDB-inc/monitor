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

  // Builds deliveries newest first, one second apart, from a list of statuses.
  const series = (statuses: DeliveryStatus[], newest: number) =>
    statuses.map((status, i) => delivery(i, status, newest - i * 1000));
  const repeat = (status: DeliveryStatus, n: number) => Array<DeliveryStatus>(n).fill(status);

  it('counts dead-lettered deliveries as finished but not successful', async () => {
    const now = Date.now();
    // Newest first: alternating dead letters and successes, 12 finished, 4 successful.
    const statuses = [
      ...repeat(DeliveryStatus.DEAD_LETTER, 2), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.DEAD_LETTER, 2), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.DEAD_LETTER, 2), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.DEAD_LETTER, 2), DeliveryStatus.SUCCESS,
    ];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({
      totalDeliveries: 12,
      successfulDeliveries: 4,
      failedDeliveries: 8,
      consecutiveFailures: 0,
      isHealthy: false,
    });
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  it('disables a webhook with enough finished deliveries and a low success rate', async () => {
    const now = Date.now();
    // Newest first: 10 finished, 3 successful (30%), never 5 failures in a row.
    const statuses = [
      ...repeat(DeliveryStatus.FAILED, 3), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.FAILED, 3), DeliveryStatus.SUCCESS,
      DeliveryStatus.FAILED, DeliveryStatus.SUCCESS,
    ];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 10, successRate: 0.3, consecutiveFailures: 3 });
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  it('does not disable a webhook over one dead letter after many old successes', async () => {
    const now = Date.now();
    // 99 successes from before the window, then a single dead letter inside it.
    const deliveries = [
      delivery(0, DeliveryStatus.DEAD_LETTER, now - 1000),
      ...repeat(DeliveryStatus.SUCCESS, 99).map((status, i) =>
        delivery(i + 1, status, now - 25 * HOUR - i * 1000),
      ),
    ];
    const { service, webhooksService } = setup({}, deliveries);

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 1, successRate: 0, isHealthy: true });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('does not disable a webhook over one failure right after it was updated', async () => {
    const now = Date.now();
    // Renaming sets updatedAt, so the earlier successes fall out of the window.
    const deliveries = [
      delivery(0, DeliveryStatus.FAILED, now - 1000),
      ...repeat(DeliveryStatus.SUCCESS, 50).map((status, i) =>
        delivery(i + 1, status, now - HOUR - i * 1000),
      ),
    ];
    const { service, webhooksService } = setup({ updatedAt: now - 2000 }, deliveries);

    await service.checkAllWebhooksHealth();

    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('does not disable a webhook when only one of its deliveries has finished', async () => {
    const now = Date.now();
    // 99 deliveries still retrying and one failed: one finished delivery is too few to judge.
    const statuses = [...repeat(DeliveryStatus.RETRYING, 99), DeliveryStatus.FAILED];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    await service.checkAllWebhooksHealth();

    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('does not disable a webhook after 5 dead letters in a row when its success rate is high', async () => {
    const now = Date.now();
    const statuses = [...repeat(DeliveryStatus.DEAD_LETTER, 5), ...repeat(DeliveryStatus.SUCCESS, 95)];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({
      successRate: 0.95,
      failedDeliveries: 5,
      consecutiveFailures: 0,
      isHealthy: true,
    });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('skips dead letters between failures when counting 5 in a row', async () => {
    const now = Date.now();
    // Newest first: 5 failures with 2 dead letters among them, then successes.
    // The success rate stays high, so only the 5 in a row can disable it.
    const statuses = [
      DeliveryStatus.FAILED, DeliveryStatus.DEAD_LETTER,
      DeliveryStatus.FAILED, DeliveryStatus.DEAD_LETTER,
      DeliveryStatus.FAILED, DeliveryStatus.FAILED, DeliveryStatus.FAILED,
      ...repeat(DeliveryStatus.SUCCESS, 93),
    ];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({
      totalDeliveries: 100,
      successRate: 0.93,
      consecutiveFailures: 5,
      isHealthy: false,
    });
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  it('does not disable a busy webhook over an outage burst of dead letters', async () => {
    const now = Date.now();
    // A receiver outage of a few minutes dead-letters every event sent during it.
    const statuses = [...repeat(DeliveryStatus.DEAD_LETTER, 30), ...repeat(DeliveryStatus.SUCCESS, 70)];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ successRate: 0.7, consecutiveFailures: 0, isHealthy: true });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('disables a persistently failing endpoint whose deliveries end as dead letters', async () => {
    const now = Date.now();
    // Newest first: 12 finished, 10 dead letters and 2 successes.
    const statuses = [
      ...repeat(DeliveryStatus.DEAD_LETTER, 6), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.DEAD_LETTER, 4), DeliveryStatus.SUCCESS,
    ];
    const { service, webhooksService } = setup({}, series(statuses, now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 12, failedDeliveries: 10, isHealthy: false });
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  // Newest first: 2 successes among failures, never 5 failures in a row.
  const lowSuccess = (finished: number) =>
    [
      ...repeat(DeliveryStatus.FAILED, 3), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.FAILED, 3), DeliveryStatus.SUCCESS,
      ...repeat(DeliveryStatus.FAILED, 4),
    ].slice(0, finished);

  it('does not apply the success-rate rule to 9 finished deliveries', async () => {
    const now = Date.now();
    const { service, webhooksService } = setup({}, series(lowSuccess(9), now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 9, successfulDeliveries: 2, isHealthy: true });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('applies the success-rate rule from 10 finished deliveries', async () => {
    const now = Date.now();
    const { service, webhooksService } = setup({}, series(lowSuccess(10), now - 1000));

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 10, successfulDeliveries: 2, isHealthy: false });
    expect(webhooksService.updateWebhook).toHaveBeenCalledWith('hook', { enabled: false });
  });

  it('counts failures in a row only since the webhook was re-enabled', async () => {
    const now = Date.now();
    // 5 failures before the re-enable an hour ago, then 1 failure after it.
    const deliveries = [
      delivery(0, DeliveryStatus.FAILED, now - 1000),
      ...[1, 2, 3, 4, 5].map((i) => delivery(i, DeliveryStatus.FAILED, now - HOUR - i * 1000)),
    ];
    const { service, webhooksService } = setup({ updatedAt: now - HOUR }, deliveries);

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics).toMatchObject({ totalDeliveries: 1, consecutiveFailures: 1, isHealthy: true });
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('does not disable a webhook that changed after its health was assessed', async () => {
    const now = Date.now();
    const statuses = repeat(DeliveryStatus.FAILED, 5);
    const { service, webhooksService } = setup({ updatedAt: now - HOUR }, series(statuses, now - 1000));
    // The reread before the disable sees a newer version, e.g. the user just fixed the URL.
    webhooksService.getWebhook.mockResolvedValueOnce({
      id: 'hook', name: 'hook', enabled: true, updatedAt: now,
    } as any);

    await service.checkAllWebhooksHealth();

    expect(webhooksService.getWebhook).toHaveBeenCalledWith('hook');
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });

  it('does not disable a webhook when its deliveries cannot be read', async () => {
    // A failed read reports no webhookUpdatedAt. Give the webhook no updatedAt
    // either, so the stale-snapshot check matches and only the
    // assessmentFailed guard stops the disable.
    const { service, webhooksService, storageClient } = setup(
      { updatedAt: undefined },
      new Error('storage down'),
    );

    const metrics = await service.getWebhookHealthMetrics('hook');
    await service.checkAllWebhooksHealth();

    expect(metrics.assessmentFailed).toBe(true);
    expect(metrics.webhookUpdatedAt).toBeUndefined();
    expect(storageClient.getDeliveriesByWebhook).toHaveBeenCalled();
    expect(webhooksService.updateWebhook).not.toHaveBeenCalled();
  });
});
