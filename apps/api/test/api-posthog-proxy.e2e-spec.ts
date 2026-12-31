import { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { LicenseService } from '@proprietary/licenses';
import { createTestApp } from './test-utils';

const POSTHOG_HOST = process.env.POSTHOG_HOST ?? 'https://eu.i.posthog.com';

function mockPosthog(status: number, body: string) {
  return jest.spyOn(global, 'fetch').mockResolvedValueOnce({
    status,
    text: () => Promise.resolve(body),
    headers: { get: (k: string) => (k === 'content-type' ? 'application/json' : null) },
  } as any);
}

describe('PostHog Proxy (E2E)', () => {
  let app: NestFastifyApplication;
  const savedEnv = {
    BETTERDB_TELEMETRY: process.env.BETTERDB_TELEMETRY,
    TELEMETRY_PROVIDER: process.env.TELEMETRY_PROVIDER,
  };

  beforeAll(async () => {
    // setup-env.ts turns telemetry off for every test, and the relay refuses
    // requests then. Turn it on for this spec. The noop provider keeps the
    // app's own telemetry from using the fetch mocks below.
    process.env.BETTERDB_TELEMETRY = 'true';
    process.env.TELEMETRY_PROVIDER = 'noop';
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('POST /ingest/e/', () => {
    it('proxies event capture and returns upstream response', async () => {
      const fetchSpy = mockPosthog(200, '{"status":1}');

      const res = await request(app.getHttpServer())
        .post('/ingest/e/')
        .send({ event: 'pageview', distinct_id: 'user_1' })
        .expect(200);

      expect(res.body).toEqual({ status: 1 });
      expect(fetchSpy).toHaveBeenCalledWith(
        `${POSTHOG_HOST}/e/`,
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('forwards the request body to PostHog', async () => {
      const fetchSpy = mockPosthog(200, '{"status":1}');
      const payload = { event: 'click', distinct_id: 'user_2', properties: { btn: 'signup' } };

      await request(app.getHttpServer()).post('/ingest/e/').send(payload).expect(200);

      expect(fetchSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ body: JSON.stringify(payload) }),
      );
    });
  });

  describe('POST /ingest/decide', () => {
    it('proxies feature flag evaluation', async () => {
      const fetchSpy = mockPosthog(200, '{"featureFlags":{"my-flag":true}}');

      const res = await request(app.getHttpServer())
        .post('/ingest/decide')
        .send({ token: 'abc', distinct_id: 'user_1' })
        .expect(200);

      expect(res.body).toHaveProperty('featureFlags');
      expect(fetchSpy).toHaveBeenCalledWith(`${POSTHOG_HOST}/decide`, expect.any(Object));
    });
  });

  describe('POST /ingest/batch/', () => {
    it('proxies batch event ingestion', async () => {
      const fetchSpy = mockPosthog(200, '{"status":1}');

      await request(app.getHttpServer())
        .post('/ingest/batch/')
        .send({ batch: [{ event: 'e1', distinct_id: 'u1' }] })
        .expect(200);

      expect(fetchSpy).toHaveBeenCalledWith(`${POSTHOG_HOST}/batch/`, expect.any(Object));
    });
  });

  describe('upstream host', () => {
    const origin = new URL(POSTHOG_HOST).origin;

    it('relays the routed path with its query string', async () => {
      const fetchSpy = mockPosthog(200, '{"status":1}');

      await request(app.getHttpServer())
        .post('/ingest/i/v0/e/?ip=1&ver=1.200.0')
        .send({ event: 'x' })
        .expect(200);

      expect(fetchSpy).toHaveBeenCalledWith(
        `${origin}/i/v0/e/?ip=1&ver=1.200.0`,
        expect.any(Object),
      );
    });

    it.each([
      '/%69ngest/x/ingest@example.org/e/',
      '/%69ngest/x/ingest:8443/e/',
      '/%69ngest/x/ingest.example.org:8443/e/?a=1',
      '/ingest/%2F%2Fexample.org:8443/e/',
    ])('keeps %s on the configured host and port', async (path) => {
      const fetchSpy = mockPosthog(200, '{}');

      await request(app.getHttpServer()).post(path).send({ event: 'x' }).expect(200);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(new URL(fetchSpy.mock.calls[0][0] as string).origin).toBe(origin);
    });

    it.each([
      '/ingest/%5C%5Cexample.org/e/',
      '/ingest/..%2F..%2Fadmin?x=1',
      '/ingest/e%2F..%2F..%2Fadmin',
    ])('refuses %s with 400 and no upstream request', async (path) => {
      const fetchSpy = mockPosthog(200, '{}');
      fetchSpy.mockClear();

      await request(app.getHttpServer()).post(path).send({ event: 'x' }).expect(400);

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('forwards upstream 400 status', async () => {
      mockPosthog(400, '{"error":"invalid token"}');

      await request(app.getHttpServer()).post('/ingest/e/').send({ event: 'x' }).expect(400);
    });

    it('forwards upstream 503 status', async () => {
      mockPosthog(503, '{"error":"service unavailable"}');

      await request(app.getHttpServer()).post('/ingest/e/').send({ event: 'x' }).expect(503);
    });
  });

  describe('telemetry disabled', () => {
    it('refuses without an upstream request when BETTERDB_TELEMETRY is turned off', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({} as any);
      process.env.BETTERDB_TELEMETRY = 'off';
      try {
        await request(app.getHttpServer()).post('/ingest/e/').send({ event: 'x' }).expect(403);
      } finally {
        process.env.BETTERDB_TELEMETRY = 'true';
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses without an upstream request when the license forces telemetry off', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({} as any);
      jest.spyOn(app.get(LicenseService), 'isTelemetryEnabled', 'get').mockReturnValue(false);

      await request(app.getHttpServer()).post('/ingest/e/').send({ event: 'x' }).expect(403);

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
