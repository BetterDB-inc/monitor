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
 * when the result is not on the POSTHOG_HOST origin or not under its path
 * prefix. The URL parser resolves dot segments, including encoded ones, and
 * drops tabs and newlines, so the prefix is checked on the parsed result. The
 * routed path is also refused when it still holds a `%` or `;` after the
 * router's decoding: PostHog paths have neither, and a server behind
 * POSTHOG_HOST may decode them again or read `..;` as `..`.
 */
function upstreamUrl(req: FastifyRequest): string | null {
  const routed = (req.params as Record<string, string | undefined> | undefined)?.['*'] ?? '';
  if (/[\\%;]/.test(routed) || routed.split('/').some((s) => s === '.' || s === '..')) {
    return null;
  }
  const queryIdx = req.url.indexOf('?');
  const query = queryIdx >= 0 ? req.url.slice(queryIdx) : '';
  try {
    const base = new URL(POSTHOG_HOST);
    const prefix = base.pathname.replace(/\/+$/, '');
    const target = new URL(base.origin);
    target.pathname = `${prefix}/${routed}`;
    target.search = query;
    if (target.origin !== base.origin || !target.pathname.startsWith(`${prefix}/`)) {
      return null;
    }
    return target.toString();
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
