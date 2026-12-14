import {
  DeliveryStatus,
  WebhookEventType,
  type Webhook,
  type WebhookPayload,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import { WebhooksService } from '@app/webhooks/webhooks.service';
import { WebhookDispatcherService } from '@app/webhooks/webhook-dispatcher.service';
import type { StoredAnomalyEvent } from '@app/common/interfaces/storage-port.interface';
import { WebhookProService } from '../webhook-pro.service';
import { WebhookAnomalyIntegrationService } from '../webhook-anomaly-integration.service';

const HOSTS: Record<string, string> = {
  seed: '10.0.0.1',
  'member-b': '10.0.0.2',
  'member-c': '10.0.0.3',
  elsewhere: '10.9.9.9',
};

const splitBrain: StoredAnomalyEvent = {
  id: 'anomaly-1',
  timestamp: 1_700_000_000_000,
  metricType: 'cluster_topology',
  anomalyType: 'spike',
  severity: 'critical',
  value: 2,
  baseline: 1,
  zScore: 0,
  stdDev: 0,
  threshold: 1,
  message: 'Two primaries claim slots 0-5460',
  resolved: false,
  sourceHost: HOSTS.seed,
  sourcePort: 6379,
  connectionId: 'seed',
};

describe('anomaly.detected for an alert about a whole cluster', () => {
  let storage: MemoryAdapter;
  let dispatcher: WebhookDispatcherService;
  let integration: WebhookAnomalyIntegrationService;
  let sent: Array<{ webhook: string; payload: WebhookPayload }>;

  async function addWebhook(
    name: string,
    connectionId?: string,
    overrides: Partial<Webhook> = {},
  ): Promise<Webhook> {
    return storage.createWebhook({
      name,
      url: `https://hooks.example.com/${name}`,
      enabled: true,
      events: [WebhookEventType.ANOMALY_DETECTED],
      headers: {},
      retryPolicy: { maxRetries: 0, backoffMultiplier: 2, initialDelayMs: 1, maxDelayMs: 1 },
      ...(connectionId ? { connectionId } : {}),
      ...overrides,
    });
  }

  const deliveries = (): Array<[string, string | undefined, string]> =>
    sent
      .map(({ webhook, payload }): [string, string | undefined, string] => [
        webhook,
        payload.instance?.connectionId,
        payload.instance?.host ?? '',
      ])
      .sort((a, b) => a[0].localeCompare(b[0]));

  beforeEach(async () => {
    storage = new MemoryAdapter();
    await storage.initialize();
    const registry = {
      getDefaultId: () => 'seed',
      getConfig: (id: string) => (HOSTS[id] ? { host: HOSTS[id], port: 6379 } : null),
    };
    const config = { get: (_key: string, fallback?: unknown) => fallback };
    dispatcher = new WebhookDispatcherService(
      storage,
      new WebhooksService(storage, registry as never),
      config as never,
      registry as never,
    );
    sent = [];
    jest.spyOn(dispatcher as never, 'sendWebhook').mockImplementation((async (
      webhook: Webhook,
      _deliveryId: string,
      payload: WebhookPayload,
    ) => {
      sent.push({ webhook: webhook.name, payload });
      return DeliveryStatus.SUCCESS;
    }) as never);
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(dispatcher['logger'], level).mockImplementation(() => undefined);
    }
    integration = new WebhookAnomalyIntegrationService(
      storage,
      new WebhookProService(dispatcher),
      config as never,
    );
  });

  afterEach(async () => {
    dispatcher.onModuleDestroy();
    jest.useRealTimers();
    await storage.close();
  });

  it('reaches webhooks scoped to any connection of the cluster, each once', async () => {
    await addWebhook('global');
    await addWebhook('on-seed', 'seed');
    await addWebhook('on-b', 'member-b');
    await addWebhook('on-c', 'member-c');
    await addWebhook('on-other-cluster', 'elsewhere');

    await integration.dispatchAnomalyWebhook(splitBrain, ['member-b', 'member-c']);

    expect(deliveries()).toEqual([
      ['global', 'seed', HOSTS.seed],
      ['on-b', 'member-b', HOSTS['member-b']],
      ['on-c', 'member-c', HOSTS['member-c']],
      ['on-seed', 'seed', HOSTS.seed],
    ]);
    const copy = sent.find(({ webhook }) => webhook === 'on-b')!.payload;
    expect(copy.data).toMatchObject({
      anomalyId: 'anomaly-1',
      severity: 'critical',
      connectionId: 'member-b',
      sourceHost: HOSTS.seed,
    });
  });

  it('leaves out disabled webhooks and webhooks for other events', async () => {
    await addWebhook('disabled', 'member-b', { enabled: false });
    await addWebhook('other-event', 'member-c', { events: [WebhookEventType.INSTANCE_DOWN] });

    await integration.dispatchAnomalyWebhook(splitBrain, ['member-b', 'member-c']);

    expect(sent).toEqual([]);
  });

  it('changes nothing for an alert that belongs to one connection', async () => {
    await addWebhook('global');
    await addWebhook('on-b', 'member-b');
    const scopedLookup = jest.spyOn(storage, 'getScopedWebhooksByEvent');

    await integration.dispatchAnomalyWebhook(splitBrain);

    expect(deliveries()).toEqual([['global', 'seed', HOSTS.seed]]);
    expect(scopedLookup).not.toHaveBeenCalled();
  });

  it('uses one webhook lookup for the copies however large the cluster is', async () => {
    await addWebhook('on-b', 'member-b');
    const members = Array.from({ length: 500 }, (_, i) => `node-${i}`).concat('member-b');
    const scopedLookup = jest.spyOn(storage, 'getScopedWebhooksByEvent');
    const perConnectionLookup = jest.spyOn(storage, 'getWebhooksByEvent');

    await integration.dispatchAnomalyWebhook(splitBrain, members);

    expect(scopedLookup).toHaveBeenCalledTimes(1);
    expect(perConnectionLookup).toHaveBeenCalledTimes(1); // the event itself, under the seed
    expect(deliveries()).toEqual([['on-b', 'member-b', HOSTS['member-b']]]);
  });

  it('buffers one entry when the lookup fails and sends the copies once storage is back', async () => {
    jest.useFakeTimers();
    await addWebhook('global');
    await addWebhook('on-b', 'member-b');
    await addWebhook('on-c', 'member-c');
    const members = Array.from({ length: 500 }, (_, i) => `node-${i}`).concat(
      'member-b',
      'member-c',
    );
    jest
      .spyOn(storage, 'getScopedWebhooksByEvent')
      .mockRejectedValueOnce(new Error('storage down'));

    await dispatcher.dispatchScopedCopies(
      WebhookEventType.ANOMALY_DETECTED,
      { anomalyId: 'a' },
      members,
    );

    expect(dispatcher.getStorageRetryBufferStats()).toEqual({
      bufferedEvents: 1,
      droppedEvents: 0,
    });
    expect(sent).toEqual([]);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(dispatcher.getStorageRetryBufferStats().bufferedEvents).toBe(0);
    expect(deliveries()).toEqual([
      ['on-b', 'member-b', HOSTS['member-b']],
      ['on-c', 'member-c', HOSTS['member-c']],
    ]);
  });

  it('retries a copy whose delivery row could not be written, without sending it to global webhooks', async () => {
    jest.useFakeTimers();
    await addWebhook('global');
    await addWebhook('on-b', 'member-b');
    jest.spyOn(storage, 'createDelivery').mockRejectedValueOnce(new Error('storage down'));

    await dispatcher.dispatchScopedCopies(WebhookEventType.ANOMALY_DETECTED, { anomalyId: 'a' }, [
      'member-b',
    ]);
    expect(dispatcher.getStorageRetryBufferStats().bufferedEvents).toBe(1);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(dispatcher.getStorageRetryBufferStats().bufferedEvents).toBe(0);
    expect(deliveries()).toEqual([['on-b', 'member-b', HOSTS['member-b']]]);
  });

  it('keeps its place in the buffer behind an earlier event', async () => {
    jest.useFakeTimers();
    await addWebhook('global');
    await addWebhook('on-b', 'member-b');
    jest.spyOn(storage, 'getWebhooksByEvent').mockRejectedValueOnce(new Error('storage down'));
    const order: string[] = [];
    jest.spyOn(dispatcher as never, 'sendWebhook').mockImplementation((async (webhook: Webhook) => {
      order.push(webhook.name);
      return DeliveryStatus.SUCCESS;
    }) as never);

    await dispatcher.dispatchEvent(WebhookEventType.ANOMALY_DETECTED, { anomalyId: 'a' }, 'seed');
    await dispatcher.dispatchScopedCopies(WebhookEventType.ANOMALY_DETECTED, { anomalyId: 'a' }, [
      'member-b',
    ]);
    expect(order).toEqual([]);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(order).toEqual(['global', 'on-b']);
  });
});
