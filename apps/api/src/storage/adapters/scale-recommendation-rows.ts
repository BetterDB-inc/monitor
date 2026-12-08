import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  SCALE_IN_HISTORY_MS,
  SCALE_IN_LOAD_BLOCKERS,
  SCALE_IN_REOPEN_AFTER_MS,
  type ClusterNodeLoadSample,
  type ScaleCpuSource,
  type ScaleEvaluation,
  type ScaleRecommendation,
  type ScaleRecommendationSettings,
} from '@betterdb/shared';

// Shared by the sqlite and postgres adapters. JSON columns are TEXT in both, as the
// actions tables are. A cluster has at most one recommendation per direction that is
// open or still being judged after it was acted on. Development databases may hold the
// earlier index that covered open records only, so it is dropped by name.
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
    pinned_slot_share DOUBLE PRECISION,
    pinned_slots TEXT,
    used_memory_known INTEGER,
    stored_at BIGINT,
    commit_xid BIGINT,
    PRIMARY KEY (cluster_id, timestamp, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_cluster_node_load_samples_ts
    ON cluster_node_load_samples(timestamp);

  -- A row for each minute a commit stores, written in that same transaction.
  -- The watermark reads this instead of the samples. A quiet minute must not
  -- walk 14 days, and on SQLite that walk blocks the event loop. commit_key is
  -- the inserting transaction on Postgres and a write-transaction sequence on SQLite.
  CREATE TABLE IF NOT EXISTS cluster_node_load_commits (
    cluster_id TEXT NOT NULL,
    commit_key BIGINT NOT NULL,
    timestamp BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_cluster_node_load_commits_cursor
    ON cluster_node_load_commits(cluster_id, commit_key, timestamp);
  CREATE INDEX IF NOT EXISTS idx_cluster_node_load_commits_ts
    ON cluster_node_load_commits(timestamp);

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
    quiet_ms BIGINT NOT NULL,
    quiet_counted_at BIGINT,
    revision INTEGER NOT NULL,
    highest_target INTEGER NOT NULL,
    highest_shards INTEGER NOT NULL,
    count_since BIGINT,
    pending_verdict INTEGER NOT NULL,
    closed_at BIGINT,
    acted_on_at BIGINT,
    current_shards INTEGER NOT NULL,
    target_shards INTEGER NOT NULL,
    uncapped_target INTEGER NOT NULL,
    rules TEXT NOT NULL,
    evidence TEXT NOT NULL,
    target_history TEXT NOT NULL,
    snooze TEXT,
    acted_on TEXT,
    cleared_reason TEXT,
    cleared_blockers TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_scale_recommendations_cluster
    ON scale_recommendations(cluster_id, opened_at);
`;

// Columns a development database created before them lacks. Each adapter adds the ones
// that are missing, then runs SCALE_RECOMMENDATION_INDEX_DDL.
export const SCALE_RECOMMENDATION_ADDED_COLUMNS: ReadonlyArray<[string, string]> = [
  ['quiet_ms', 'BIGINT NOT NULL DEFAULT 0'],
  ['quiet_counted_at', 'BIGINT'],
  ['revision', 'INTEGER NOT NULL DEFAULT 0'],
  ['highest_target', 'INTEGER NOT NULL DEFAULT 0'],
  ['pending_verdict', 'INTEGER NOT NULL DEFAULT 0'],
  // Added with scale in. A database created from the scale-out release has neither.
  ['cleared_reason', 'TEXT'],
  ['cleared_blockers', 'TEXT'],
  // When the current shard count was first seen, so a scale-in baseline can rise
  // after a higher count has lasted an hour.
  ['count_since', 'BIGINT'],
];

// Columns a database created before this encoding lacks. used_memory_known is 1 when
// the writer stored an unread used_memory as -1, so a zero in that row is a real empty
// primary. stored_at is the database clock at insert. commit_xid is the inserting
// transaction on Postgres. The watermark reads the commit marker, not these columns.
// On Postgres that marker is the transaction id and is read only up to the oldest
// transaction still in progress, so a row that commits later is still found even when
// its insert clock is older. A sample stored before commit_xid existed has a null id
// and is stamped with a durable marker when first reported. pinned_slot_share is
// that minute's own hot-slot share.
export const LOAD_SAMPLE_ADDED_COLUMNS: ReadonlyArray<[string, string]> = [
  ['pinned_slot_share', 'DOUBLE PRECISION'],
  ['pinned_slots', 'TEXT'],
  ['used_memory_known', 'INTEGER'],
  ['stored_at', 'BIGINT'],
  ['commit_xid', 'BIGINT'],
];

// One clock for every monitor that writes the same database. The app clock is not used:
// two monitors do not agree on it. Postgres does not use it as the watermark: the
// clock is the statement start, and a transaction that commits later can hold an
// earlier clock.
export const LOAD_SAMPLE_STORED_AT = {
  postgres: `(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint`,
  sqlite: `CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)`,
} as const;

// Postgres records the inserting transaction. SQLite uses its own commit sequence.
export const LOAD_SAMPLE_COMMIT_XID = {
  // xid8 has no cast to bigint. Its text is the same 64-bit id txid_current() returns.
  postgres: '(pg_current_xact_id()::text)::bigint',
  sqlite: 'NULL',
} as const;

// The adapter runs this with enable_seqscan off. Statistics on a fresh database
// would otherwise scan the marker table, and the rows with no transaction id
// have their own partial index. Neither read walks the sample window.
export const LOAD_SAMPLE_WATERMARK_POSTGRES_SETUP = 'SET LOCAL enable_seqscan = off';

export const LOAD_SAMPLE_WATERMARK_POSTGRES = `
WITH horizon AS (
  SELECT (pg_snapshot_xmin(pg_current_snapshot())::text)::bigint AS xmin
),
stamped AS (
  UPDATE cluster_node_load_samples
  SET commit_xid = ${LOAD_SAMPLE_COMMIT_XID.postgres}
  WHERE cluster_id = $1
    AND timestamp >= $2
    AND timestamp <= $3
    AND commit_xid IS NULL
  RETURNING cluster_id, commit_xid, timestamp
),
marked AS (
  INSERT INTO cluster_node_load_commits (cluster_id, commit_key, timestamp)
  SELECT DISTINCT cluster_id, commit_xid, timestamp FROM stamped
  ON CONFLICT DO NOTHING
),
late AS (
  SELECT timestamp
  FROM cluster_node_load_commits
  WHERE cluster_id = $1
    AND commit_key >= $4
    AND commit_key < (SELECT xmin FROM horizon)
    AND timestamp >= $2
    AND timestamp <= $3
)
SELECT
  (SELECT MIN(timestamp) FROM (
     SELECT timestamp FROM stamped
     UNION ALL
     SELECT timestamp FROM late
   ) found) AS earliest,
  horizon.xmin AS latest
FROM horizon`;

// INDEXED BY keeps SQLite on the cursor. The marker table is the only thing
// this reads, so a quiet minute does not open the samples.
export const LOAD_SAMPLE_WATERMARK_SQLITE = `
SELECT MIN(timestamp) AS earliest, MAX(commit_key) AS latest
FROM cluster_node_load_commits INDEXED BY idx_cluster_node_load_commits_cursor
WHERE cluster_id = ?
  AND commit_key > ?
  AND timestamp >= ?
  AND timestamp <= ?`;

export const SCALE_RECOMMENDATION_INDEX_DDL = `
  DROP INDEX IF EXISTS idx_scale_recommendations_open;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_scale_recommendations_active
    ON scale_recommendations(cluster_id, direction)
    WHERE status = 'open' OR pending_verdict = 1;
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
  'pinned_slot_share',
  'pinned_slots',
  'used_memory_known',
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
    storedUsedMemory(sample.usedMemory),
    sample.maxmemory,
    sample.maxmemoryPolicy,
    sample.evictedPerSec,
    sample.opsPerSec,
    sample.connectedClients,
    sample.ioThreadsActive ? 1 : 0,
    sample.eventLoopBusy,
    sample.slotCpuUsecPerSec,
    sample.slotCount,
    sample.pinnedSlotShare ?? null,
    sample.pinnedSlots ? JSON.stringify(sample.pinnedSlots) : null,
    // This writer stores an unread used_memory as -1, so a zero here is empty.
    1,
  ];
}

const numberOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

// A stored used_memory below zero means the field could not be read. Zero is an empty
// primary and stays zero. The column is NOT NULL, so the unread value is stored as -1.
const UNKNOWN_USED_MEMORY = -1;

const storedUsedMemory = (value: number | null): number =>
  value === null ? UNKNOWN_USED_MEMORY : value;

// A zero written before unread memory was stored as -1 can be either an empty primary
// or a missing reading. Those rows have no used_memory_known flag and do not count as
// measured memory. A zero from the current writer is flagged and stays zero.
const readUsedMemory = (value: unknown, known: unknown): number | null => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (parsed === 0 && Number(known) !== 1) return null;
  return parsed;
};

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
    usedMemory: readUsedMemory(row.used_memory, row.used_memory_known),
    pinnedSlotShare: numberOrNull(row.pinned_slot_share),
    ...(row.pinned_slots == null ? {} : { pinnedSlots: json(row.pinned_slots) as number[] }),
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
  'quiet_ms',
  'quiet_counted_at',
  'revision',
  'highest_target',
  'highest_shards',
  'count_since',
  'pending_verdict',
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
  'cleared_reason',
  'cleared_blockers',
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
    record.quietMs,
    record.quietCountedAt,
    record.revision,
    record.highestTarget,
    record.highestShards,
    record.countSince ?? null,
    // Kept as a column so pruning can spare a record whose verdict is still pending.
    record.actedOn?.verdict === 'pending' ? 1 : 0,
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
    record.clearedReason,
    record.clearedBlockers ? JSON.stringify(record.clearedBlockers) : null,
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
    quietMs: Number(row.quiet_ms),
    quietCountedAt: numberOrNull(row.quiet_counted_at),
    revision: Number(row.revision),
    highestTarget: Number(row.highest_target),
    highestShards: Number(row.highest_shards),
    countSince: numberOrNull(row.count_since),
    closedAt: numberOrNull(row.closed_at),
    currentShards: Number(row.current_shards),
    targetShards: Number(row.target_shards),
    uncappedTarget: Number(row.uncapped_target),
    rules: json(row.rules) as ScaleRecommendation['rules'],
    evidence: withScaleInDefault(json(row.evidence) as ScaleRecommendation['evidence']),
    targetHistory: json(row.target_history) as ScaleRecommendation['targetHistory'],
    snooze: json(row.snooze) as ScaleRecommendation['snooze'],
    actedOn: json(row.acted_on) as ScaleRecommendation['actedOn'],
    clearedReason: (row.cleared_reason ?? null) as ScaleRecommendation['clearedReason'],
    clearedBlockers: json(row.cleared_blockers) as ScaleRecommendation['clearedBlockers'],
  };
}

