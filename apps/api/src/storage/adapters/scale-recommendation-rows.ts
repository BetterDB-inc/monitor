import type {
  ClusterNodeLoadSample,
  ScaleCpuSource,
  ScaleEvaluation,
  ScaleRecommendation,
} from '@betterdb/shared';

// Shared by the sqlite and postgres adapters. JSON columns are TEXT in both, as the
// actions tables are.
export const SCALE_RECOMMENDATION_DDL = `
  CREATE TABLE IF NOT EXISTS cluster_node_load_samples (
    cluster_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    shard_id TEXT NOT NULL,
    address TEXT NOT NULL,
    timestamp BIGINT NOT NULL,
    primary_count INTEGER NOT NULL,
    cpu_busy DOUBLE PRECISION,
    cpu_source TEXT NOT NULL,
    used_memory BIGINT NOT NULL,
    maxmemory BIGINT NOT NULL,
    maxmemory_policy TEXT NOT NULL,
    evicted_per_sec DOUBLE PRECISION,
    ops_per_sec DOUBLE PRECISION NOT NULL,
    connected_clients INTEGER NOT NULL,
    io_threads_active INTEGER NOT NULL,
    event_loop_busy DOUBLE PRECISION,
    slot_cpu_usec_per_sec DOUBLE PRECISION,
    slot_count INTEGER NOT NULL,
    PRIMARY KEY (cluster_id, timestamp, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_cluster_node_load_samples_ts
    ON cluster_node_load_samples(timestamp);

  CREATE TABLE IF NOT EXISTS scale_evaluations (
    cluster_id TEXT PRIMARY KEY,
    evaluated_at BIGINT NOT NULL,
    evaluation TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS scale_recommendation_settings (
    cluster_id TEXT PRIMARY KEY,
    settings TEXT NOT NULL,
    updated_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS scale_recommendations (
    id TEXT PRIMARY KEY,
    cluster_id TEXT NOT NULL,
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    opened_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    last_recommended_at BIGINT NOT NULL,
    closed_at BIGINT,
    acted_on_at BIGINT,
    current_shards INTEGER NOT NULL,
    target_shards INTEGER NOT NULL,
    uncapped_target INTEGER NOT NULL,
    rules TEXT NOT NULL,
    evidence TEXT NOT NULL,
    target_history TEXT NOT NULL,
    snooze TEXT,
    acted_on TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_scale_recommendations_cluster
    ON scale_recommendations(cluster_id, opened_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_scale_recommendations_open
    ON scale_recommendations(cluster_id, direction)
    WHERE status = 'open';
`;

export const LOAD_SAMPLE_COLUMNS = [
  'cluster_id',
  'node_id',
  'shard_id',
  'address',
  'timestamp',
  'primary_count',
  'cpu_busy',
  'cpu_source',
  'used_memory',
  'maxmemory',
  'maxmemory_policy',
  'evicted_per_sec',
  'ops_per_sec',
  'connected_clients',
  'io_threads_active',
  'event_loop_busy',
  'slot_cpu_usec_per_sec',
  'slot_count',
] as const;

export function loadSampleParams(sample: ClusterNodeLoadSample): unknown[] {
  return [
    sample.clusterId,
    sample.nodeId,
    sample.shardId,
    sample.address,
    sample.timestamp,
    sample.primaryCount,
    sample.cpuBusy,
    sample.cpuSource,
    sample.usedMemory,
    sample.maxmemory,
    sample.maxmemoryPolicy,
    sample.evictedPerSec,
    sample.opsPerSec,
    sample.connectedClients,
    sample.ioThreadsActive ? 1 : 0,
    sample.eventLoopBusy,
    sample.slotCpuUsecPerSec,
    sample.slotCount,
  ];
}

const numberOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

export function loadSampleFromRow(row: Record<string, unknown>): ClusterNodeLoadSample {
  return {
    clusterId: String(row.cluster_id),
    nodeId: String(row.node_id),
    shardId: String(row.shard_id),
    address: String(row.address),
    timestamp: Number(row.timestamp),
    primaryCount: Number(row.primary_count),
    cpuBusy: numberOrNull(row.cpu_busy),
    cpuSource: String(row.cpu_source) as ScaleCpuSource,
    usedMemory: Number(row.used_memory),
    maxmemory: Number(row.maxmemory),
    maxmemoryPolicy: String(row.maxmemory_policy),
    evictedPerSec: numberOrNull(row.evicted_per_sec),
    opsPerSec: Number(row.ops_per_sec),
    connectedClients: Number(row.connected_clients),
    ioThreadsActive: Number(row.io_threads_active) === 1 || row.io_threads_active === true,
    eventLoopBusy: numberOrNull(row.event_loop_busy),
    slotCpuUsecPerSec: numberOrNull(row.slot_cpu_usec_per_sec),
    slotCount: Number(row.slot_count),
  };
}

export const RECOMMENDATION_COLUMNS = [
  'id',
  'cluster_id',
  'direction',
  'status',
  'opened_at',
  'updated_at',
  'last_recommended_at',
  'closed_at',
  'acted_on_at',
  'current_shards',
  'target_shards',
  'uncapped_target',
  'rules',
  'evidence',
  'target_history',
  'snooze',
  'acted_on',
] as const;

export function recommendationParams(record: ScaleRecommendation): unknown[] {
  return [
    record.id,
    record.clusterId,
    record.direction,
    record.status,
    record.openedAt,
    record.updatedAt,
    record.lastRecommendedAt,
    record.closedAt,
    record.actedOn?.at ?? null,
    record.currentShards,
    record.targetShards,
    record.uncappedTarget,
    JSON.stringify(record.rules),
    JSON.stringify(record.evidence),
    JSON.stringify(record.targetHistory),
    record.snooze ? JSON.stringify(record.snooze) : null,
    record.actedOn ? JSON.stringify(record.actedOn) : null,
  ];
}

const json = (value: unknown): unknown =>
  value === null || value === undefined
    ? null
    : typeof value === 'string'
      ? JSON.parse(value)
      : value;

export function recommendationFromRow(row: Record<string, unknown>): ScaleRecommendation {
  return {
    id: String(row.id),
    clusterId: String(row.cluster_id),
    direction: String(row.direction) as ScaleRecommendation['direction'],
    status: String(row.status) as ScaleRecommendation['status'],
    openedAt: Number(row.opened_at),
    updatedAt: Number(row.updated_at),
    lastRecommendedAt: Number(row.last_recommended_at),
    closedAt: numberOrNull(row.closed_at),
    currentShards: Number(row.current_shards),
    targetShards: Number(row.target_shards),
    uncappedTarget: Number(row.uncapped_target),
    rules: json(row.rules) as ScaleRecommendation['rules'],
    evidence: json(row.evidence) as ScaleRecommendation['evidence'],
    targetHistory: json(row.target_history) as ScaleRecommendation['targetHistory'],
    snooze: json(row.snooze) as ScaleRecommendation['snooze'],
    actedOn: json(row.acted_on) as ScaleRecommendation['actedOn'],
  };
}

export function evaluationFromColumn(value: unknown): ScaleEvaluation | null {
  try {
    return json(value) as ScaleEvaluation | null;
  } catch {
    return null;
  }
}

export function scaleRecommendationTaken(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '23505' || (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT'));
}
