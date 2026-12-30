import { All, Controller, Optional, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { FastifyRequest, FastifyReply } from 'fastify';
import { LicenseService } from '@proprietary/licenses';
import { isNegativeEnvValue } from '../common/utils/env-bool';

const POSTHOG_HOST = process.env.POSTHOG_HOST ?? 'https://eu.i.posthog.com';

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
      reply.status(403).header('content-type', 'application/json').send('{"error":"telemetry disabled"}');
      return;
    }

    // Strip everything up to and including /ingest to get the downstream path + query string
    const ingestIdx = req.url.indexOf('/ingest');
    const downstream = ingestIdx >= 0 ? req.url.slice(ingestIdx + '/ingest'.length) : '/';
    const targetUrl = `${POSTHOG_HOST}${downstream}`;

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
