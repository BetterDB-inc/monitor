import { ConfigService } from '@nestjs/config';
import { WebhookEventType, type Webhook } from '@betterdb/shared';
import { WebhookEventsProService } from '@proprietary/webhook-pro/webhook-events-pro.service';
import { PrometheusService } from './prometheus.service';
import { StoragePort } from '../common/interfaces/storage-port.interface';
import type { SlowLogEntry } from '../common/interfaces/database-port.interface';
import type { ConnectionContext } from '../common/services/multi-connection-poller';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { RuntimeCapabilityTracker } from '../connections/runtime-capability-tracker.service';
import { WebhookDispatcherService } from '../webhooks/webhook-dispatcher.service';
import { SlowLogAnalyticsService } from '../slowlog-analytics/slowlog-analytics.service';
import { CommandLogAnalyticsService } from '../commandlog-analytics/commandlog-analytics.service';
import { HealthService } from '../health/health.service';
import { SettingsService } from '../settings/settings.service';

const CONN = 'conn-a';
const MAX_LEN = 128; // slowlog-max-len default
const SLOWLOG_POLL_MS = 30_000;
const MINUTE_MS = 60_000;

// The dispatcher's alert state expires in an LRU cache that holds on to the real
// `performance` object, which Jest's fake timers do not move.
const cacheClock = performance;
const cacheNow = cacheClock.now.bind(cacheClock);

// The server's slow log: a ring that keeps the newest MAX_LEN entries.
class FakeSlowLog {
  private nextId = 0;
  private ring: SlowLogEntry[] = [];

  add(count: number, clientName = 'checkout-api'): void {
    for (let i = 0; i < count; i++) {
      const id = this.nextId++;
      this.ring.unshift({
        id,
        timestamp: Math.floor(Date.now() / 1000),
        duration: 20_000,
        command: ['KEYS', '*'],
        clientAddress: '10.0.0.8:50000',
        clientName,
      });
    }
    this.ring.length = Math.min(this.ring.length, MAX_LEN);
  }

  entries = (count: number): SlowLogEntry[] => this.ring.slice(0, count);

  length = (): number => this.ring.length;
}

