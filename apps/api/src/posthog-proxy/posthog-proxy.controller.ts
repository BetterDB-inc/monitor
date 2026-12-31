import { All, Controller, Optional, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { FastifyRequest, FastifyReply } from 'fastify';
import { LicenseService } from '@proprietary/licenses';
import { isNegativeEnvValue } from '../common/utils/env-bool';

const POSTHOG_HOST = process.env.POSTHOG_HOST ?? 'https://eu.i.posthog.com';

/**
 * The PostHog URL for a relayed request: the routed path after `/ingest/`
 * placed under POSTHOG_HOST, with the original query string. Returns null
 * when the routed path has `.` or `..` segments or a backslash, which the URL
 * parser would resolve out of a POSTHOG_HOST path prefix, or when the result
 * would not be on the POSTHOG_HOST origin.
 */
function upstreamUrl(req: FastifyRequest): string | null {
  const routed = (req.params as Record<string, string | undefined> | undefined)?.['*'] ?? '';
  if (routed.includes('\\') || routed.split('/').some((s) => s === '.' || s === '..')) {
    return null;
  }
  const queryIdx = req.url.indexOf('?');
  const query = queryIdx >= 0 ? req.url.slice(queryIdx) : '';
  try {
    const base = new URL(POSTHOG_HOST);
    const target = new URL(base.origin);
    target.pathname = `${base.pathname.replace(/\/+$/, '')}/${routed}`;
    target.search = query;
    return target.origin === base.origin ? target.toString() : null;
  } catch {
    return null;
  }
}

@SkipThrottle()
@Controller('ingest')
export class PosthogProxyController {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly licenseService?: LicenseService,
  ) {}

  @All('*')
  async proxy(
    @Req() req: FastifyRequest,
    @Res({ passthrough: false }) reply: FastifyReply,
  ): Promise<void> {
    // The relay is unauthenticated, so it must not reach PostHog when the
    // operator has turned telemetry off (BETTERDB_TELEMETRY) or the license
    // has forced it off (air-gapped).
    if (!this.telemetryEnabled()) {
      reply
        .status(403)
        .header('content-type', 'application/json')
        .send('{"error":"telemetry disabled"}');
      return;
    }

    const targetUrl = upstreamUrl(req);
    if (targetUrl === null) {
      reply.status(400).header('content-type', 'application/json').send('{"error":"bad path"}');
      return;
    }

    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const response = await fetch(targetUrl, {
      method: req.method,
      headers: {
        'content-type': (req.headers['content-type'] as string) ?? 'application/json',
      },
      body: hasBody ? JSON.stringify(req.body) : undefined,
    });

    const contentType = response.headers.get('content-type') ?? 'application/json';
    const body = await response.text();

    reply.status(response.status).header('content-type', contentType).send(body);
  }

  // Same reading of BETTERDB_TELEMETRY as TelemetryClientFactory, plus the
  // LicenseService force-off that TelemetryController folds in.
  private telemetryEnabled(): boolean {
    const raw = this.configService.get('BETTERDB_TELEMETRY');
    if (raw === false || (typeof raw === 'string' && isNegativeEnvValue(raw))) {
      return false;
    }
    return this.licenseService?.isTelemetryEnabled ?? true;
  }
}
