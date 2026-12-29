import { fetchApi } from './client';
import type {
  AiInstance,
  StoredAiCacheSample,
  OtelTraceSummary,
  StoredOtelSpan,
  SpanCorrelation,
} from '@betterdb/shared';

export interface AiInstanceWithSample {
  instance: AiInstance;
  latest: StoredAiCacheSample | null;
}

export interface AiInstancesResponse {
  instances: AiInstanceWithSample[];
  /** Set on a cluster member: the seed connection that shows the cluster's instances. */
  shownOn?: { connectionId: string; name: string };
  /** Why the instances could not be read. Absent when they were, also when there are none. */
  unread?: string;
}

export const aiObservabilityApi = {
  /** Discovered AI cache/memory instances on the current connection + their latest sample. */
  getInstances: () => fetchApi<AiInstancesResponse>('/ai/instances'),

  /** Time-series history for one instance. */
  getHistory: (field: string, hours = 24) =>
    fetchApi<{ samples: StoredAiCacheSample[] }>(
      `/ai/instances/${encodeURIComponent(field)}/history?hours=${hours}`,
    ).then((r) => r.samples),

  /** Recent ingested traces (OTLP) with per-trace summary. */
  getTraces: (hours = 1, limit = 100) =>
    fetchApi<{ traces: OtelTraceSummary[] }>(`/ai/traces?hours=${hours}&limit=${limit}`).then(
      (r) => r.traces,
    ),

  /** All stored spans for one trace (for the waterfall). */
  getTraceSpans: (traceId: string) =>
    fetchApi<{ spans: StoredOtelSpan[] }>(`/ai/traces/${encodeURIComponent(traceId)}`).then(
      (r) => r.spans,
    ),

  /** Correlate a trace's BetterDB spans with live Valkey state. */
  getTraceCorrelations: (traceId: string) =>
    fetchApi<{ correlations: SpanCorrelation[] }>(
      `/ai/traces/${encodeURIComponent(traceId)}/correlate`,
    ).then((r) => r.correlations),
};