// The columns and parameters of a conditional update: every column but the id, with the
// revision bumped, for a row that still has the revision the record was read at.
export function recommendationUpdate(record: ScaleRecommendation): {
  columns: string[];
  params: unknown[];
  id: string;
  expectedRevision: number;
} {
  const params = recommendationParams({ ...record, revision: record.revision + 1 });
  return {
    columns: RECOMMENDATION_COLUMNS.slice(1),
    params: params.slice(1),
    id: record.id,
    expectedRevision: record.revision,
  };
}

// Closed records older than the cutoff, except one acted on whose verdict is pending.
export const PRUNABLE_RECOMMENDATION =
  "status <> 'open' AND pending_verdict = 0 AND closed_at IS NOT NULL AND closed_at <";

function withScaleInDefault<T extends Pick<ScaleEvaluation, 'scaleIn'>>(value: T): T {
  return { ...value, scaleIn: value.scaleIn ?? null };
}

export function evaluationFromColumn(value: unknown): ScaleEvaluation | null {
  try {
    const evaluation = json(value) as ScaleEvaluation | null;
    return evaluation ? withScaleInDefault(evaluation) : null;
  } catch {
    return null;
  }
}

export function matchesScaleRecommendationSettings(
  stored: ScaleRecommendationSettings | null | undefined,
  expected: Pick<ScaleRecommendationSettings, 'enabled' | 'scaleIn'>,
): boolean {
  const { enabled, scaleIn } = stored ?? DEFAULT_SCALE_RECOMMENDATION_SETTINGS;
  return enabled === expected.enabled && scaleIn === expected.scaleIn;
}

export function scaleRecommendationTaken(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '23505' || (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT'));
}

// A logical conflict (the other direction is active, or the revision moved) uses the
// same code as a unique-index collision, so both reads as "not written".
export function scaleWriteConflict(): Error & { code: string } {
  return Object.assign(new Error('scale recommendation write conflict'), { code: '23505' });
}

// When a scale-in recommendation that cleared because removing a shard was no longer
// safe may open again. Null when this record does not start that wait.
export function scaleInReopensAt(
  record: Pick<ScaleRecommendation, 'clearedReason' | 'clearedBlockers' | 'closedAt'>,
): number | null {
  if (record.clearedReason !== 'conditions_changed' || record.closedAt === null) return null;
  const loadCleared = (record.clearedBlockers ?? []).some((blocker) =>
    SCALE_IN_LOAD_BLOCKERS.includes(blocker),
  );
  return record.closedAt + (loadCleared ? SCALE_IN_HISTORY_MS : SCALE_IN_REOPEN_AFTER_MS);
}

// True when a new scale-in record would open before the latest record's cooldown ends.
// The check belongs in the insert, which is serialized with the clear that starts the wait.
export function scaleInCreateCooling(latest: ScaleRecommendation | null, openedAt: number): boolean {
  if (!latest) return false;
  const reopensAt = scaleInReopensAt(latest);
  return reopensAt !== null && reopensAt > openedAt;
}
