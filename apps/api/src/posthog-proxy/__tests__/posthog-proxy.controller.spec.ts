import { PosthogProxyController } from '../posthog-proxy.controller';

const POSTHOG_HOST = process.env.POSTHOG_HOST ?? 'https://eu.i.posthog.com';

function makeReply() {
  const reply = {
    status: jest.fn(),
    header: jest.fn(),
    send: jest.fn(),
  };
  reply.status.mockReturnValue(reply);
  reply.header.mockReturnValue(reply);
  return reply;
}

type ReqOverrides = Partial<{
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  params: Record<string, string>;
}>;

// The router's wildcard parameter: the decoded path after `/ingest/`.
function routedPath(url: string): string {
  const match = /\/ingest\/(.*)$/s.exec(decodeURIComponent(url.split('?')[0]));
  return match ? match[1] : '';
}

function makeReq(overrides: ReqOverrides = {}) {
  const url = overrides.url ?? '/ingest/e/';
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { event: 'pageview', distinct_id: 'user_1' },
    params: { '*': routedPath(url) },
    ...overrides,
    url,
  } as any;
}

function mockFetchResponse(status: number, body: string, contentType = 'application/json') {
  return jest.spyOn(global, 'fetch').mockResolvedValueOnce({
    status,
    text: () => Promise.resolve(body),
    headers: { get: (k: string) => (k === 'content-type' ? contentType : null) },
  } as any);
}

