/**
 * Connection Isolation Tests
 *
 * These tests verify that data is properly scoped by connection ID.
 * They test the X-Connection-Id header is respected by the API.
 */
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { createTestApp, createTestConnection, deleteTestConnection } from './test-utils';

describe('Connection Isolation (E2E)', () => {
  let app: NestFastifyApplication;

  const CONNECTION_A = 'test-connection-a';
  const CONNECTION_B = 'test-connection-b';
  const CONNECTION_HEADER = 'x-connection-id';

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Audit Trail Isolation', () => {
    it('should accept X-Connection-Id header on audit endpoints', async () => {
      // Request with connection A header
      const responseA = await request(app.getHttpServer())
        .get('/audit/entries')
        .set(CONNECTION_HEADER, CONNECTION_A)
        .expect(200);

      expect(Array.isArray(responseA.body)).toBe(true);

      // Request with connection B header
      const responseB = await request(app.getHttpServer())
        .get('/audit/entries')
        .set(CONNECTION_HEADER, CONNECTION_B)
        .expect(200);

      expect(Array.isArray(responseB.body)).toBe(true);
    });

    it('should accept X-Connection-Id header on audit stats', async () => {
      const response = await request(app.getHttpServer())
        .get('/audit/stats')
        .set(CONNECTION_HEADER, CONNECTION_A)
        .expect(200);

      expect(response.body).toHaveProperty('totalEntries');
      expect(response.body).toHaveProperty('entriesByReason');
    });
  });

  describe('Webhook Isolation', () => {
    let webhookIdA: string;
    let webhookIdB: string;
    // A webhook can only be created for a connection the registry knows.
    let connectionA: string;
    let connectionB: string;

    beforeAll(async () => {
      connectionA = await createTestConnection(app, 'Webhook isolation A');
      connectionB = await createTestConnection(app, 'Webhook isolation B');
    });

    afterAll(async () => {
      // Clean up webhooks created during tests
      if (webhookIdA) {
        await request(app.getHttpServer()).delete(`/webhooks/${webhookIdA}`);
      }
      if (webhookIdB) {
        await request(app.getHttpServer()).delete(`/webhooks/${webhookIdB}`);
      }
      await deleteTestConnection(app, connectionA);
      await deleteTestConnection(app, connectionB);
    });

    it('should create webhooks scoped to different connections', async () => {
      // Create webhook for connection A
      const createA = await request(app.getHttpServer())
        .post('/webhooks')
        .set(CONNECTION_HEADER, connectionA)
        .send({
          name: 'Webhook for Connection A',
          url: 'https://example.com/webhook-a',
          events: ['instance.down'],
        })
        .expect(201);

      webhookIdA = createA.body.id;
      expect(webhookIdA).toBeDefined();

      // Create webhook for connection B
      const createB = await request(app.getHttpServer())
        .post('/webhooks')
        .set(CONNECTION_HEADER, connectionB)
        .send({
          name: 'Webhook for Connection B',
          url: 'https://example.com/webhook-b',
          events: ['instance.down'],
        })
        .expect(201);

      webhookIdB = createB.body.id;
      expect(webhookIdB).toBeDefined();
    });

    it('should list webhooks filtered by connection', async () => {
      // Without connection header, falls back to default connection
      // which should NOT include webhooks created for specific connections
      const responseDefault = await request(app.getHttpServer())
        .get('/webhooks')
        .expect(200);

      const defaultNames = responseDefault.body.map((w: { name: string }) => w.name);
      expect(defaultNames).not.toContain('Webhook for Connection A');
      expect(defaultNames).not.toContain('Webhook for Connection B');

      // Connection A should see its webhook
      const responseA = await request(app.getHttpServer())
        .get('/webhooks')
        .set(CONNECTION_HEADER, connectionA)
        .expect(200);

      const namesA = responseA.body.map((w: { name: string }) => w.name);
      expect(namesA).toContain('Webhook for Connection A');
      expect(namesA).not.toContain('Webhook for Connection B');

      // Connection B should see its webhook
      const responseB = await request(app.getHttpServer())
        .get('/webhooks')
        .set(CONNECTION_HEADER, connectionB)
        .expect(200);

      const namesB = responseB.body.map((w: { name: string }) => w.name);
      expect(namesB).toContain('Webhook for Connection B');
      expect(namesB).not.toContain('Webhook for Connection A');
    });
  });

  describe('Client Analytics Isolation', () => {
    it('should accept X-Connection-Id header on analytics stats', async () => {
      const response = await request(app.getHttpServer())
        .get('/client-analytics/stats')
        .set(CONNECTION_HEADER, CONNECTION_A)
        .expect(200);

      // Stats endpoint returns client analytics summary
      expect(response.body).toHaveProperty('currentConnections');
      expect(response.body).toHaveProperty('peakConnections');
    });
  });

  describe('SlowLog Analytics Isolation', () => {
    it('should accept X-Connection-Id header on slowlog entries', async () => {
      const response = await request(app.getHttpServer())
        .get('/slowlog-analytics/entries')
        .set(CONNECTION_HEADER, CONNECTION_A)
        .expect(200);

      expect(Array.isArray(response.body)).toBe(true);
    });
  });

  describe('Health Endpoint', () => {
    it('should work without connection header (default connection)', async () => {
      const response = await request(app.getHttpServer())
        .get('/health')
        .expect(200);

      expect(response.body).toHaveProperty('status');
      expect(response.body).toHaveProperty('database');
    });

    it('should accept X-Connection-Id header on health', async () => {
      const response = await request(app.getHttpServer())
        .get('/health')
        .set(CONNECTION_HEADER, CONNECTION_A)
        .expect(200);

      expect(response.body).toHaveProperty('status');
    });
  });
});