describe('slowlog.threshold webhook', () => {
  let server: FakeSlowLog;
  let slowLog: SlowLogAnalyticsService;
  let prometheus: PrometheusService;
  let alerts: Array<Record<string, unknown>>;
  let ctx: ConnectionContext;

  function setup(threshold?: number): void {
    const client = {
      getInfo: jest.fn().mockResolvedValue({ server: { run_id: 'run-a' } }),
      getSlowLog: jest.fn(async (count: number) => server.entries(count)),
      getSlowLogLength: jest.fn(async () => server.length()),
    };
    ctx = {
      connectionId: CONN,
      connectionName: CONN,
      client,
      host: '10.0.0.1',
      port: 6379,
    } as unknown as ConnectionContext;
    const registry = {
      getConfig: jest.fn(() => ({ host: '10.0.0.1', port: 6379 })),
      get: jest.fn(() => client),
      getDefaultId: jest.fn(() => CONN),
      list: jest.fn(() => []),
    } as unknown as ConnectionRegistry;
    const capabilities = {
      isAvailable: jest.fn().mockReturnValue(true),
      recordFailure: jest.fn().mockReturnValue(false),
    } as unknown as RuntimeCapabilityTracker;
    const storage = {
      getLatestSlowLogId: jest.fn().mockResolvedValue(null),
      saveSlowLogEntries: jest.fn(async (entries: unknown[]) => entries.length),
      hasRunIdLogEntries: jest.fn().mockResolvedValue(false),
    } as unknown as StoragePort;
    const config = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    } as unknown as ConfigService;

    const webhook = {
      id: 'w1',
      name: 'w1',
      url: 'https://hooks.example.com/w1',
      enabled: true,
      events: [WebhookEventType.SLOWLOG_THRESHOLD],
      retryPolicy: { maxRetries: 0, backoffMultiplier: 2, initialDelayMs: 1, maxDelayMs: 1 },
      ...(threshold === undefined ? {} : { thresholds: { slowlogCount: threshold } }),
      createdAt: 0,
      updatedAt: 0,
    } as Webhook;
    // The real dispatcher, so hysteresis behaves as it does in production.
    const dispatcher = new WebhookDispatcherService(
      {} as never,
      { getWebhooksByEvent: jest.fn().mockResolvedValue([webhook]) } as never,
      config,
    );
    alerts = [];
    jest.spyOn(dispatcher as never, 'dispatchPendingEvent').mockImplementation((async (event: {
      data: Record<string, unknown>;
    }) => {
      alerts.push(event.data);
      return true;
    }) as never);
    jest.spyOn(dispatcher['logger'], 'log').mockImplementation(() => undefined);
    jest.spyOn(dispatcher['logger'], 'debug').mockImplementation(() => undefined);

    slowLog = new SlowLogAnalyticsService(registry, storage, {} as SettingsService, capabilities);
    prometheus = new PrometheusService(
      storage,
      registry,
      config,
      capabilities,
      slowLog,
      {} as CommandLogAnalyticsService,
      {} as HealthService,
      dispatcher,
      new WebhookEventsProService(dispatcher, { getLicenseTier: () => 'pro' } as never),
    );
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(slowLog['logger'], level).mockImplementation(() => undefined);
      jest.spyOn(prometheus['logger'], level).mockImplementation(() => undefined);
    }
  }

  const flush = () => jest.advanceTimersByTimeAsync(0);

  async function exporterPoll(): Promise<void> {
    await (prometheus as any).updateSlowlogRawMetrics('10.0.0.1:6379', CONN, {
      host: '10.0.0.1',
      port: 6379,
    });
    await flush();
  }

  // Time passes the way it does in the app: the slow log is read every 30 s and
  // the alert is evaluated after it.
  async function run(ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += SLOWLOG_POLL_MS) {
      jest.advanceTimersByTime(SLOWLOG_POLL_MS);
      await (slowLog as any).pollConnection(ctx);
      await exporterPoll();
    }
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: 1_700_000_000_000 });
    server = new FakeSlowLog();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('stays quiet on a full slow log when nothing new is slow', async () => {
    server.add(MAX_LEN);
    setup();

    await run(30 * MINUTE_MS);

    expect(alerts).toEqual([]);
  });

  it('does not repeat itself when the alert state expires a day later', async () => {
    server.add(MAX_LEN);
    let skippedMs = 0;
    jest.spyOn(cacheClock, 'now').mockImplementation(() => cacheNow() + skippedMs);
    setup();

    await run(SLOWLOG_POLL_MS);
    skippedMs = 25 * 60 * MINUTE_MS;
    jest.advanceTimersByTime(skippedMs);
    await run(10 * MINUTE_MS);

    expect(alerts).toEqual([]);
  });

  it('can alert again once the alert state has expired', async () => {
    let skippedMs = 0;
    jest.spyOn(cacheClock, 'now').mockImplementation(() => cacheNow() + skippedMs);
    setup(10);
    await run(SLOWLOG_POLL_MS);

    // New slow commands never stop, so the alert never recovers.
    const stayBusy = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += SLOWLOG_POLL_MS) {
        server.add(5);
        await run(SLOWLOG_POLL_MS);
      }
    };
    await stayBusy(10 * MINUTE_MS);
    expect(alerts).toHaveLength(1);

    skippedMs = 25 * 60 * MINUTE_MS;
    await stayBusy(2 * MINUTE_MS);

    expect(alerts).toHaveLength(2);
  });

  it('alerts on a burst, recovers when it ends, and alerts on the next one', async () => {
    server.add(MAX_LEN);
    setup();
    await run(MINUTE_MS);

    server.add(110);
    await run(MINUTE_MS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      slowlogCount: 110,
      windowSeconds: 300,
      threshold: 100,
      message: '110 new slow log entries in the last 5 minutes (threshold 100)',
    });

    await run(10 * MINUTE_MS);
    expect(alerts).toHaveLength(1);

    server.add(120);
    await run(MINUTE_MS);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ slowlogCount: 120 });
  });

  it('adds up entries across polls within the window', async () => {
    setup(30);
    await run(MINUTE_MS);

    for (let i = 0; i < 3; i++) {
      server.add(10);
      await run(MINUTE_MS);
    }

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ slowlogCount: 30, threshold: 30 });
  });

  it('does not add up entries that are further apart than the window', async () => {
    setup(30);
    await run(MINUTE_MS);

    for (let i = 0; i < 6; i++) {
      server.add(10);
      await run(3 * MINUTE_MS);
    }

    expect(alerts).toEqual([]);
  });

  it('does not count the backlog found by the first read as new', async () => {
    setup(10);
    server.add(MAX_LEN);

    // The exporter can run before the first slow log read.
    await exporterPoll();
    await run(10 * MINUTE_MS);

    expect(alerts).toEqual([]);
  });

  it("does not count BetterDB's own slow commands", async () => {
    setup(10);
    await run(MINUTE_MS);

    server.add(100, 'BetterDB-Monitor');
    await run(MINUTE_MS);

    expect(alerts).toEqual([]);
  });

  it('counts a burst larger than the log between two reads', async () => {
    setup(200);
    await run(MINUTE_MS);
    server.add(1);
    await run(MINUTE_MS);

    server.add(500);
    await run(MINUTE_MS);

    expect(alerts).toHaveLength(1);
    expect(alerts[0].slowlogCount).toBeGreaterThanOrEqual(500);
  });

  it('forgets a removed connection', async () => {
    setup(10);
    await run(MINUTE_MS);
    server.add(8);
    await run(MINUTE_MS);

    (slowLog as any).onConnectionRemoved(CONN);
    (prometheus as any).onConnectionRemoved(CONN);
    server.add(8);
    await run(2 * MINUTE_MS);

    expect(alerts).toEqual([]);
  });
});
