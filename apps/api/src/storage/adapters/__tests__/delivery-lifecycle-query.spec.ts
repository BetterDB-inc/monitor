import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { DeliveryStatus, WebhookEventType } from '@betterdb/shared';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';
import { MemoryAdapter } from '../memory.adapter';
import { PostgresAdapter } from '../postgres.adapter';
import { SqliteAdapter } from '../sqlite.adapter';

const POSTGRES_DSN =
  process.env.MAINTENANCE_POSTGRES_TEST_DSN ??
  'postgres://betterdb:devpassword@localhost:5433/betterdb';

function isReachable(connectionString: string): boolean {
  const { hostname, port } = new URL(connectionString);
  const probe = `
    const socket = require('net').createConnection({
      host: process.env.PROBE_HOST,
      port: Number(process.env.PROBE_PORT),
    });
    socket.setTimeout(1500);
    socket.on('connect', () => { socket.destroy(); process.exit(0); });
    socket.on('timeout', () => { socket.destroy(); process.exit(1); });
    socket.on('error', () => { process.exit(1); });
  `;
  try {
    execFileSync(process.execPath, ['-e', probe], {
      stdio: 'ignore',
      timeout: 3000,
      env: { ...process.env, PROBE_HOST: hostname, PROBE_PORT: port || '5432' },
    });
    return true;
  } catch {
    return false;
  }
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 10));

