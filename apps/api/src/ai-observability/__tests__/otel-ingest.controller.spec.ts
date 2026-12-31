import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import * as protobuf from 'protobufjs';
import type { StoredOtelSpan } from '@betterdb/shared';
import type { StoragePort } from '../../common/interfaces/storage-port.interface';
import { OtelIngestController } from '../otel-ingest.controller';
import { OtelIngestService } from '../otel-ingest.service';

function makeCtrl() {
  const ingest = {
    ingest: jest.fn(async () => ({ stored: 0, received: 0, rejected: 0 })),
  } as unknown as OtelIngestService & { ingest: jest.Mock };
  return { ctrl: new OtelIngestController(ingest), ingest };
}

function fakeReply() {
  return { header: jest.fn() } as unknown as FastifyReply;
}

describe('OtelIngestController.ingestTraces', () => {
  const ENV_KEYS = ['OTEL_INGEST_ENABLED', 'OTEL_INGEST_TOKEN', 'CLOUD_MODE'] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
    }
  });

  // --- response encoding ---

  it.each([
    ['resourceSpans is not an array', { resourceSpans: 5 }],
    ['a resourceSpans entry is null', { resourceSpans: [null] }],
    ['a span is null', { resourceSpans: [{ scopeSpans: [{ spans: [null] }] }] }],
    ['a span attribute is null', { resourceSpans: [{ scopeSpans: [{ spans: [{ attributes: [null] }] }] }] }],
    ['a scope name is not a string', { resourceSpans: [{ scopeSpans: [{ scope: { name: 5 } }] }] }],
    [
      'a resource attribute stringValue is a number',
      { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 1 } }] } }] },
    ],
    [
      'a span attribute key is not a string',
      { resourceSpans: [{ scopeSpans: [{ spans: [{ attributes: [{ key: 1, value: { stringValue: 'x' } }] }] }] }] },
    ],
  ])('returns 400 without ingesting when %s', async (_label, body) => {
    const { ctrl, ingest } = makeCtrl();
    await expect(ctrl.ingestTraces(fakeReply(), body as never, 'application/json')).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });
    expect(ingest.ingest).not.toHaveBeenCalled();
  });

  it('returns JSON {} for a JSON request (no content-type override)', async () => {
    const { ctrl } = makeCtrl();
    const reply = fakeReply();
    const res = await ctrl.ingestTraces(reply, { resourceSpans: [] }, 'application/json');
    expect(res).toEqual({});
    expect(reply.header).not.toHaveBeenCalled();
  });

  it('returns an empty protobuf body + content-type for a protobuf request', async () => {
    const { ctrl } = makeCtrl();
    const reply = fakeReply();
    const res = await ctrl.ingestTraces(reply, Buffer.alloc(0), 'application/x-protobuf');
    expect(Buffer.isBuffer(res)).toBe(true);
    expect((res as Buffer).length).toBe(0);
    expect(reply.header).toHaveBeenCalledWith('content-type', 'application/x-protobuf');
  });

  it('rejects a protobuf content-type whose body is not a buffer', async () => {
    const { ctrl } = makeCtrl();
    await expect(
      ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/x-protobuf'),
    ).rejects.toBeTruthy();
  });

  // --- auth ---

  it('accepts anonymous spans when self-hosted with no token', async () => {
    const { ctrl, ingest } = makeCtrl();
    await ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/json');
    expect(ingest.ingest).toHaveBeenCalledTimes(1);
  });

  it('fails closed in cloud mode when OTEL_INGEST_TOKEN is unset', async () => {
    process.env.CLOUD_MODE = 'true';
    const { ctrl, ingest } = makeCtrl();
    await expect(
      ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/json'),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
    expect(ingest.ingest).not.toHaveBeenCalled();
  });

  it('treats CLOUD_MODE=false as self-hosted (no token required)', async () => {
    process.env.CLOUD_MODE = 'false'; // truthy string, but not the cloud sentinel
    const { ctrl, ingest } = makeCtrl();
    await ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/json');
    expect(ingest.ingest).toHaveBeenCalledTimes(1);
  });

  it('accepts a valid bearer token in cloud mode', async () => {
    process.env.CLOUD_MODE = 'true';
    process.env.OTEL_INGEST_TOKEN = 'secret';
    const { ctrl, ingest } = makeCtrl();
    await ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/json', 'Bearer secret');
    expect(ingest.ingest).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid bearer token when a token is configured', async () => {
    process.env.OTEL_INGEST_TOKEN = 'secret';
    const { ctrl, ingest } = makeCtrl();
    await expect(
      ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/json', 'Bearer wrong'),
    ).rejects.toBeInstanceOf(HttpException);
    expect(ingest.ingest).not.toHaveBeenCalled();
  });

  it('returns 404 when ingestion is disabled', async () => {
    process.env.OTEL_INGEST_ENABLED = 'false';
    const { ctrl } = makeCtrl();
    await expect(
      ctrl.ingestTraces(fakeReply(), { resourceSpans: [] }, 'application/json'),
    ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
  });
});