describe('PosthogProxyController', () => {
  let controller: PosthogProxyController;
  const makeConfig = (telemetry?: unknown) =>
    ({ get: jest.fn().mockReturnValue(telemetry) }) as any;

  beforeEach(() => {
    controller = new PosthogProxyController(makeConfig(undefined));
    jest.restoreAllMocks();
  });

  describe('telemetry disabled', () => {
    it.each([false, 'false', '0', 'off', 'no'])(
      'refuses without an upstream request when BETTERDB_TELEMETRY=%p',
      async (value) => {
        const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({} as Response);
        controller = new PosthogProxyController(makeConfig(value));
        const reply = makeReply();
        await controller.proxy(makeReq(), reply as any);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(reply.status).toHaveBeenCalledWith(403);
      },
    );

    it('refuses when the license has forced telemetry off', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({} as Response);
      controller = new PosthogProxyController(makeConfig(true), {
        isTelemetryEnabled: false,
      } as any);
      const reply = makeReply();
      await controller.proxy(makeReq(), reply as any);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(reply.status).toHaveBeenCalledWith(403);
    });

    it('relays when telemetry is enabled', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      controller = new PosthogProxyController(makeConfig(true), {
        isTelemetryEnabled: true,
      } as any);
      await controller.proxy(makeReq(), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalled();
    });
  });

  describe('URL routing', () => {
    it('forwards /ingest/e/ → {POSTHOG_HOST}/e/', async () => {
      const fetchSpy = mockFetchResponse(200, '{"status":1}');
      await controller.proxy(makeReq({ url: '/ingest/e/' }), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalledWith(`${POSTHOG_HOST}/e/`, expect.any(Object));
    });

    it('forwards /ingest/decide → {POSTHOG_HOST}/decide', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(
        makeReq({ url: '/ingest/decide', method: 'POST' }),
        makeReply() as any,
      );
      expect(fetchSpy).toHaveBeenCalledWith(`${POSTHOG_HOST}/decide`, expect.any(Object));
    });

    it('strips /api/ingest prefix in production', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(
        makeReq({ url: '/api/ingest/batch/', method: 'POST' }),
        makeReply() as any,
      );
      expect(fetchSpy).toHaveBeenCalledWith(`${POSTHOG_HOST}/batch/`, expect.any(Object));
    });

    it('preserves query strings', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(
        makeReq({ url: '/ingest/decide?v=1&token=abc', method: 'POST' }),
        makeReply() as any,
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        `${POSTHOG_HOST}/decide?v=1&token=abc`,
        expect.any(Object),
      );
    });
  });

  describe('upstream host', () => {
    const origin = new URL(POSTHOG_HOST).origin;

    it.each([
      ['/ingest/e/', `${origin}/e/`],
      [
        '/ingest/i/v0/e/?ip=1&_=1700000000000&ver=1.200.0',
        `${origin}/i/v0/e/?ip=1&_=1700000000000&ver=1.200.0`,
      ],
      ['/ingest/flags/?v=2&config=true', `${origin}/flags/?v=2&config=true`],
      ['/ingest/static/array.js', `${origin}/static/array.js`],
    ])('relays %s to %s', async (url, expected) => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(makeReq({ url }), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalledWith(expected, expect.any(Object));
    });

    it.each([
      '/%69ngest/x/ingest@example.org/e/',
      '/%69ngest/x/ingest:8443/e/',
      '/%69ngest/x/ingest.example.org/e/',
      '/api/%69ngest/x/ingest@example.org:8443/e/?a=1',
      '/ingest/%2F%2Fexample.org/e/',
      '/ingest/%2F%2Fexample.org:8443/e/',
      '/ingest/@example.org/e/',
      '/ingest/:8443/e/',
      '/ingest/e%3F@example.org/',
      '/ingest/e%23@example.org/',
    ])('keeps %s on the configured host and port', async (url) => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(makeReq({ url }), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const target = new URL(fetchSpy.mock.calls[0][0] as string);
      expect(target.origin).toBe(origin);
      expect(target.hostname).toBe(new URL(POSTHOG_HOST).hostname);
      expect(target.port).toBe(new URL(POSTHOG_HOST).port);
    });

    it.each([
      '/ingest/%5C%5Cexample.org/e/',
      '/ingest/..%2F..%2F%2Fexample.org/e/',
      '/ingest/../admin',
      '/ingest/..%2Fadmin?x=1',
      '/ingest/e/./x',
      '/ingest/e%2F..%2F..%2Fadmin',
    ])('refuses %s with 400 and no upstream request', async (url) => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({} as Response);
      const reply = makeReply();
      await controller.proxy(makeReq({ url }), reply as any);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(reply.status).toHaveBeenCalledWith(400);
    });

    it('keeps a relayed path under a POSTHOG_HOST path prefix', async () => {
      const previous = process.env.POSTHOG_HOST;
      process.env.POSTHOG_HOST = 'https://proxy.example.com/posthog/';
      try {
        let Prefixed: typeof PosthogProxyController | undefined;
        jest.isolateModules(() => {
          Prefixed = require('../posthog-proxy.controller').PosthogProxyController;
        });
        const prefixed = new Prefixed!(makeConfig(undefined));
        const fetchSpy = mockFetchResponse(200, '{}');
        await prefixed.proxy(makeReq({ url: '/ingest/e/?v=1' }), makeReply() as any);
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://proxy.example.com/posthog/e/?v=1',
          expect.any(Object),
        );

        for (const url of [
          '/ingest/..%2F..%2Fadmin?x=1',
          '/ingest/%252e%252e/admin',
          '/ingest/.%252e/admin',
          '/ingest/%252e./admin',
          '/ingest/.%09./admin',
          '/ingest/%09..%2Fadmin',
          '/ingest/e%2F..%0A%2F..%0A%2Fadmin',
          '/ingest/e%2F.%0D.%2F.%0D.%2Fadmin',
          '/ingest/e%2F.%0D.%2F..%2Fadmin',
        ]) {
          const refusedFetch = jest.spyOn(global, 'fetch').mockResolvedValue({} as Response);
          refusedFetch.mockClear();
          const reply = makeReply();
          await prefixed.proxy(makeReq({ url }), reply as any);
          expect(refusedFetch).not.toHaveBeenCalled();
          expect(reply.status).toHaveBeenCalledWith(400);
        }

        // Dot segments that stay inside the prefix are resolved and relayed.
        const nested = mockFetchResponse(200, '{}');
        nested.mockClear();
        await prefixed.proxy(
          makeReq({ url: '/ingest/static/%252e%252e/array.js' }),
          makeReply() as any,
        );
        expect(nested).toHaveBeenCalledWith(
          'https://proxy.example.com/posthog/array.js',
          expect.any(Object),
        );

        // An encoded slash stays encoded, so the dots are not a segment of their own.
        const encodedSlash = mockFetchResponse(200, '{}');
        encodedSlash.mockClear();
        await prefixed.proxy(makeReq({ url: '/ingest/%252E%252E%252Fadmin' }), makeReply() as any);
        expect(encodedSlash).toHaveBeenCalledWith(
          'https://proxy.example.com/posthog/%2E%2E%2Fadmin',
          expect.any(Object),
        );
      } finally {
        if (previous === undefined) delete process.env.POSTHOG_HOST;
        else process.env.POSTHOG_HOST = previous;
      }
    });

    it('uses the routed path, not the raw URL', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(
        makeReq({ url: '/ingest/other/ingest/e/?a=1', params: { '*': 'e/' } }),
        makeReply() as any,
      );
      expect(fetchSpy).toHaveBeenCalledWith(`${origin}/e/?a=1`, expect.any(Object));
    });
  });

  describe('request forwarding', () => {
    it('forwards POST body as JSON', async () => {
      const fetchSpy = mockFetchResponse(200, '{"status":1}');
      const body = { event: 'click', distinct_id: 'u1' };
      await controller.proxy(makeReq({ body, method: 'POST' }), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
      );
    });

    it('sends no body for GET requests', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(makeReq({ method: 'GET', url: '/ingest/flags/' }), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ body: undefined }),
      );
    });

    it('forwards content-type header', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(
        makeReq({ headers: { 'content-type': 'application/json; charset=utf-8' } }),
        makeReply() as any,
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ 'content-type': 'application/json; charset=utf-8' }),
        }),
      );
    });

    it('defaults content-type to application/json when absent', async () => {
      const fetchSpy = mockFetchResponse(200, '{}');
      await controller.proxy(makeReq({ headers: {} }), makeReply() as any);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ 'content-type': 'application/json' }),
        }),
      );
    });
  });

  describe('response forwarding', () => {
    it('returns the upstream status code', async () => {
      mockFetchResponse(200, '{"status":1}');
      const reply = makeReply();
      await controller.proxy(makeReq(), reply as any);
      expect(reply.status).toHaveBeenCalledWith(200);
    });

    it('forwards upstream error status codes', async () => {
      mockFetchResponse(400, '{"error":"bad request"}');
      const reply = makeReply();
      await controller.proxy(makeReq(), reply as any);
      expect(reply.status).toHaveBeenCalledWith(400);
    });

    it('forwards the upstream response body', async () => {
      mockFetchResponse(200, '{"status":1}');
      const reply = makeReply();
      await controller.proxy(makeReq(), reply as any);
      expect(reply.send).toHaveBeenCalledWith('{"status":1}');
    });

    it('forwards the upstream content-type header', async () => {
      mockFetchResponse(200, '{"status":1}', 'application/json; charset=utf-8');
      const reply = makeReply();
      await controller.proxy(makeReq(), reply as any);
      expect(reply.header).toHaveBeenCalledWith('content-type', 'application/json; charset=utf-8');
    });

    it('defaults content-type to application/json when upstream omits it', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        status: 200,
        text: () => Promise.resolve('{}'),
        headers: { get: () => null },
      } as any);
      const reply = makeReply();
      await controller.proxy(makeReq(), reply as any);
      expect(reply.header).toHaveBeenCalledWith('content-type', 'application/json');
    });
  });
});
