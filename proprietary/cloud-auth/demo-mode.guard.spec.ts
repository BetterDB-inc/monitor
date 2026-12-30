import { ExecutionContext, NotFoundException } from '@nestjs/common';
import { DemoModeGuard } from './demo-mode.guard';

function makeContext(
  host: string,
  method: string,
  url: string,
  extra: Record<string, unknown> = {},
): ExecutionContext {
  const req = { headers: { host }, method, url, ...extra };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('DemoModeGuard', () => {
  let guard: DemoModeGuard;
  const DEMO_HOST = 'demo.app.betterdb.com';
  const OTHER_HOST = 'myworkspace.app.betterdb.com';

  beforeEach(() => {
    guard = new DemoModeGuard();
    process.env.DEMO_HOSTNAME = DEMO_HOST;
  });

  afterEach(() => {
    delete process.env.DEMO_HOSTNAME;
  });

  it('throws NotFoundException on demo host POST /connections', () => {
    const ctx = makeContext(DEMO_HOST, 'POST', '/api/connections');
    expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
  });

  it('passes on demo host GET /connections', () => {
    const ctx = makeContext(DEMO_HOST, 'GET', '/api/connections');
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('passes on non-demo host POST /connections', () => {
    const ctx = makeContext(OTHER_HOST, 'POST', '/api/connections');
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('throws NotFoundException on demo host GET /team', () => {
    const ctx = makeContext(DEMO_HOST, 'GET', '/api/team');
    expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
  });

  it('passes when DEMO_HOSTNAME is not set', () => {
    delete process.env.DEMO_HOSTNAME;
    const ctx = makeContext(DEMO_HOST, 'POST', '/api/connections');
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('throws NotFoundException on demo host POST /monitor/sessions', () => {
    const ctx = makeContext(DEMO_HOST, 'POST', '/api/monitor/sessions');
    expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
  });

  it('throws NotFoundException on demo host DELETE /monitor/sessions/:id', () => {
    const ctx = makeContext(DEMO_HOST, 'DELETE', '/api/monitor/sessions/abc-123');
    expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
  });

  it('passes on demo host GET /monitor/sessions (read is allowed for demo browsing)', () => {
    const ctx = makeContext(DEMO_HOST, 'GET', '/api/monitor/sessions');
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it.each([
    ['POST', '/api/kv-cache/engines'],
    ['PATCH', '/api/kv-cache/engines/e1'],
    ['DELETE', '/api/kv-cache/engines/e1'],
    ['PUT', '/api/kv-cache/settings'],
    ['POST', '/api/kv-cache/footprint/refresh'],
  ])('throws NotFoundException on demo host %s %s', (method, url) => {
    const ctx = makeContext(DEMO_HOST, method, url);
    expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
  });

  it('passes on demo host GET /kv-cache/status (read is allowed for demo browsing)', () => {
    const ctx = makeContext(DEMO_HOST, 'GET', '/api/kv-cache/status');
    expect(guard.canActivate(ctx)).toBe(true);
  });

  // Writes the demo must refuse. Each is checked as sent, with the first
  // letter of its first segment percent-encoded, and with a query string.
  const REFUSED_WRITES: Array<[string, string]> = [
    ['DELETE', '/api/metrics/slowlog'],
    ['DELETE', '/api/metrics/commandlog'],
    ['DELETE', '/api/metrics/latency'],
    ['DELETE', '/api/metrics/acl/log'],
    ['DELETE', '/api/metrics/clients'],
    ['POST', '/api/bulk-delete/preview'],
    ['POST', '/api/bulk-delete/execute'],
    ['POST', '/api/bulk-delete/jobs/j1/cancel'],
    ['POST', '/api/license/refresh'],
    ['POST', '/api/license/activate'],
    ['POST', '/api/license/activate-offline'],
    ['PUT', '/api/actions/kinds/scale/mode'],
    ['POST', '/api/actions/a1/approve'],
    ['POST', '/api/actions/a1/reject'],
    ['POST', '/api/actions/a1/ignore'],
    ['POST', '/api/actions/a1/revert'],
    ['DELETE', '/api/actions/ignores/scale/k1'],
    ['POST', '/api/anomaly/hot-shards/s1/rebalance'],
    ['POST', '/api/anomaly/slot-rebalance/cancel'],
    ['POST', '/api/anomaly/topology-disagreements/full-check'],
    ['POST', '/api/anomaly/events/e1/resolve'],
    ['POST', '/api/anomaly/groups/g1/resolve'],
    ['POST', '/api/anomaly/events/clear-resolved'],
    ['PUT', '/api/anomaly/placement/policy'],
    ['PUT', '/api/anomaly/placement/mode'],
    ['POST', '/api/anomaly/placement/actions/p1/approve'],
    ['POST', '/api/anomaly/placement/actions/p1/rollback'],
    ['POST', '/api/anomaly/placement/pause'],
    ['POST', '/api/anomaly/placement/resume'],
    ['POST', '/api/anomaly/instance/i1/placement/actions/p1/approve'],
    ['POST', '/api/key-analytics/collect'],
    ['DELETE', '/api/key-analytics/snapshots'],
    ['DELETE', '/api/client-analytics/cleanup'],
    ['POST', '/api/cve/scan/refresh'],
    ['PUT', '/api/scaling-readiness/settings'],
    ['PUT', '/api/scale-recommendation/settings'],
    ['POST', '/api/scale-recommendation/snooze'],
    ['PUT', '/api/metric-forecasting/memory/settings'],
    ['POST', '/api/kv-cache/engines'],
    ['POST', '/api/migration/analysis'],
    ['DELETE', '/api/migration/analysis/m1'],
    ['POST', '/api/migration/execution'],
    ['POST', '/api/migration/validation'],
    ['POST', '/api/monitor/sessions'],
    ['DELETE', '/api/monitor/sessions/s1'],
    ['POST', '/api/monitor/triggers'],
    ['DELETE', '/api/monitor/triggers/t1'],
    ['POST', '/api/monitor/schedules'],
    ['DELETE', '/api/monitor/schedules/s1'],
    ['POST', '/api/agent-tokens'],
    ['DELETE', '/api/agent-tokens/t1'],
    ['POST', '/api/workspace/invite'],
    ['DELETE', '/api/workspace/invitations/i1'],
    ['DELETE', '/api/workspace/members/u1'],
    ['PATCH', '/api/workspace/members/u1/role'],
    ['POST', '/api/workspace/ownership/transfer'],
    ['POST', '/api/workspace/databases'],
    ['DELETE', '/api/workspace/databases/d1'],
    ['POST', '/api/invite/tok/accept'],
    ['POST', '/api/connections'],
    ['POST', '/api/connections/test'],
    ['POST', '/api/connections/c1/default'],
    ['POST', '/api/connections/c1/reconnect'],
    ['PATCH', '/api/connections/c1/managed-by'],
    ['DELETE', '/api/connections/c1'],
    ['PUT', '/api/settings'],
    ['POST', '/api/settings/reset'],
    ['PATCH', '/api/settings/anomaly/detectors'],
    ['POST', '/api/webhooks'],
    ['PATCH', '/api/webhooks/w1'],
    ['POST', '/api/webhooks/w1/test'],
    ['POST', '/api/session-explorer/namespaces'],
    ['PUT', '/api/session-explorer/namespaces/n1'],
    ['DELETE', '/api/session-explorer/namespaces/n1'],
    ['POST', '/api/cache-proposals/p1/approve'],
    ['POST', '/api/ai/chat'],
    ['POST', '/api/ai/index-docs'],
    ['POST', '/api/ai/reload-docs'],
    ['POST', '/api/telemetry/event/extra'],
    ['POST', '/api/monitor/sessions/preflight/extra'],
    ['POST', '/api/vector-search/indexes/idx/extra/search'],
    ['POST', '/mcp/telemetry'],
    ['POST', '/mcp/instance/i1/cache-proposals/invalidate'],
    ['POST', '/mcp/instance/i1/memory-proposals/forget'],
    ['POST', '/mcp/cache-proposals/p1/approve'],
    ['POST', '/mcp/instance/i1/cache-simulator/refresh'],
    ['POST', '/v1/traces'],
    ['POST', '/v1/external/metrics'],
  ];

  function encodeFirstLetter(url: string): string {
    const prefix = url.startsWith('/api/') ? '/api/' : '/';
    const rest = url.slice(prefix.length);
    const hex = rest.charCodeAt(0).toString(16);
    return `${prefix}%${hex}${rest.slice(1)}`;
  }

  describe('writes on the demo host', () => {
    it.each(REFUSED_WRITES)('refuses %s %s', (method, url) => {
      expect(() => guard.canActivate(makeContext(DEMO_HOST, method, url))).toThrow(NotFoundException);
    });

    it.each(REFUSED_WRITES)('refuses %s %s when percent-encoded', (method, url) => {
      const encoded = encodeFirstLetter(url);
      expect(encoded).not.toBe(url);
      expect(() => guard.canActivate(makeContext(DEMO_HOST, method, encoded))).toThrow(NotFoundException);
    });

    it.each(REFUSED_WRITES)('refuses %s %s with a query string', (method, url) => {
      const ctx = makeContext(DEMO_HOST, method, `${url}?connectionId=c1`);
      expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
    });

    it.each([
      ['POST', '/api/%63onnections'],
      ['PUT', '/api/%73ettings'],
      ['POST', '/api/%77ebhooks'],
      ['POST', '/api/monitor/%73essions'],
      ['POST', '/%61pi/connections'],
      ['DELETE', '/api/metrics/%73lowlog'],
    ])('refuses %s %s (encoded spelling of a write)', (method, url) => {
      expect(() => guard.canActivate(makeContext(DEMO_HOST, method, url))).toThrow(NotFoundException);
    });

    it.each(['/api/%zz', '/api/connections/%E0%A4%A', '/api/%'])('refuses malformed encoding %s', (url) => {
      expect(() => guard.canActivate(makeContext(DEMO_HOST, 'POST', url))).toThrow(NotFoundException);
      expect(() => guard.canActivate(makeContext(DEMO_HOST, 'GET', url))).toThrow(NotFoundException);
    });

    it('refuses writes from an admin visitor session', () => {
      const ctx = makeContext(DEMO_HOST, 'DELETE', '/api/metrics/slowlog', {
        cloudUser: { userId: 'u1', email: 'a@b.c', role: 'admin', subdomain: 'other' },
        actor: { userId: 'u1', email: 'a@b.c', role: 'admin' },
      });
      expect(() => guard.canActivate(ctx)).toThrow(NotFoundException);
    });

    it.each(['PROPFIND', 'MKCOL', 'TRACE'])('refuses the non-read method %s', (method) => {
      expect(() => guard.canActivate(makeContext(DEMO_HOST, method, '/api/connections'))).toThrow(
        NotFoundException,
      );
    });
  });

  describe('allowed writes on the demo host', () => {
    it.each([
      ['POST', '/api/telemetry/event'],
      ['POST', '/ingest/e/'],
      ['POST', '/ingest/batch?compression=gzip-js'],
      ['POST', '/api/monitor/sessions/preflight'],
      ['POST', '/api/vector-search/indexes/idx/text-search'],
      ['POST', '/api/vector-search/indexes/idx/profile'],
      ['POST', '/api/vector-search/indexes/idx/search'],
      ['POST', '/api/vector-search/indexes/my%20index/search'],
      ['POST', '/api/session-explorer/namespaces/preview'],
      ['POST', '/mcp/instance/i1/memory/notes/recall'],
      ['POST', '/api/%74elemetry/event'],
    ])('allows %s %s', (method, url) => {
      expect(guard.canActivate(makeContext(DEMO_HOST, method, url))).toBe(true);
    });

    it('allows the listed writes for an admin visitor session', () => {
      const ctx = makeContext(DEMO_HOST, 'POST', '/api/vector-search/indexes/idx/search', {
        actor: { userId: 'u1', email: 'a@b.c', role: 'admin' },
      });
      expect(guard.canActivate(ctx)).toBe(true);
    });

    it('only allows the listed method', () => {
      expect(() => guard.canActivate(makeContext(DEMO_HOST, 'PUT', '/api/telemetry/event'))).toThrow(
        NotFoundException,
      );
    });
  });

  describe('reads on the demo host', () => {
    it.each([
      '/api/metrics/config',
      '/api/metrics/slowlog',
      '/api/metrics/clients',
      '/api/workspace/me',
      '/api/workspace/databases',
      '/api/connections',
      '/api/anomaly/events',
      '/api/actions',
      '/api/agent-tokens',
      '/api/kv-cache/status',
      '/api/monitor/sessions?connectionId=c1',
      '/api/system/demo',
      '/api/health',
      '/prometheus/metrics',
      '/api/prometheus/metrics',
      '/mcp/instances',
      '/auth/logout',
      '/auth/callback?token=t',
    ])('allows GET %s, as sent and percent-encoded', (url) => {
      expect(guard.canActivate(makeContext(DEMO_HOST, 'GET', url))).toBe(true);
      expect(guard.canActivate(makeContext(DEMO_HOST, 'GET', encodeFirstLetter(url)))).toBe(true);
    });

    it.each(['HEAD', 'OPTIONS'])('allows %s', (method) => {
      expect(guard.canActivate(makeContext(DEMO_HOST, method, '/api/connections'))).toBe(true);
    });

    it.each([
      '/api/team',
      '/api/team/members',
      '/api/agent/tokens',
      '/api/webhooks',
      '/api/webhooks/w1/deliveries',
      '/api/admin',
      '/api/settings',
      '/api/settings/anomaly/detectors',
      '/settings',
    ])('still hides GET %s, however it is spelled', (url) => {
      expect(() => guard.canActivate(makeContext(DEMO_HOST, 'GET', url))).toThrow(NotFoundException);
      expect(() => guard.canActivate(makeContext(DEMO_HOST, 'GET', encodeFirstLetter(url)))).toThrow(
        NotFoundException,
      );
      expect(() => guard.canActivate(makeContext(DEMO_HOST, 'GET', `${url}?x=1`))).toThrow(NotFoundException);
    });

    it.each(['/api/teams', '/api/settings-export', '/api/webhooksx'])(
      'matches hidden prefixes on whole segments only (%s is not hidden)',
      (url) => {
        expect(guard.canActivate(makeContext(DEMO_HOST, 'GET', url))).toBe(true);
      },
    );
  });

  describe('non-demo host', () => {
    it.each([...REFUSED_WRITES, ['POST', '/api/%63onnections'], ['POST', '/api/%zz']])(
      'passes %s %s',
      (method, url) => {
        expect(guard.canActivate(makeContext(OTHER_HOST, method, url))).toBe(true);
      },
    );

    it.each(['/api/team', '/api/settings', '/api/webhooks'])('passes GET %s', (url) => {
      expect(guard.canActivate(makeContext(OTHER_HOST, 'GET', url))).toBe(true);
    });

    it('passes everything when DEMO_HOSTNAME is empty', () => {
      process.env.DEMO_HOSTNAME = '';
      expect(guard.canActivate(makeContext('', 'DELETE', '/api/metrics/slowlog'))).toBe(true);
    });
  });
});
