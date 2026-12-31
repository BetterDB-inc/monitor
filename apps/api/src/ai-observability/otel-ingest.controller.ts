import {
  Controller,
  Post,
  Body,
  Headers,
  Res,
  HttpCode,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiExcludeEndpoint } from '@nestjs/swagger';
import { OtelIngestService, OtlpTraceRequest, type OtelIngestResult } from './otel-ingest.service';
import { decodeOtlpTraceProtobuf, encodeOtlpTraceResponse, type TracePartialSuccess } from './otlp-protobuf';
import { assertOtlpIngestAuthorized } from './otel-ingest-auth';
import { assertOtlpTraceShape } from './otlp-json-shape';

/**
 * OTLP/HTTP trace ingestion. Exporters POST an ExportTraceServiceRequest here.
 * Excluded from the global `api` prefix so the path is the OTLP-standard
 * `/v1/traces` (see main.ts). Accepts both encodings:
 *   - `application/json`      (set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`)
 *   - `application/x-protobuf` (the OTel SDK default `http/protobuf`)
 *
 * Auth: if `OTEL_INGEST_TOKEN` is set, requires `Authorization: Bearer <token>`.
 * In CLOUD_MODE the path is allowlisted past session auth, so the token is
 * mandatory there: the endpoint fails closed when it is unconfigured rather
 * than accepting anonymous spans into a tenant's store.
 * Gate: `OTEL_INGEST_ENABLED` set to `false`, `0`, `no` or `off` disables the endpoint.
 */
/**
 * Tighter per-route limit than the deliberately loose global throttle
 * (10,000/min): the route is public on default self-hosted installs, so this
 * bounds how fast an anonymous sender can grow the span store between
 * retention sweeps. 600/min (10 rps avg per IP) is far above what batching
 * OTel exporters send, which flush on multi-second intervals.
 */
const OTLP_ROUTE_THROTTLE = { default: { limit: 600, ttl: 60_000 } };

type JsonResponse = Record<string, never> | { partialSuccess: { rejectedSpans: string; errorMessage: string } };

/**
 * Only spans dropped by the per-request cap are reported as rejected. Spans
 * filtered out on purpose (neither @betterdb/* nor a root) or skipped for an
 * invalid id are not: the exporter cannot do anything about them, and counting
 * every filtered span would make a normal application's exports look like
 * failures.
 */
function toTracePartialSuccess(result: OtelIngestResult): TracePartialSuccess | null {
  if (result.rejected <= 0) return null;
  return {
    rejectedSpans: result.rejected,
    errorMessage: `dropped ${result.rejected} span(s) over the per-request limit (OTEL_MAX_SPANS_PER_REQUEST)`,
  };
}

@ApiTags('ai-observability')
@Controller('v1')
export class OtelIngestController {
  constructor(private readonly ingest: OtelIngestService) {}

  @Post('traces')
  @Throttle(OTLP_ROUTE_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'OTLP/HTTP trace ingestion endpoint (JSON or protobuf)' })
  @ApiExcludeEndpoint()
  async ingestTraces(
    @Res({ passthrough: true }) reply: FastifyReply,
    @Body() body: OtlpTraceRequest | Buffer,
    @Headers('content-type') contentType?: string,
    @Headers('authorization') auth?: string,
  ): Promise<Buffer | JsonResponse> {
    assertOtlpIngestAuthorized(auth);

    const isProtobuf = (contentType ?? '').includes('application/x-protobuf');
    let request: OtlpTraceRequest;
    if (isProtobuf) {
      if (!Buffer.isBuffer(body)) {
        throw new HttpException('Expected a protobuf body', HttpStatus.BAD_REQUEST);
      }
      try {
        request = decodeOtlpTraceProtobuf(body);
      } catch (err) {
        throw new HttpException(
          `Failed to decode OTLP protobuf: ${err instanceof Error ? err.message : 'unknown'}`,
          HttpStatus.BAD_REQUEST,
        );
      }
    } else {
      request = (body as OtlpTraceRequest) ?? {};
      assertOtlpTraceShape(request);
    }

    // Stamp receive time here (Date.now is unavailable inside pure helpers only).
    const partial = toTracePartialSuccess(await this.ingest.ingest(request, Date.now()));

    // OTLP/HTTP requires the response to match the request encoding. An empty
    // ExportTraceServiceResponse signals full success in both: `{}` for JSON,
    // zero bytes for protobuf. Spans the cap dropped come back as partial_success.
    if (isProtobuf) {
      reply.header('content-type', 'application/x-protobuf');
      return encodeOtlpTraceResponse(partial);
    }
    if (!partial) return {};
    return {
      partialSuccess: {
        rejectedSpans: String(partial.rejectedSpans),
        errorMessage: partial.errorMessage,
      },
    };
  }
}