// Encoded independently of the controller's own proto, so a wrong field number
// on either side shows up.
const WIRE = protobuf.parse(`
syntax = "proto3";
package opentelemetry.proto.collector.trace.v1;
message ExportTraceServiceRequest { repeated ResourceSpans resource_spans = 1; }
message ResourceSpans { repeated ScopeSpans scope_spans = 2; }
message ScopeSpans { InstrumentationScope scope = 1; repeated Span spans = 2; }
message InstrumentationScope { string name = 1; }
message Span { bytes trace_id = 1; bytes span_id = 2; bytes parent_span_id = 4; string name = 5; }
message ExportTraceServiceResponse { ExportTracePartialSuccess partial_success = 1; }
message ExportTracePartialSuccess { int64 rejected_spans = 1; string error_message = 2; }
`).root;
const WireRequest = WIRE.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest');
const WireResponse = WIRE.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse');

describe('OtelIngestController.ingestTraces over the per-request span cap', () => {
  const ENV_KEYS = ['OTEL_MAX_SPANS_PER_REQUEST', 'OTEL_INGEST_ENABLED', 'OTEL_INGEST_TOKEN', 'CLOUD_MODE'] as const;
  let savedEnv: Record<string, string | undefined>;
  let warn: jest.SpyInstance;

  function makeRealCtrl() {
    const saved: StoredOtelSpan[] = [];
    const storage = {
      saveOtelSpans: jest.fn(async (spans: StoredOtelSpan[]) => {
        saved.push(...spans);
        return spans.length;
      }),
    } as unknown as StoragePort;
    return { ctrl: new OtelIngestController(new OtelIngestService(storage)), saved };
  }

  // `count` root spans from a @betterdb/* scope, plus one filtered non-betterdb child.
  function spans(count: number) {
    return Array.from({ length: count }, (_, i) => ({ traceId: `${i}`.padStart(32, 'a'), spanId: `${i}`.padStart(16, 'b') }));
  }
  function jsonBody(count: number) {
    return {
      resourceSpans: [
        {
          scopeSpans: [
            { scope: { name: 'other' }, spans: [{ traceId: 'f'.repeat(32), spanId: 'f'.repeat(16), parentSpanId: 'e'.repeat(16) }] },
            { scope: { name: '@betterdb/agent-cache' }, spans: spans(count).map((s) => ({ ...s, name: 'x' })) },
          ],
        },
      ],
    };
  }
  function protobufBody(count: number): Buffer {
    const hex = (h: string) => Buffer.from(h, 'hex');
    const message = WireRequest.fromObject({
      resourceSpans: [
        {
          scopeSpans: [
            {
              scope: { name: 'other' },
              spans: [{ traceId: hex('f'.repeat(32)), spanId: hex('f'.repeat(16)), parentSpanId: hex('e'.repeat(16)) }],
            },
            {
              scope: { name: '@betterdb/agent-cache' },
              spans: spans(count).map((s) => ({ traceId: hex(s.traceId), spanId: hex(s.spanId), name: 'x' })),
            },
          ],
        },
      ],
    });
    return Buffer.from(WireRequest.encode(message).finish());
  }

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.OTEL_MAX_SPANS_PER_REQUEST = '3';
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
      else delete process.env[k];
    }
  });

  it('caps a JSON request and reports the dropped spans as partial success', async () => {
    const { ctrl, saved } = makeRealCtrl();
    const res = await ctrl.ingestTraces(fakeReply(), jsonBody(5), 'application/json');
    expect(saved).toHaveLength(3);
    expect(res).toEqual({
      partialSuccess: {
        rejectedSpans: '2',
        errorMessage: 'dropped 2 span(s) over the per-request limit (OTEL_MAX_SPANS_PER_REQUEST)',
      },
    });
  });

  it('caps a protobuf request and encodes the partial success in the response', async () => {
    const { ctrl, saved } = makeRealCtrl();
    const reply = fakeReply();
    const res = await ctrl.ingestTraces(reply, protobufBody(5), 'application/x-protobuf');
    expect(saved).toHaveLength(3);
    expect(reply.header).toHaveBeenCalledWith('content-type', 'application/x-protobuf');
    const decoded = WireResponse.toObject(WireResponse.decode(res as Buffer), { longs: String });
    expect(decoded).toEqual({
      partialSuccess: {
        rejectedSpans: '2',
        errorMessage: 'dropped 2 span(s) over the per-request limit (OTEL_MAX_SPANS_PER_REQUEST)',
      },
    });
  });

  it.each([
    ['JSON', 'application/json'],
    ['protobuf', 'application/x-protobuf'],
  ])('answers a %s request at the cap with full success; the filtered span is not rejected', async (_label, type) => {
    const { ctrl, saved } = makeRealCtrl();
    const body = type === 'application/json' ? jsonBody(3) : protobufBody(3);
    const res = await ctrl.ingestTraces(fakeReply(), body as never, type);
    expect(saved).toHaveLength(3);
    if (type === 'application/json') expect(res).toEqual({});
    else expect((res as Buffer).length).toBe(0);
  });
});