function describeQuery(
  name: string,
  open: () => Promise<StoragePort>,
  describeFn: jest.Describe = describe,
): void {
  describeFn(`getLatestLifecycleDeliveries and status filter (${name})`, () => {
    let storage: StoragePort;
    let webhookId: string;

    beforeEach(async () => {
      storage = await open();
      const webhook = await storage.createWebhook({
        name: 'hook',
        url: 'https://example.com/h',
        enabled: true,
        events: [WebhookEventType.INSTANCE_DOWN, WebhookEventType.INSTANCE_UP],
        headers: {},
        retryPolicy: { maxRetries: 3, backoffMultiplier: 2, initialDelayMs: 1000, maxDelayMs: 60000 },
        connectionId: 'conn-1',
      });
      webhookId = webhook.id;
    });

    afterEach(async () => {
      await storage.close();
    });

    const record = (eventType: WebhookEventType, status: DeliveryStatus, connectionId?: string) =>
      storage.createDelivery({
        webhookId,
        eventType,
        payload: { event: eventType, timestamp: Date.now(), data: { n: 1 } },
        status,
        attempts: 0,
        connectionId,
      });

    it('returns the newest row per connection, event and status class', async () => {
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUPPRESSED, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.FAILED, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-2');
      await record(WebhookEventType.MEMORY_CRITICAL, DeliveryStatus.SUCCESS, 'conn-1');

      const rows = await storage.getLatestLifecycleDeliveries([
        WebhookEventType.INSTANCE_DOWN,
        WebhookEventType.INSTANCE_UP,
      ]);
      expect(rows.map((d) => `${d.connectionId}|${d.eventType}|${d.status}`).sort()).toEqual([
        'conn-1|instance.down|failed',
        'conn-1|instance.down|success',
        'conn-1|instance.down|suppressed',
        'conn-2|instance.down|success',
      ]);
      expect(rows[0].payload.data).toEqual({ n: 1 });

      const accepted = rows.filter(
        (d) => d.connectionId === 'conn-1' && d.status === DeliveryStatus.SUCCESS,
      );
      expect(accepted).toHaveLength(1);
      const newestSuccess = (await storage.getDeliveriesByWebhook(webhookId, 100))
        .filter(
          (d) =>
            d.connectionId === 'conn-1' &&
            d.eventType === WebhookEventType.INSTANCE_DOWN &&
            d.status === DeliveryStatus.SUCCESS,
        )
        .sort((x, y) => y.createdAt - x.createdAt)[0];
      expect(accepted[0].id).toBe(newestSuccess.id);
    });

    it('treats pending and retrying as the accepted class', async () => {
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.RETRYING, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.PENDING, 'conn-1');
      const rows = await storage.getLatestLifecycleDeliveries([WebhookEventType.INSTANCE_DOWN]);
      expect(rows.map((d) => d.status)).toEqual([DeliveryStatus.PENDING]);
    });

    it('is not capped: old rows are still found behind many newer ones', async () => {
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-old');
      for (let i = 0; i < 50; i++) {
        await record(WebhookEventType.INSTANCE_UP, DeliveryStatus.SUCCESS, `conn-${i}`);
      }
      const rows = await storage.getLatestLifecycleDeliveries([
        WebhookEventType.INSTANCE_DOWN,
        WebhookEventType.INSTANCE_UP,
      ]);
      expect(rows).toHaveLength(51);
      expect(rows.some((d) => d.connectionId === 'conn-old')).toBe(true);
    });

    it('returns nothing for an empty event list', async () => {
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-1');
      expect(await storage.getLatestLifecycleDeliveries([])).toEqual([]);
    });

    it('filters deliveries by status before paging', async () => {
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUPPRESSED, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUPPRESSED, 'conn-1');
      const page = await storage.getDeliveriesByWebhook(webhookId, 1, 0, DeliveryStatus.SUPPRESSED);
      expect(page).toHaveLength(1);
      expect(page[0].status).toBe(DeliveryStatus.SUPPRESSED);
      expect(
        await storage.getDeliveriesByWebhook(webhookId, 10, 0, DeliveryStatus.SUPPRESSED),
      ).toHaveLength(2);
      expect(await storage.getDeliveriesByWebhook(webhookId, 10, 0)).toHaveLength(3);
    });

    it('keeps divergence per replica and picks the newest by event time', async () => {
      const save = (eventType: WebhookEventType, replica: string, timestamp: number) =>
        storage.createDelivery({
          webhookId,
          eventType,
          payload: { event: eventType, timestamp, data: { replica } },
          status: DeliveryStatus.SUCCESS,
          attempts: 0,
          connectionId: 'conn-1',
        });
      await save(WebhookEventType.REPLICATION_DIVERGENCE, 'r1', 1_000);
      await pause();
      await save(WebhookEventType.REPLICATION_DIVERGENCE, 'r2', 2_000);
      await pause();
      // Inserted last but happened first: not the newest for r1.
      await save(WebhookEventType.REPLICATION_DIVERGENCE, 'r1', 500);

      const rows = await storage.getLatestLifecycleDeliveries([WebhookEventType.REPLICATION_DIVERGENCE]);
      expect(
        rows.map((d) => `${d.payload.data?.replica}@${d.payload.timestamp}`).sort(),
      ).toEqual(['r1@1000', 'r2@2000']);
    });

    it('leaves out an excluded status before paging', async () => {
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUCCESS, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.FAILED, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUPPRESSED, 'conn-1');
      await pause();
      await record(WebhookEventType.INSTANCE_DOWN, DeliveryStatus.SUPPRESSED, 'conn-1');

      const page = await storage.getDeliveriesByWebhook(
        webhookId,
        2,
        0,
        undefined,
        DeliveryStatus.SUPPRESSED,
      );
      expect(page.map((d) => d.status)).toEqual([DeliveryStatus.FAILED, DeliveryStatus.SUCCESS]);
    });
  });
}

describeQuery('memory', async () => {
  const adapter = new MemoryAdapter();
  await adapter.initialize();
  return adapter;
});

const sqliteFiles: string[] = [];

describeQuery('sqlite', async () => {
  const filepath = path.join(os.tmpdir(), `delivery-lifecycle-${randomUUID()}.db`);
  sqliteFiles.push(filepath);
  const adapter = new SqliteAdapter({ filepath });
  await adapter.initialize();
  return adapter;
});

const postgresSchemas: string[] = [];

describeQuery(
  'postgres',
  async () => {
    const schema = `delivery_lifecycle_${randomUUID().replace(/-/g, '')}`;
    postgresSchemas.push(schema);
    const adapter = new PostgresAdapter({ connectionString: POSTGRES_DSN, schema });
    await adapter.initialize();
    return adapter;
  },
  isReachable(POSTGRES_DSN) ? describe : describe.skip,
);

afterAll(async () => {
  for (const filepath of sqliteFiles) {
    if (fs.existsSync(filepath)) {
      fs.unlinkSync(filepath);
    }
  }
  if (postgresSchemas.length === 0) {
    return;
  }
  const pool = new Pool({ connectionString: POSTGRES_DSN });
  try {
    for (const schema of postgresSchemas) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  } finally {
    await pool.end();
  }
});
