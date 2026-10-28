import { Logger } from '@nestjs/common';
import { clientRollupBucketStart } from '@betterdb/shared';
import { StoragePort } from '../common/interfaces/storage-port.interface';

const MS_PER_SECOND = 1000;

/**
 * One prune pass over every store that accumulates monitoring history, keyed
 * by a stable name for logging. Shared by the cloud tier-based sweep and the
 * self-hosted local sweep so the two never drift on which tables are covered.
 *
 * `sampleCutoff` applies to the high-volume sample stores (command/latency
 * stats samples, vector index snapshots, KV cache engine samples), which in
 * cloud keep a tighter 7-day cap than the tier's analytics window.
 * Self-hosted passes one cutoff for everything, so it defaults to `cutoff`.
 *
 * A store that fails to prune is reported as -1 and does not stop the sweep.
 */
export async function runRetentionSweep(
  storage: StoragePort,
  cutoff: number,
  logger: Logger,
  sampleCutoff: number = cutoff,
): Promise<Record<string, number>> {
  const pruneOps: Array<{ name: string; fn: () => Promise<number> }> = [
    { name: 'slowlog', fn: () => storage.pruneOldSlowLogEntries(cutoff) },
    { name: 'commandlog', fn: () => storage.pruneOldCommandLogEntries(cutoff) },
    { name: 'client_snapshots', fn: () => storage.pruneOldClientSnapshots(cutoff) },
    // The rollup poller also trims rollups hourly to
    // CLIENT_ANALYTICS_ROLLUP_RETENTION_DAYS, but only for registered
    // connections; this reclaims rollups of removed connections and applies
    // the general window when it is the shorter one. Compared to bucket_start,
    // so the cutoff is aligned down to its bucket: only buckets wholly before
    // the cutoff go. Deleting the bucket that straddles it would drop the
    // rollup while the raw snapshots captured after the cutoff survive (raw
    // rows compare captured_at), and those are never re-folded.
    {
      name: 'client_analytics_rollups',
      fn: () => storage.pruneOldClientAnalyticsRollups(clientRollupBucketStart(cutoff)),
    },
    { name: 'anomaly_events', fn: () => storage.pruneOldAnomalyEvents(cutoff) },
    { name: 'correlated_groups', fn: () => storage.pruneOldCorrelatedGroups(cutoff) },
    { name: 'incident_boundaries', fn: () => storage.pruneOldIncidentBoundaries(cutoff) },
    { name: 'key_patterns', fn: () => storage.pruneOldKeyPatternSnapshots(cutoff) },
    { name: 'hot_keys', fn: () => storage.pruneOldHotKeys(cutoff) },
    { name: 'acl_entries', fn: () => storage.pruneOldEntries(Math.floor(cutoff / MS_PER_SECOND)) },
    { name: 'webhook_deliveries', fn: () => storage.pruneOldDeliveries(cutoff) },
    {
      name: 'maintenance_windows',
      fn: () => storage.getMaintenanceWindowRepository().prune(cutoff),
    },
    { name: 'latency_snapshots', fn: () => storage.pruneOldLatencySnapshots(cutoff) },
    { name: 'latency_histograms', fn: () => storage.pruneOldLatencyHistograms(cutoff) },
    { name: 'memory_snapshots', fn: () => storage.pruneOldMemorySnapshots(cutoff) },
    { name: 'scaling_readiness_scores', fn: () => storage.pruneOldScalingReadinessScores(cutoff) },
    // The scaling recommendation collector also keeps its own 35-day window; this
    // applies a shorter tier window, and reclaims removed clusters.
    {
      name: 'cluster_node_load_samples',
      fn: () => storage.pruneOldClusterNodeLoadSamples(cutoff),
    },
    { name: 'scale_recommendations', fn: () => storage.pruneOldScaleRecommendations(cutoff) },
    { name: 'kv_cache_footprint_snapshots', fn: () => storage.pruneOldKvCacheFootprintSnapshots(cutoff) },
    { name: 'kv_cache_engine_samples', fn: () => storage.pruneOldKvCacheEngineSamples(sampleCutoff) },
    { name: 'capture_chunks', fn: () => storage.pruneOldCaptureChunks(cutoff) },
    { name: 'capture_sessions', fn: () => storage.pruneOldCaptureSessions(cutoff) },
    { name: 'capture_triggers', fn: () => storage.pruneOldCaptureTriggers(cutoff) },
    { name: 'scheduled_captures', fn: () => storage.pruneOldScheduledCaptures(cutoff) },
    { name: 'ai_cache_samples', fn: () => storage.pruneOldAiCacheSamples(cutoff) },
    { name: 'otel_spans', fn: () => storage.pruneOldOtelSpans(cutoff) },
    // The sample stores are also trimmed hourly by their pollers, but only for
    // connections that are registered and reachable — the sweep is what
    // reclaims rows left behind by removed or unreachable connections.
    { name: 'command_stats_samples', fn: () => storage.pruneOldCommandStatsSamples(sampleCutoff) },
    { name: 'latency_stats_samples', fn: () => storage.pruneOldLatencyStatsSamples(sampleCutoff) },
    {
      name: 'replication_divergence_windows',
      fn: () => storage.pruneOldReplicationDivergenceWindows(sampleCutoff),
    },
    {
      name: 'vector_index_snapshots',
      fn: () => storage.pruneOldVectorIndexSnapshots(sampleCutoff),
    },
  ];

  const results: Record<string, number> = {};
  for (const op of pruneOps) {
    try {
      results[op.name] = await op.fn();
    } catch (err) {
      logger.error(`Failed to prune ${op.name}:`, err);
      results[op.name] = -1;
    }
  }
  return results;
}

export function totalPruned(results: Record<string, number>): number {
  return Object.values(results)
    .filter((v) => v > 0)
    .reduce((a, b) => a + b, 0);
}
