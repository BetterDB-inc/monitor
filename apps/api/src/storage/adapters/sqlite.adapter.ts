import type Database from 'better-sqlite3';
import { KV_CACHE_SAMPLE_COUNTER_COLUMNS } from './kv-cache-sample-columns';
import { chunkedSqliteDelete } from './sqlite-chunked-delete';
import { decodeCounterSnapshots, encodeCounterSnapshots } from './capture-counter-snapshots.codec';
import { LOG_RUN_ID_UNIQUE_INDEXES } from './log-run-id-indexes';
import { toIncidentBoundary, type IncidentBoundaryRow } from './incident-boundary-row';
import { otelSpanCap, otelSpanCapCheckInterval, otelSpanLowWaterMark } from '../otel-span-cap';
import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import {
  parseSshTunnel,
  parseMembership,
  parseTlsConfig,
  parseNodeAvailabilityZones,
  parseManagedBy,
  readStoredAutoOptIn,
  readStoredPlacementMode,
  placementAutoFieldsOf,
  readStoredAutoDrop,
  readStoredPlacementSettings,
  PLACEMENT_OPEN_STATES,
  PLACEMENT_TERMINAL_STATES,
  ACTION_TERMINAL_STATES,
} from '@betterdb/shared';
import type {
  Action,
  ActionIgnore,
  ActionListParams,
  ActionMode,
  ActionModeRecord,
  ActionAutoOptIn,
  ActionAutoDrop,
  ActionPage,
  ActionPatch,
  ActionState,
  PlacementAction,
  PlacementActionListParams,
  PlacementActionPage,
  PlacementActionPatch,
  PlacementActionState,
  PlacementStep,
  PlacementStepPatch,
  PlacementStepClaim,
  PlacementStepClaimHeld,
  PlacementStepState,
  PlacementStepRead,
} from '@betterdb/shared';
import {
  assertPlacementSteps,
  PLACEMENT_ACTION_COLUMNS,
  PLACEMENT_STEP_COLUMNS,
  parsePlacementCursor,
  placementColumns,
  placementCursor,
  placementFromRow,
  placementStepReadOf,
  placementPageLimit,
  lostPlacementStart,
  placementActionToCreate,
  placementNodesToLock,
  placementPatchColumns,
  assertPlacementMove,
  holdsPlacementLocks,
  PlacementLockTaken,
} from './placement-action-rows';
import {
  ACTIONS_DDL,
  ACTIONS_ADDED_COLUMNS,
  ACTION_MODES_ADDED_COLUMNS,
  ACTION_MODES_OF_CONNECTION,
  actionModeFromRow,
  ACTION_LOCK_PREFIX_PATTERN,
  ActionLockTaken,
  actionColumns,
  actionCursor,
  actionFromRow,
  actionRowCursor,
  actionsFromRows,
  ACTION_UNREADABLE_MESSAGE,
  actionRowReadable,
  isActionOpen,
  unreadableActionsToEnd,
  type UnreadableAction,
  actionNodesToLock,
  actionPageLimit,
  actionPatchColumns,
  assertActionMove,
  assertNewAction,
  lostActionStart,
  openActionTaken,
  parseActionCursor,
  actionIgnoreFromRow,
} from './action-rows';
import {
  LOAD_SAMPLE_ADDED_COLUMNS,
  LOAD_SAMPLE_COLUMNS,
  LOAD_SAMPLE_COMMIT_XID,
  LOAD_SAMPLE_STORED_AT,
  LOAD_SAMPLE_WATERMARK_SQLITE,
  RECOMMENDATION_COLUMNS,
  SCALE_RECOMMENDATION_ADDED_COLUMNS,
  SCALE_RECOMMENDATION_DDL,
  SCALE_RECOMMENDATION_INDEX_DDL,
  evaluationFromColumn,
  loadSampleFromRow,
  loadSampleParams,
  recommendationFromRow,
  recommendationParams,
  recommendationUpdate,
  PRUNABLE_RECOMMENDATION,
  scaleInCreateCooling,
  matchesScaleRecommendationSettings,
  scaleRecommendationTaken,
  scaleWriteConflict,
} from './scale-recommendation-rows';
import { storedScaleRecommendationSettings } from '@betterdb/shared';
import { normalizeMemoryLimitBytes } from '../../connections/memory-limit';
import type {
  ClusterNodeLoadSampleQuery,
  StoredScalingReadinessScore,
  ScalingReadinessScoreQuery,
  StoredKvCacheEngine,
  KvCacheRangeQuery,
  KvCacheFootprintQuery,
  KvCacheSampleQuery,
  KvCacheSampleTotals,
  LogSource,
} from '../../common/interfaces/storage-port.interface';
import { foldChunkStatRows } from './capture-chunk-stats';
import type {
  ClusterLoadTotal,
  ClusterNodeLoadSample,
  ScaleEvaluation,
  ScaleRecommendation,
  ScaleRecommendationQuery,
  StoredScaleRecommendationSettings,
  ReadinessBand,
  ReadinessDimension,
  ReadinessDimensionKey,
  ScalingReadinessSettings,
  PlacementPolicy,
  PlacementMode,
  PlacementAutoDropWrite,
  PlacementModeWrite,
  PlacementModeSaved,
  PlacementSettingsWrite,
  PlacementPauseSaved,
  PlacementPauseWrite,
  PlacementAutoPauseWrite,
  KvCacheEngineSample,
  KvCacheFootprintSnapshot,
  KvCacheModelFootprint,
  KvCacheSettings,
  SessionNamespace,
} from '@betterdb/shared';
import type { RawDatabaseHandle, RawDatabaseHandleProvider } from '../raw-database-handle';
import {
  StoragePort,
  StoredAclEntry,
  AuditQueryOptions,
  AuditStats,
  StoredClientSnapshot,
  ClientSnapshotQueryOptions,
  ClientCaptureReadBounds,
  ClientCaptureRowCount,
  ClientCaptureSummary,
  ClientTimeSeriesPoint,
  ClientAnalyticsStats,
  StoredAnomalyEvent,
  StoredBulkDeleteAudit,
  BulkDeleteAuditQueryOptions,
  StoredCorrelatedGroup,
  AnomalyQueryOptions,
  AnomalyScopeFilter,
  IncidentBoundaryQuery,
  StoredIncidentBoundary,
  CorrelatedGroupQueryOptions,
  AnomalyStats,
  KeyPatternSnapshot,
  KeyPatternQueryOptions,
  KeyAnalyticsSummary,
  AppSettings,
  Webhook,
  WebhookDelivery,
  WebhookEventType,
  StoredSlowLogEntry,
  SlowLogQueryOptions,
  StoredCommandLogEntry,
  CommandLogQueryOptions,
  CommandLogType,
  StoredLatencySnapshot,
  LatencySnapshotQueryOptions,
  StoredMemorySnapshot,
  MemorySnapshotQueryOptions,
  DatabaseConnectionConfig,
  HotKeyEntry,
  HotKeyQueryOptions,
  StoredLatencyHistogram,
  StoredCommandStatsSample,
  CommandStatsHistoryQueryOptions,
  StoredLatencyStatsSample,
  StoredReplicationDivergenceWindow,
  ReplicationDivergenceWindowQueryOptions,
  LatencyStatsHistoryQueryOptions,
  StoredAiCacheSample,
  AiCacheHistoryQueryOptions,
  StoredOtelSpan,
  OtelTraceSummary,
  OtelTraceQueryOptions,
  StoredCaptureSession,
  CaptureSessionQueryOptions,
  StoredCaptureChunk,
  CaptureSessionPatch,
  CaptureChunkStats,
  UpdateCaptureSessionOptions,
  StoredCaptureTrigger,
  StoredScheduledCapture,
  ScheduledCaptureQueryOptions,
  ScheduledCapturePatch,
  CaptureTriggerQueryOptions,
  CaptureTriggerPatch,
  CaptureTriggerStatus,
  PlacementActionExpect,
  PlacementCreateOptions,
  PlacementRollbackLink,
  WebhookUpdate,
} from '../../common/interfaces/storage-port.interface';
import type {
  VectorIndexSnapshot,
  VectorIndexSnapshotQueryOptions,
  MetricForecastSettings,
  MetricKind,
  StoredCveDataset,
  CveScanResult,
  StoredCacheProposal,
  StoredCacheProposalAudit,
  CreateCacheProposalInput,
  ListCacheProposalsOptions,
  UpdateProposalStatusInput,
  AppendProposalAuditInput,
  ProposalStatus,
  ProposalPayload,
  AppliedResult,
  CacheType,
  ProposalType,
  ProposalAuditEvent,
  ActorSource,
} from '@betterdb/shared';
import {
  PROPOSAL_DEFAULT_EXPIRY_MS,
  StoredCacheProposalSchema,
  StoredCacheProposalAuditSchema,
  variantPayloadSchemaFor,
  MEMORY_PROPOSAL_DEFAULT_EXPIRY_MS,
  memoryForgetTargetDiscriminator,
  MemoryForgetPayloadSchema,
  StoredMemoryProposalSchema,
  StoredMemoryProposalAuditSchema,
} from '@betterdb/shared';
import type {
  StoredMemoryProposal,
  StoredMemoryProposalAudit,
  CreateMemoryProposalInput,
  ListMemoryProposalsOptions,
  UpdateMemoryProposalStatusInput,
  AppendMemoryProposalAuditInput,
  MemoryForgetPayload,
  AgentToken,
  TokenType,
} from '@betterdb/shared';
import { SqliteDialect, RowMappers } from './base-sql.adapter';
import type { ClientAnalyticsRollup, ClientSnapshotGroupRow } from '@betterdb/shared';
import {
  CLIENT_REOPEN_TOLERANCE_MS,
  clientAddrIp,
  clientCaptureSummaryFromSql,
  foldClientAnalyticsStats,
  mapClientAnalyticsRollupRow,
  type ClientCaptureSqlRow,
} from './client-analytics-stats';
import { openLibsqlDatabase } from './libsql-driver';
import { loadBetterSqlite3 } from './better-sqlite3-driver';
import { WebhookSqliteRepository } from './repositories/webhook.sqlite.repository';
import { SlowLogSqliteRepository } from './repositories/slowlog.sqlite.repository';
import { InvitationSqliteRepository } from './repositories/invitation.sqlite.repository';
import type { InvitationRepository } from '../../common/interfaces/invitation-repository.interface';
import { ActivitySqliteRepository } from './repositories/activity.sqlite.repository';
import { LogCaptureGapSqliteRepository } from './repositories/log-capture-gap.sqlite.repository';
import type { LogCaptureGapRepository } from '../../common/interfaces/log-capture-gap-repository.interface';
import type { ActivityRepository } from '../../common/interfaces/activity-repository.interface';
import { encodeCveSnapshots } from './cve-snapshots.codec';
import { SQLITE_LEGACY_ANOMALY_BACKFILL } from './anomaly-kind-backfill';
import { readCveDataset, readCveScanResult } from './cve-storage.schema';

/**
 * addr with a trailing ':<digits>' port stripped; mirrors clientAddrIp().
 * SQLite has no regexp, so: t = addr with trailing digits trimmed; when at
 * least one digit was trimmed and t ends with ':', drop that ':', otherwise
 * keep addr whole ('host:' and 'host:12a' stay as they are).
 */
const SQLITE_CLIENT_IP_TRIMMED = "rtrim(addr, '0123456789')";
const SQLITE_CLIENT_IP_EXPR =
  `CASE WHEN length(${SQLITE_CLIENT_IP_TRIMMED}) < length(addr) AND substr(${SQLITE_CLIENT_IP_TRIMMED}, -1) = ':' ` +
  `THEN substr(addr, 1, length(${SQLITE_CLIENT_IP_TRIMMED}) - 1) ELSE addr END`;

/**
 * Idempotent migration for the memory_proposals columns added with the
 * duplicate-pending guard (#276) and the stale-apply sweep (#277).
 *
 * The backfill runs row by row and tolerates a unique violation rather than
 * failing the migration: a database that already holds duplicate pending rows
 * for one target — exactly what #276 describes — cannot have all of them keyed,
 * so the first keeps the discriminator and the rest stay NULL. The index is
 * partial on `target_discriminator IS NOT NULL`, so those rows simply sit
 * outside the constraint and age out, while every new insert is guarded.
 */
function addMemoryProposalIntegrityColumns(db: Database.Database): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(memory_proposals)`).all() as { name: string }[];
    if (cols.length === 0) {
      return;
    }

    // Columns first. The indexes below reference them, and on an existing
    // database CREATE TABLE IF NOT EXISTS did not create anything — putting the
    // index DDL in createSchema made initialize() throw `no such column`.
    if (!cols.some((c) => c.name === 'applying_at')) {
      db.prepare(`ALTER TABLE memory_proposals ADD COLUMN applying_at INTEGER`).run();
    }

    // Rows already sitting in `applying` were claimed by a process that no
    // longer exists — an upgrade restarts it — so they are stuck by definition
    // and must be sweepable. Without a claim time they would be skipped
    // forever, which is precisely the state #277 exists to clear. Outside the
    // ADD COLUMN guard because that statement auto-commits on its own: a crash
    // between the two would leave the column present and the claim times null,
    // and a gated backfill would never run again.
    db.prepare(
      `UPDATE memory_proposals
         SET applying_at = COALESCE(reviewed_at, proposed_at)
         WHERE status = 'applying' AND applying_at IS NULL`,
    ).run();

    const hadDiscriminator = cols.some((c) => c.name === 'target_discriminator');
    if (!hadDiscriminator) {
      db.prepare(`ALTER TABLE memory_proposals ADD COLUMN target_discriminator TEXT`).run();
    }

    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_memory_proposals_applying
         ON memory_proposals(applying_at)
         WHERE status = 'applying'`,
    ).run();
    // Closes the duplicate-pending race: the guard was list -> compare in JS ->
    // insert, so two concurrent proposeForget calls for one target both passed
    // the pre-check. Partial so a target can be proposed again once the
    // previous one is approved, rejected or expired.
    db.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_proposals_pending_target
         ON memory_proposals(connection_id, store_name, target_discriminator)
         WHERE status = 'pending' AND target_discriminator IS NOT NULL`,
    ).run();

    // Run unconditionally rather than only on the migrating startup. Each
    // statement above auto-commits, so a crash partway through the backfill
    // leaves the column present and the remaining rows NULL: gated on
    // `hadDiscriminator` they would never be keyed, staying outside the partial
    // index and unguarded forever. The select below is already the idempotent
    // form, and matches nothing once the backfill has completed.
    //
    // Backfill row by row, tolerating a unique violation rather than failing the
    // migration: a database that already holds duplicate pending rows for one
    // target — exactly what #276 describes — cannot have all of them keyed, so
    // the first keeps the discriminator and the rest stay NULL, outside the
    // partial index, and age out.
    const pending = db
      .prepare(
        `SELECT id, proposal_payload FROM memory_proposals
         WHERE status = 'pending' AND target_discriminator IS NULL`,
      )
      .all() as { id: string; proposal_payload: string }[];
    const update = db.prepare(`UPDATE memory_proposals SET target_discriminator = ? WHERE id = ?`);
    let skipped = 0;
    for (const row of pending) {
      // Parsed, not cast. A malformed legacy payload such as `{}` falls
      // through to the scope branch and takes the key a genuine empty-scope
      // target needs, leaving the valid row unkeyed and unguarded.
      const parsed = MemoryForgetPayloadSchema.safeParse(
        (() => {
          try {
            return JSON.parse(row.proposal_payload);
          } catch {
            return null;
          }
        })(),
      );
      if (!parsed.success) {
        skipped++;
        continue;
      }
      try {
        update.run(memoryForgetTargetDiscriminator(parsed.data), row.id);
      } catch {
        skipped++;
      }
    }
    if (skipped > 0) {
      console.warn(
        `[sqlite] ${skipped} pending memory proposal(s) left unkeyed during backfill — ` +
          `already duplicates of another pending row, or an unparseable payload.`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // "no such table" is the only benign case, and it cannot happen after
    // createSchema. Anything else means the duplicate-pending index may not
    // exist, and swallowing that silently ships the race this migration is
    // here to close.
    if (/no such table/i.test(message)) {
      return;
    }
    // `cause` keeps the original stack: this throw exists to make a migration
    // failure visible, and a message without the underlying error makes it
    // harder to diagnose, not easier.
    throw new Error(`memory_proposals integrity migration failed: ${message}`, { cause: err });
  }
}

/**
 * Idempotent migrations for capture_sessions columns landed across PR 14a + 14b.
 * Extracted so the call-site in createSchema stays readable.
 */
function addKvCacheCoverageColumns(db: Database.Database): void {
  const cols = db.prepare(`PRAGMA table_info(kv_cache_footprint_snapshots)`).all() as {
    name: string;
  }[];
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === 'primaries_scanned')) {
    db.prepare(
      `ALTER TABLE kv_cache_footprint_snapshots ADD COLUMN primaries_scanned INTEGER NOT NULL DEFAULT 1`,
    ).run();
  }
  if (!cols.some((c) => c.name === 'primaries_total')) {
    db.prepare(`ALTER TABLE kv_cache_footprint_snapshots ADD COLUMN primaries_total INTEGER`).run();
  }
  if (!cols.some((c) => c.name === 'evicted_keys_interval_ms')) {
    db.prepare(
      `ALTER TABLE kv_cache_footprint_snapshots ADD COLUMN evicted_keys_interval_ms INTEGER`,
    ).run();
  }
}

function addDivergenceReplicaViewColumns(db: Database.Database): void {
  const cols = db.prepare(`PRAGMA table_info(replication_divergence_windows)`).all() as { name: string }[];
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === 'replica_gap_bytes')) {
    db.prepare(`ALTER TABLE replication_divergence_windows ADD COLUMN replica_gap_bytes REAL`).run();
  }
  if (!cols.some((c) => c.name === 'replica_view')) {
    db.prepare(`ALTER TABLE replication_divergence_windows ADD COLUMN replica_view TEXT`).run();
  }
}

function addCaptureSessionsCounterSnapshotsColumn(db: Database.Database): void {
  const table = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'capture_sessions'`)
    .get();
  // Fresh databases get the column from createSchema's CREATE TABLE.
  if (table === undefined) return;
  const cols = db.prepare(`PRAGMA table_info(capture_sessions)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === 'counter_snapshots')) {
    db.prepare(`ALTER TABLE capture_sessions ADD COLUMN counter_snapshots TEXT`).run();
  }
}

function addCaptureSessionsTargetNodeColumn(db: Database.Database): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(capture_sessions)`).all() as { name: string }[];
    if (!cols.some((c) => c.name === 'target_node')) {
      db.prepare(`ALTER TABLE capture_sessions ADD COLUMN target_node TEXT`).run();
    }
    if (!cols.some((c) => c.name === 'node_segments')) {
      db.prepare(`ALTER TABLE capture_sessions ADD COLUMN node_segments TEXT`).run();
    }
  } catch {
    // Table may not exist yet — createSchema's CREATE TABLE includes the columns from day one.
  }
  try {
    const cols = db.prepare(`PRAGMA table_info(capture_chunks)`).all() as { name: string }[];
    if (!cols.some((c) => c.name === 'node_id')) {
      db.prepare(`ALTER TABLE capture_chunks ADD COLUMN node_id TEXT`).run();
    }
  } catch {
    // Same — fresh schemas have the column from day one.
  }
}

const MEMORY_SNAPSHOTS_COLUMNS = `
  id TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  used_memory INTEGER NOT NULL,
  used_memory_rss INTEGER,
  used_memory_peak INTEGER,
  mem_fragmentation_ratio REAL,
  maxmemory INTEGER NOT NULL DEFAULT 0,
  allocator_frag_ratio REAL DEFAULT 0,
  ops_per_sec INTEGER NOT NULL DEFAULT 0,
  cpu_sys REAL NOT NULL DEFAULT 0,
  cpu_user REAL NOT NULL DEFAULT 0,
  io_threaded_reads INTEGER DEFAULT 0,
  io_threaded_writes INTEGER DEFAULT 0,
  connected_clients INTEGER,
  maxclients INTEGER,
  total_keys INTEGER,
  connection_id TEXT NOT NULL DEFAULT 'env-default'
`;

const MEMORY_SNAPSHOTS_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_memory_snap_timestamp ON memory_snapshots(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_memory_snap_connection_id ON memory_snapshots(connection_id);
`;

const MEMORY_SNAPSHOTS_NULLABLE = [
  'used_memory_rss',
  'used_memory_peak',
  'mem_fragmentation_ratio',
  'allocator_frag_ratio',
  'io_threaded_reads',
  'io_threaded_writes',
] as const;

const COMMAND_STATS_SAMPLES_COLUMNS = `
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  command TEXT NOT NULL,
  calls_total INTEGER NOT NULL DEFAULT 0,
  usec_total INTEGER DEFAULT 0,
  usec_per_call REAL DEFAULT 0,
  rejected_calls INTEGER DEFAULT 0,
  failed_calls INTEGER DEFAULT 0,
  calls_delta INTEGER NOT NULL,
  usec_delta INTEGER,
  interval_ms INTEGER NOT NULL,
  captured_at INTEGER NOT NULL
`;

const COMMAND_STATS_SAMPLES_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_cmdstat_captured_at
    ON command_stats_samples(connection_id, command, captured_at);
  CREATE INDEX IF NOT EXISTS idx_cmdstat_captured_at_global
    ON command_stats_samples(captured_at);
`;

const COMMAND_STATS_SAMPLES_NULLABLE = [
  'usec_total',
  'usec_per_call',
  'rejected_calls',
  'failed_calls',
  'usec_delta',
] as const;

// Tables whose composite UNIQUE constraint gained connection_id in the
// multi-connection change. These DDL constants are the single source of truth,
// shared by createSchema and the legacy-constraint rebuild in
// migrateConnectionIdUniqueConstraints, so the rebuilt table matches the schema
// a fresh database gets exactly (same columns, same connection_id-inclusive
// UNIQUE). The matching ON CONFLICT / INSERT OR IGNORE targets live in
// saveAclEntries and the slow/command log repositories.
const ACL_AUDIT_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  count INTEGER NOT NULL,
  reason TEXT NOT NULL,
  context TEXT NOT NULL,
  object TEXT NOT NULL,
  username TEXT NOT NULL,
  age_seconds INTEGER NOT NULL,
  client_info TEXT NOT NULL,
  timestamp_created INTEGER NOT NULL,
  timestamp_last_updated INTEGER NOT NULL,
  captured_at INTEGER NOT NULL,
  source_host TEXT NOT NULL,
  source_port INTEGER NOT NULL,
  connection_id TEXT NOT NULL DEFAULT 'env-default',
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  UNIQUE(timestamp_created, username, object, reason, source_host, source_port, connection_id)
`;

const ACL_AUDIT_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_acl_username ON acl_audit(username);
  CREATE INDEX IF NOT EXISTS idx_acl_reason ON acl_audit(reason);
  CREATE INDEX IF NOT EXISTS idx_acl_captured_at ON acl_audit(captured_at);
  CREATE INDEX IF NOT EXISTS idx_acl_timestamp_created ON acl_audit(timestamp_created);
  CREATE INDEX IF NOT EXISTS idx_acl_connection_id ON acl_audit(connection_id);
  CREATE INDEX IF NOT EXISTS idx_acl_connection_captured ON acl_audit(connection_id, captured_at);
`;

const ACTIVITY_EVENTS_COLUMNS = `
  id TEXT PRIMARY KEY,
  occurred_at INTEGER NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  actor_via TEXT NOT NULL CHECK (actor_via IN ('session', 'token', 'cli', 'system', 'anonymous')),
  token_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  connection_id TEXT,
  status_code INTEGER NOT NULL,
  ip TEXT NOT NULL,
  details TEXT NOT NULL
`;

const ACTIVITY_EVENTS_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_activity_events_occurred
    ON activity_events(occurred_at);
  CREATE INDEX IF NOT EXISTS idx_activity_events_actor
    ON activity_events(actor_user_id, occurred_at);
  CREATE INDEX IF NOT EXISTS idx_activity_events_connection
    ON activity_events(connection_id, occurred_at);
`;

const PLACEMENT_ACTIONS_DDL = `
  CREATE TABLE IF NOT EXISTS placement_actions (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    cluster_nodes TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    mode_at_creation TEXT NOT NULL,
    plan TEXT,
    policy_snapshot TEXT NOT NULL,
    policy_version INTEGER NOT NULL,
    gate_decisions TEXT NOT NULL,
    approved_by TEXT,
    proposed_by TEXT,
    load_before TEXT,
    load_projected TEXT,
    load_measured TEXT,
    verdict TEXT,
    source_shard_id TEXT NOT NULL,
    rollback_of TEXT,
    rolled_back_by TEXT,
    created_at INTEGER NOT NULL,
    approved_at INTEGER,
    started_at INTEGER,
    ended_at INTEGER,
    verified_at INTEGER,
    anomaly_event_ids TEXT NOT NULL,
    message TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_placement_actions_connection
    ON placement_actions(connection_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_placement_actions_source_shard
    ON placement_actions(source_shard_id);
  CREATE INDEX IF NOT EXISTS idx_placement_actions_state
    ON placement_actions(state);

  CREATE TABLE IF NOT EXISTS placement_steps (
    action_id TEXT NOT NULL,
    step_index INTEGER NOT NULL,
    state TEXT NOT NULL,
    source_node_id TEXT NOT NULL,
    target_node_id TEXT NOT NULL,
    target_shard_id TEXT NOT NULL,
    target_addr TEXT NOT NULL,
    ranges TEXT NOT NULL,
    jobs_before TEXT,
    job TEXT,
    cancel_requested_at INTEGER,
    cancel_accepted_at INTEGER,
    cancel_maybe_sent_at INTEGER,
    failed_before_cancel TEXT,
    bytes_estimated REAL NOT NULL,
    keys_moved INTEGER NOT NULL,
    slots_moved INTEGER NOT NULL,
    slot_cpu_before REAL NOT NULL,
    sending_at INTEGER,
    claim_order INTEGER,
    started_at INTEGER,
    ended_at INTEGER,
    PRIMARY KEY (action_id, step_index)
  );

  CREATE TABLE IF NOT EXISTS placement_locks (
    node_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL,
    acquired_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_placement_locks_action
    ON placement_locks(action_id);
`;

const SLOW_LOG_ENTRIES_COLUMNS = `
  pk INTEGER PRIMARY KEY AUTOINCREMENT,
  slowlog_id INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  duration INTEGER NOT NULL,
  command TEXT NOT NULL DEFAULT '[]',
  client_address TEXT,
  client_name TEXT,
  captured_at INTEGER NOT NULL,
  source_host TEXT NOT NULL,
  source_port INTEGER NOT NULL,
  source_run_id TEXT NOT NULL DEFAULT '',
  connection_id TEXT NOT NULL DEFAULT 'env-default',
  UNIQUE(slowlog_id, source_host, source_port, source_run_id, connection_id)
`;

const SLOW_LOG_ENTRIES_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_slowlog_timestamp ON slow_log_entries(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_slowlog_command ON slow_log_entries(command);
  CREATE INDEX IF NOT EXISTS idx_slowlog_duration ON slow_log_entries(duration DESC);
  CREATE INDEX IF NOT EXISTS idx_slowlog_client_name ON slow_log_entries(client_name);
  CREATE INDEX IF NOT EXISTS idx_slowlog_captured_at ON slow_log_entries(captured_at DESC);
  CREATE INDEX IF NOT EXISTS idx_slowlog_connection_id ON slow_log_entries(connection_id);
  CREATE INDEX IF NOT EXISTS idx_slowlog_connection_source ON slow_log_entries(connection_id, source_run_id, source_host, source_port, slowlog_id);
`;

const COMMAND_LOG_ENTRIES_COLUMNS = `
  pk INTEGER PRIMARY KEY AUTOINCREMENT,
  commandlog_id INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  duration INTEGER NOT NULL,
  command TEXT NOT NULL DEFAULT '[]',
  client_address TEXT,
  client_name TEXT,
  log_type TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  source_host TEXT NOT NULL,
  source_port INTEGER NOT NULL,
  source_run_id TEXT NOT NULL DEFAULT '',
  connection_id TEXT NOT NULL DEFAULT 'env-default',
  UNIQUE(commandlog_id, log_type, source_host, source_port, source_run_id, connection_id)
`;

const COMMAND_LOG_ENTRIES_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_commandlog_timestamp ON command_log_entries(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_commandlog_type ON command_log_entries(log_type);
  CREATE INDEX IF NOT EXISTS idx_commandlog_duration ON command_log_entries(duration DESC);
  CREATE INDEX IF NOT EXISTS idx_commandlog_client_name ON command_log_entries(client_name);
  CREATE INDEX IF NOT EXISTS idx_commandlog_captured_at ON command_log_entries(captured_at DESC);
  CREATE INDEX IF NOT EXISTS idx_commandlog_connection_id ON command_log_entries(connection_id);
  CREATE INDEX IF NOT EXISTS idx_commandlog_connection_source ON command_log_entries(log_type, connection_id, source_run_id, source_host, source_port, commandlog_id);
`;

// Rebuild spec per table, consumed by migrateConnectionIdUniqueConstraints.
// `uniqueColumns` are the columns the canonical unique constraint must include;
// a table whose unique constraints lack any of them is rebuilt.
const CONNECTION_ID_UNIQUE_REBUILDS = [
  {
    table: 'acl_audit',
    columns: ACL_AUDIT_COLUMNS,
    indexes: ACL_AUDIT_INDEXES,
    uniqueColumns: ['connection_id'],
  },
  {
    table: 'slow_log_entries',
    columns: SLOW_LOG_ENTRIES_COLUMNS,
    indexes: SLOW_LOG_ENTRIES_INDEXES,
    uniqueColumns: ['connection_id', 'source_run_id'],
  },
  {
    table: 'command_log_entries',
    columns: COMMAND_LOG_ENTRIES_COLUMNS,
    indexes: COMMAND_LOG_ENTRIES_INDEXES,
    uniqueColumns: ['connection_id', 'source_run_id'],
  },
] as const;

// Loose index scan that enumerates the populated logical databases: one MIN(db)
// index seek per database via a recursive CTE, since neither SQLite nor Postgres
// skip-scans DISTINCT over an index prefix (a plain SELECT DISTINCT db would walk
// every index entry — O(history)). The `where` fragment is spliced twice (the
// anchor and the recursive step), so callers must bind its params twice. Single
// definition shared by getKeyPatternSnapshots and getKeyAnalyticsDatabases.
function populatedDbsCte(where: string): string {
  return `
    WITH RECURSIVE dbs(db) AS (
      SELECT MIN(db) FROM key_pattern_snapshots ${where}
      UNION ALL
      SELECT (
        SELECT MIN(db) FROM key_pattern_snapshots
        ${where ? `${where} AND` : 'WHERE'} db > dbs.db
      )
      FROM dbs
      WHERE dbs.db IS NOT NULL
    )
    SELECT db FROM dbs WHERE db IS NOT NULL ORDER BY db ASC
  `;
}

const TERMINAL_PLACEHOLDERS = PLACEMENT_TERMINAL_STATES.map(() => '?').join(', ');

function insertPlacementRow(
  db: Database.Database,
  table: string,
  values: { columns: string[]; params: unknown[] },
): Record<string, unknown> {
  return db
    .prepare(
      `INSERT INTO ${table} (${values.columns.join(', ')})
       VALUES (${values.columns.map(() => '?').join(', ')})
       RETURNING *`,
    )
    .get(...values.params) as Record<string, unknown>;
}

function insertPlacementAction(
  db: Database.Database,
  action: PlacementAction,
  steps: readonly PlacementStep[],
): PlacementAction {
  const row = insertPlacementRow(
    db,
    'placement_actions',
    placementColumns(PLACEMENT_ACTION_COLUMNS, action),
  );
  for (const step of steps) {
    insertPlacementRow(db, 'placement_steps', placementColumns(PLACEMENT_STEP_COLUMNS, step));
  }
  return placementFromRow(PLACEMENT_ACTION_COLUMNS, row);
}

function rebuildWithNullableColumns(
  db: Database.Database,
  table: string,
  columnsDdl: string,
  indexesDdl: string,
  nullable: readonly string[],
): void {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
    notnull: number;
  }[];
  if (!existing.some((c) => nullable.includes(c.name) && c.notnull === 1)) {
    return;
  }
  rebuildTable(db, table, columnsDdl, indexesDdl);
}

function rebuildTable(
  db: Database.Database,
  table: string,
  columnsDdl: string,
  indexesDdl: string,
): void {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  const rebuilt = `${table}_rebuild`;
  db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS ${rebuilt}`);
    db.exec(`CREATE TABLE ${rebuilt} (${columnsDdl})`);
    const target = new Set(
      (db.prepare(`PRAGMA table_info(${rebuilt})`).all() as { name: string }[]).map((c) => c.name),
    );
    const shared = existing
      .map((c) => c.name)
      .filter((name) => target.has(name))
      .join(', ');
    db.exec(`INSERT INTO ${rebuilt} (${shared}) SELECT ${shared} FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${rebuilt} RENAME TO ${table}`);
    db.exec(indexesDdl);
  })();
}

/**
 * Either a local file or a remote libSQL endpoint, never both. A remote
 * database is opened by URL and never touches the filesystem, so a config
 * carrying a filepath alongside a url would read as if the local file still
 * mattered.
 */
export type SqliteAdapterConfig =
  | { filepath: string; url?: undefined; authToken?: undefined }
  | { url: string; authToken?: string; filepath?: undefined };

type MetricForecastSettingsRow = {
  connection_id: string;
  metric_kind: string;
  enabled: number;
  ceiling: number | null;
  rolling_window_ms: number;
  alert_threshold_ms: number;
  updated_at: number;
};

interface CacheProposalRow {
  id: string;
  connection_id: string;
  cache_name: string;
  cache_type: CacheType;
  proposal_type: ProposalType;
  proposal_payload: string;
  reasoning: string | null;
  status: ProposalStatus;
  proposed_by: string | null;
  proposed_at: number;
  reviewed_by: string | null;
  reviewed_at: number | null;
  applied_at: number | null;
  applied_result: string | null;
  expires_at: number;
}

interface CacheProposalAuditRow {
  id: string;
  proposal_id: string;
  event_type: ProposalAuditEvent;
  event_payload: string | null;
  event_at: number;
  actor: string | null;
  actor_source: ActorSource;
}

interface MemoryProposalRow {
  id: string;
  connection_id: string;
  store_name: string;
  proposal_type: 'forget';
  proposal_payload: string;
  reasoning: string | null;
  status: ProposalStatus;
  proposed_by: string | null;
  proposed_at: number;
  reviewed_by: string | null;
  reviewed_at: number | null;
  applied_at: number | null;
  applied_result: string | null;
  expires_at: number;
}

interface MemoryProposalAuditRow {
  id: string;
  proposal_id: string;
  event_type: ProposalAuditEvent;
  event_payload: string | null;
  event_at: number;
  actor: string | null;
  actor_source: ActorSource;
}

interface AgentTokenRow {
  id: string;
  name: string;
  type: string | null;
  token_hash: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
  user_id: string | null;
}

function toAgentToken(row: AgentTokenRow): AgentToken {
  return {
    id: row.id,
    name: row.name,
    type: row.type === 'mcp' ? 'mcp' : 'agent',
    tokenHash: row.token_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    userId: row.user_id,
  };
}

interface PlacementPolicyRow {
  connection_id: string;
  mode: PlacementMode;
  policy: string | null;
  version: number;
  updated_at: number;
  paused_at: number | null;
  auto_opt_in?: string | null;
  auto_drop?: string | null;
}

export class SqliteAdapter implements StoragePort, RawDatabaseHandleProvider {
  private db: Database.Database | null = null;
  private ready: boolean = false;
  private readonly mappers = new RowMappers(SqliteDialect);
  private webhookRepo!: WebhookSqliteRepository;
  private slowlogRepo!: SlowLogSqliteRepository;
  private invitationRepo!: InvitationSqliteRepository;
  private activityRepo!: ActivitySqliteRepository;
  private logCaptureGapRepo!: LogCaptureGapSqliteRepository;

  constructor(private config: SqliteAdapterConfig) {}

  async initialize(): Promise<void> {
    try {
      this.db = await this.openDatabase();

      // Columns first: createSchema's index DDL references connection_id,
      // which legacy tables (pre multi-connection) only gain through this
      // migration — CREATE TABLE IF NOT EXISTS will not add it to an existing
      // table, so running createSchema first throws `no such column` and the
      // migration that would fix it never gets to run. Same hazard as
      // documented on addMemoryProposalIntegrityColumns. On a fresh database
      // the tables don't exist yet and this is a no-op.
      this.migrateConnectionId();
      // Create schema
      const placementPoliciesExisted = this.tableExists('placement_policies');
      this.createSchema();
      this.ensurePlacementPolicies(placementPoliciesExisted);
      this.ensureActivityActorVia();
      // Run migrations for existing databases
      this.runMigrations();
      this.ensureLogRunIdUniqueIndexes();
      this.webhookRepo = new WebhookSqliteRepository(this.db, this.mappers);
      this.slowlogRepo = new SlowLogSqliteRepository(this.db, this.mappers);
      this.invitationRepo = new InvitationSqliteRepository(this.db);
      this.activityRepo = new ActivitySqliteRepository(this.db);
      this.logCaptureGapRepo = new LogCaptureGapSqliteRepository(this.db);
      this.ready = true;
    } catch (error) {
      this.ready = false;
      throw new Error(
        `Failed to initialize SQLite: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  getRawDatabaseHandle(): RawDatabaseHandle {
    if (this.db === null) {
      throw new Error('SQLite storage is not initialized');
    }
    if (this.config.url !== undefined) {
      return { kind: 'libsql', db: this.db };
    }
    return { kind: 'sqlite', db: this.db };
  }

  private async openDatabase(): Promise<Database.Database> {
    if (this.config.url !== undefined) {
      return openLibsqlDatabase({ url: this.config.url, authToken: this.config.authToken });
    }

    // Ensure directory exists
    const dir = path.dirname(this.config.filepath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Open database with WAL mode for better concurrency
    const db = new (await loadBetterSqlite3())(this.config.filepath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    return db;
  }

  /**
   * Run migrations to add new columns to existing databases
   */
  private runMigrations(): void {
    if (!this.db) return;

    const groupColumns = this.db.prepare('PRAGMA table_info(correlated_anomaly_groups)').all() as {
      name: string;
    }[];
    if (!groupColumns.some((col) => col.name === 'anomaly_ids')) {
      this.db.prepare('ALTER TABLE correlated_anomaly_groups ADD COLUMN anomaly_ids TEXT').run();
    }
    if (!groupColumns.some((col) => col.name === 'scope_id')) {
      this.db.prepare('ALTER TABLE correlated_anomaly_groups ADD COLUMN scope_id TEXT').run();
    }
    const eventColumns = this.db.prepare('PRAGMA table_info(anomaly_events)').all() as {
      name: string;
    }[];
    if (!eventColumns.some((col) => col.name === 'scope_id')) {
      this.db.prepare('ALTER TABLE anomaly_events ADD COLUMN scope_id TEXT').run();
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_scope ON anomaly_events(scope_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_scope ON correlated_anomaly_groups(scope_id, timestamp DESC);
    `);

    // Get existing columns in webhooks table
    const tableInfo = this.db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[];
    const existingColumns = new Set(tableInfo.map((col) => col.name));

    // Add new columns if they don't exist
    const newColumns = [
      { name: 'delivery_config', type: 'TEXT' },
      { name: 'alert_config', type: 'TEXT' },
      { name: 'thresholds', type: 'TEXT' },
      { name: 'payload_format', type: "TEXT DEFAULT 'generic'" },
      { name: 'routing_key', type: 'TEXT' },
    ];

    for (const col of newColumns) {
      if (!existingColumns.has(col.name)) {
        this.db.exec(`ALTER TABLE webhooks ADD COLUMN ${col.name} ${col.type}`);
      }
    }

    // Lazy ALTERs for app_settings columns added after the initial schema.
    // Add new entries here as additional feature-scoped columns land; each
    // entry is idempotent and only runs when the column is missing.
    const settingsInfo = this.db.prepare('PRAGMA table_info(app_settings)').all() as {
      name: string;
    }[];
    const settingsColumns = new Set(settingsInfo.map((col) => col.name));
    const appSettingsMigrations = [
      { name: 'throughput_forecasting_enabled', type: 'INTEGER NOT NULL DEFAULT 1' },
      {
        name: 'throughput_forecasting_default_rolling_window_ms',
        type: 'INTEGER NOT NULL DEFAULT 21600000',
      },
      {
        name: 'throughput_forecasting_default_alert_threshold_ms',
        type: 'INTEGER NOT NULL DEFAULT 7200000',
      },
      { name: 'inference_sla_config', type: "TEXT NOT NULL DEFAULT '{}'" },
      { name: 'anomaly_detector_config', type: "TEXT NOT NULL DEFAULT '{}'" },
      { name: 'local_retention_days', type: 'INTEGER' },
    ];
    for (const col of appSettingsMigrations) {
      if (!settingsColumns.has(col.name)) {
        this.db.exec(`ALTER TABLE app_settings ADD COLUMN ${col.name} ${col.type}`);
      }
    }

    // Lazy ALTERs for hot_key_stats columns added to support largest-key ranking
    // and the per-logical-database dimension.
    const hotKeyInfo = this.db.prepare('PRAGMA table_info(hot_key_stats)').all() as {
      name: string;
    }[];
    const hotKeyColumns = new Set(hotKeyInfo.map((col) => col.name));
    const hotKeyMigrations = [
      { name: 'cardinality', type: 'INTEGER' },
      { name: 'key_type', type: 'TEXT' },
      { name: 'db', type: 'INTEGER NOT NULL DEFAULT 0' },
    ];
    for (const col of hotKeyMigrations) {
      if (!hotKeyColumns.has(col.name)) {
        this.db.exec(`ALTER TABLE hot_key_stats ADD COLUMN ${col.name} ${col.type}`);
      }
    }

    const anomalyEventInfo = this.db.prepare('PRAGMA table_info(anomaly_events)').all() as {
      name: string;
    }[];
    if (!anomalyEventInfo.some((col) => col.name === 'replica_addr')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN replica_addr TEXT');
    }
    if (!anomalyEventInfo.some((col) => col.name === 'node_addr')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN node_addr TEXT');
    }
    if (!anomalyEventInfo.some((col) => col.name === 'node')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN node TEXT');
    }
    if (!anomalyEventInfo.some((col) => col.name === 'dedupe_key')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN dedupe_key TEXT');
    }
    if (!anomalyEventInfo.some((col) => col.name === 'commands')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN commands TEXT');
    }
    if (!anomalyEventInfo.some((col) => col.name === 'event_sequence')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN event_sequence INTEGER');
    }
    if (!anomalyEventInfo.some((col) => col.name === 'retry_trigger')) {
      this.db.exec('ALTER TABLE anomaly_events ADD COLUMN retry_trigger TEXT');
    }
    for (const [column, type] of [
      ['fleet_episode_id', 'TEXT'],
      ['cluster_wide', 'INTEGER'],
      ['affected_connections', 'INTEGER'],
      ['scope_connections', 'INTEGER'],
      ['fleet_joined_late', 'INTEGER'],
    ]) {
      if (!anomalyEventInfo.some((col) => col.name === column)) {
        this.db.exec(`ALTER TABLE anomaly_events ADD COLUMN ${column} ${type}`);
      }
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_anomaly_events_fleet_episode ON anomaly_events(fleet_episode_id)',
    );
    if (!anomalyEventInfo.some((col) => col.name === 'kind')) {
      const db = this.db;
      db.transaction(() => {
        db.exec('ALTER TABLE anomaly_events ADD COLUMN kind TEXT');
        db.exec(SQLITE_LEGACY_ANOMALY_BACKFILL.join(';\n'));
      })();
    }

    // Lazy ALTER for the key_pattern_snapshots logical-database dimension.
    // Pre-existing rows were all collected from the connected database, which
    // was db0 before dbIndex support — the DEFAULT 0 backfill is accurate.
    const kpsInfo = this.db.prepare('PRAGMA table_info(key_pattern_snapshots)').all() as {
      name: string;
    }[];
    if (!kpsInfo.some((col) => col.name === 'db')) {
      this.db.exec('ALTER TABLE key_pattern_snapshots ADD COLUMN db INTEGER NOT NULL DEFAULT 0');
    }
    // Backs the 60s-polled SELECT DISTINCT db query (prefix) AND the per-db
    // newest-rows scans of the patterns view (full key: each per-db query
    // walks timestamps backwards and stops at its LIMIT instead of sorting
    // the connection's whole history). The column must exist before the
    // index can be created; the trailing timestamp supersedes the earlier
    // two-column shape from this branch.
    this.db.exec('DROP INDEX IF EXISTS idx_kps_connection_db');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_kps_connection_db_ts ON key_pattern_snapshots(connection_id, db, timestamp DESC, pattern ASC)',
    );

    // connection_id is migrated in initialize(), before createSchema — see the
    // ordering note there.
  }

  /**
   * Add connection_id column to all data tables for multi-database support.
   * This migration is idempotent and safe to run multiple times.
   */
  private migrateConnectionId(): void {
    if (!this.db) return;

    const tables = [
      'acl_audit',
      'client_snapshots',
      'anomaly_events',
      'correlated_anomaly_groups',
      'key_pattern_snapshots',
      'webhooks',
      'webhook_deliveries',
      'slow_log_entries',
      'command_log_entries',
    ];

    for (const table of tables) {
      try {
        // Check if column exists
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        if (!columns.some((c) => c.name === 'connection_id')) {
          // Add connection_id column with default value. The matching index is
          // NOT created here: createSchema runs right after this migration and
          // creates the canonical per-table index (the names here used to
          // differ from the schema's, leaving legacy databases with duplicate
          // indexes on the same column).
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN connection_id TEXT DEFAULT 'env-default'`);
        }
      } catch (error) {
        // This migration runs BEFORE createSchema, so a missing table is the
        // expected fresh-database case — but only that. Swallowing a real
        // ALTER failure (busy/locked database, disk full) here would let
        // createSchema's index DDL rethrow the misleading
        // `no such column: connection_id` with the root cause erased.
        // Same pattern as addMemoryProposalIntegrityColumns.
        const message = error instanceof Error ? error.message : String(error);
        if (/no such table/i.test(message)) {
          continue;
        }
        throw new Error(`connection_id migration failed for ${table}: ${message}`, {
          cause: error,
        });
      }
    }

    this.migrateConnectionIdUniqueConstraints();
  }

  /**
   * Replace the pre-multi-connection UNIQUE constraint on legacy tables with the
   * connection_id-inclusive one the current schema (and the upsert paths)
   * require. `ALTER TABLE ADD COLUMN` cannot alter a UNIQUE constraint and a
   * standalone unique index only *adds* a second rule — the old connection_id-
   * less constraint stays and SQLite keeps enforcing it, so `saveAclEntries`
   * (`ON CONFLICT(... connection_id)`) still aborts when two connections share
   * source_host/source_port, and the slow/command log `INSERT OR IGNORE` paths
   * still dedup on the wrong (connection_id-less) key. SQLite can only drop an
   * inline constraint via a table rebuild, so rebuild the table to the canonical
   * schema (same create/copy/drop/rename pattern as rebuildWithNullableColumns).
   *
   * Idempotent and safe:
   * - Runs before createSchema, so a brand-new database has none of these tables
   *   yet (`no such table` → skip); the rebuild only ever touches a pre-existing
   *   legacy table.
   * - Rebuilds only when the table is NOT already canonical — i.e. it lacks a
   *   connection_id-inclusive unique index or still carries a connection_id-less
   *   one (the partially-migrated case left by the earlier index-only fix).
   * - Copies rows with INSERT OR IGNORE: widening the key cannot turn previously
   *   unique rows into duplicates, but a legacy table with a weaker/no unique
   *   constraint could hold genuine duplicates, and dropping those is exactly
   *   what the canonical constraint enforces going forward.
   */
  /**
   * A log entry with a run id is one entry per (id, run id), whatever address
   * it was read through: two collectors reaching one server process through
   * different addresses must not store it twice. Rows already duplicated that
   * way are collapsed to their first copy before the index is built.
   */
  private ensureLogRunIdUniqueIndexes(): void {
    if (!this.db) return;
    const db = this.db;
    for (const { table, index, columns } of LOG_RUN_ID_UNIQUE_INDEXES) {
      const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`).get(index);
      if (exists) continue;
      db.transaction(() => {
        db.exec(
          `DELETE FROM ${table} WHERE source_run_id <> '' AND pk NOT IN (
             SELECT MIN(pk) FROM ${table} WHERE source_run_id <> '' GROUP BY ${columns}
           )`,
        );
        db.exec(`CREATE UNIQUE INDEX ${index} ON ${table}(${columns}) WHERE source_run_id <> ''`);
      })();
    }
  }

  private migrateConnectionIdUniqueConstraints(): void {
    if (!this.db) return;
    const db = this.db;

    for (const { table, columns, indexes: indexesDdl, uniqueColumns } of CONNECTION_ID_UNIQUE_REBUILDS) {
      try {
        // PRAGMA statements return an empty result (not an error) for a missing
        // table, so check existence explicitly: a brand-new database has none of
        // these tables yet and createSchema will build them canonically.
        const exists = db
          .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
          .get(table);
        if (!exists) continue;

        const uniqueColumnSets = (
          db.prepare(`PRAGMA index_list(${table})`).all() as { name: string; unique: number }[]
        )
          .filter((index) => index.unique)
          .map((index) =>
            (db.prepare(`PRAGMA index_info(${index.name})`).all() as { name: string }[]).map(
              (c) => c.name,
            ),
          );
        const isCanonical = (cols: string[]) => uniqueColumns.every((column) => cols.includes(column));
        const hasCanonicalUnique = uniqueColumnSets.some(isCanonical);
        const hasStaleUnique = uniqueColumnSets.some((cols) => !isCanonical(cols));
        // Canonical already: exactly the canonical constraint and no leftover
        // narrower one. Nothing to do. (Log tables gained source_run_id in their
        // key: widening keeps every existing row unique, so the copy keeps them all.)
        if (hasCanonicalUnique && !hasStaleUnique) continue;

        const existingColumns = (
          db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
        ).map((c) => c.name);

        const rebuilt = `${table}_rebuild`;
        db.transaction(() => {
          db.exec(`DROP TABLE IF EXISTS ${rebuilt}`);
          db.exec(`CREATE TABLE ${rebuilt} (${columns})`);
          const target = new Set(
            (db.prepare(`PRAGMA table_info(${rebuilt})`).all() as { name: string }[]).map(
              (c) => c.name,
            ),
          );
          const shared = existingColumns.filter((name) => target.has(name)).join(', ');
          db.exec(`INSERT OR IGNORE INTO ${rebuilt} (${shared}) SELECT ${shared} FROM ${table}`);
          db.exec(`DROP TABLE ${table}`);
          db.exec(`ALTER TABLE ${rebuilt} RENAME TO ${table}`);
          db.exec(indexesDdl);
        })();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Fresh database: createSchema has not built the table yet and will add
        // the canonical constraint itself. Any other failure must surface.
        if (/no such table/i.test(message)) {
          continue;
        }
        throw new Error(
          `connection_id unique-constraint migration failed for ${table}: ${message}`,
          {
            cause: error,
          },
        );
      }
    }
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.ready = false;
    }
  }

  isReady(): boolean {
    return this.ready && this.db !== null;
  }

  async saveAclEntries(entries: StoredAclEntry[], connectionId: string): Promise<number> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const insert = this.db.prepare(`
      INSERT INTO acl_audit (
        count,
        reason,
        context,
        object,
        username,
        age_seconds,
        client_info,
        timestamp_created,
        timestamp_last_updated,
        captured_at,
        source_host,
        source_port,
        connection_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(timestamp_created, username, object, reason, source_host, source_port, connection_id)
      DO UPDATE SET
        count = excluded.count,
        age_seconds = excluded.age_seconds,
        client_info = excluded.client_info,
        timestamp_last_updated = excluded.timestamp_last_updated,
        captured_at = excluded.captured_at
    `);

    const insertMany = this.db.transaction((entries: StoredAclEntry[], connId: string) => {
      for (const entry of entries) {
        insert.run(
          entry.count,
          entry.reason,
          entry.context,
          entry.object,
          entry.username,
          entry.ageSeconds,
          entry.clientInfo,
          entry.timestampCreated,
          entry.timestampLastUpdated,
          entry.capturedAt,
          entry.sourceHost,
          entry.sourcePort,
          connId,
        );
      }
    });

    insertMany(entries, connectionId);
    return entries.length;
  }

  async getAclEntries(options: AuditQueryOptions = {}): Promise<StoredAclEntry[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }

    if (options.username) {
      conditions.push('username = ?');
      params.push(options.username);
    }

    if (options.reason) {
      conditions.push('reason = ?');
      params.push(options.reason);
    }

    if (options.startTime) {
      conditions.push('captured_at >= ?');
      params.push(options.startTime);
    }

    if (options.endTime) {
      conditions.push('captured_at <= ?');
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT * FROM acl_audit
      ${whereClause}
      ORDER BY captured_at DESC, id DESC
      LIMIT ? OFFSET ?
    `;

    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => this.mappers.mapAclEntryRow(row));
  }

  async getAuditStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AuditStats> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (number | string)[] = [];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }

    if (startTime) {
      conditions.push('captured_at >= ?');
      params.push(startTime);
    }

    if (endTime) {
      conditions.push('captured_at <= ?');
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Total entries
    const totalResult = this.db
      .prepare(`SELECT COUNT(*) as count FROM acl_audit ${whereClause}`)
      .get(...params) as { count: number };

    // Unique users
    const uniqueUsersResult = this.db
      .prepare(`SELECT COUNT(DISTINCT username) as count FROM acl_audit ${whereClause}`)
      .get(...params) as { count: number };

    // Entries by reason
    const byReasonRows = this.db
      .prepare(`SELECT reason, COUNT(*) as count FROM acl_audit ${whereClause} GROUP BY reason`)
      .all(...params) as Array<{ reason: string; count: number }>;

    const entriesByReason: Record<string, number> = {};
    for (const row of byReasonRows) {
      entriesByReason[row.reason] = row.count;
    }

    // Entries by user
    const byUserRows = this.db
      .prepare(`SELECT username, COUNT(*) as count FROM acl_audit ${whereClause} GROUP BY username`)
      .all(...params) as Array<{ username: string; count: number }>;

    const entriesByUser: Record<string, number> = {};
    for (const row of byUserRows) {
      entriesByUser[row.username] = row.count;
    }

    // Time range
    const timeRangeResult = this.db
      .prepare(
        `SELECT MIN(captured_at) as earliest, MAX(captured_at) as latest FROM acl_audit ${whereClause}`,
      )
      .get(...params) as { earliest: number | null; latest: number | null };

    const timeRange =
      timeRangeResult.earliest !== null && timeRangeResult.latest !== null
        ? { earliest: timeRangeResult.earliest, latest: timeRangeResult.latest }
        : null;

    return {
      totalEntries: totalResult.count,
      uniqueUsers: uniqueUsersResult.count,
      entriesByReason,
      entriesByUser,
      timeRange,
    };
  }

  async pruneOldEntries(olderThanSeconds: number, connectionId?: string): Promise<number> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    if (connectionId) {
      return chunkedSqliteDelete(this.db, 'acl_audit', 'captured_at < ? AND connection_id = ?', [
        olderThanSeconds,
        connectionId,
      ]);
    }

    return chunkedSqliteDelete(this.db, 'acl_audit', 'captured_at < ?', [olderThanSeconds]);
  }

  async saveClientSnapshot(clients: StoredClientSnapshot[], connectionId: string): Promise<number> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const insert = this.db.prepare(`
      INSERT INTO client_snapshots (
        client_id, addr, name, user, db, cmd, age, idle, flags,
        sub, psub, qbuf, qbuf_free, obl, oll, omem,
        captured_at, source_host, source_port, connection_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMany = this.db.transaction((clients: StoredClientSnapshot[], connId: string) => {
      for (const client of clients) {
        insert.run(
          client.clientId,
          client.addr,
          client.name,
          client.user,
          client.db,
          client.cmd,
          client.age,
          client.idle,
          client.flags,
          client.sub,
          client.psub,
          client.qbuf,
          client.qbufFree,
          client.obl,
          client.oll,
          client.omem,
          client.capturedAt,
          client.sourceHost,
          client.sourcePort,
          connId,
        );
      }
    });

    insertMany(clients, connectionId);
    return clients.length;
  }

  async getClientSnapshots(
    options: ClientSnapshotQueryOptions = {},
  ): Promise<StoredClientSnapshot[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }

    if (options.clientName) {
      conditions.push('name = ?');
      params.push(options.clientName);
    }

    if (options.user) {
      conditions.push('user = ?');
      params.push(options.user);
    }

    if (options.addr) {
      if (options.addr.includes('%')) {
        conditions.push('addr LIKE ?');
      } else {
        conditions.push('addr = ?');
      }
      params.push(options.addr);
    }

    if (options.startTime) {
      conditions.push('captured_at >= ?');
      params.push(options.startTime);
    }

    if (options.endTime) {
      conditions.push('captured_at <= ?');
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT * FROM client_snapshots
      ${whereClause}
      ORDER BY captured_at DESC, id DESC
      LIMIT ? OFFSET ?
    `;

    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => this.mappers.mapClientRow(row));
  }

  // One statement over idx_client_connection_captured. `bounded` reads the
  // range as two index ranges around the skipped captures and stops after
  // maxRows + 1 rows; past maxRows nothing is aggregated and the only row is
  // 'truncated', so the sort below never holds more than maxRows rows. A
  // connection is a (client_id, addr) and its opening: the earliest opening
  // estimate within CLIENT_REOPEN_TOLERANCE_MS of each row's
  // (connectionOpenedAt), so a new connection given the id and addr of one from
  // before a server restart is another connection. The second window gives each
  // connection the name and user of its newest row in the range; the rows are
  // then grouped twice, per capture and (name, user, ip) and per connection, so
  // the result has a row per group and per connection, not per client per
  // capture. A (client_id, addr) stored twice in one capture counts once.
  async getClientCaptureSummary(
    connectionId: string,
    since: number,
    until: number,
    bounds: ClientCaptureReadBounds,
  ): Promise<ClientCaptureSummary> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const rows = this.db
      .prepare(
        `WITH bounded AS (
           SELECT id, captured_at, client_id, addr, age, name, user
             FROM client_snapshots
            WHERE connection_id = @connectionId AND captured_at >= @since
              AND captured_at < @skipFrom AND captured_at <= @until
              AND COALESCE(flags, '') NOT GLOB '*[SM]*'
           UNION ALL
           SELECT id, captured_at, client_id, addr, age, name, user
             FROM client_snapshots
            WHERE connection_id = @connectionId AND captured_at >= MAX(@skipFrom, @skipTo)
              AND captured_at >= @since AND captured_at <= @until
              AND COALESCE(flags, '') NOT GLOB '*[SM]*'
            LIMIT @maxRows + 1
         ), readings AS (
           SELECT id, captured_at, client_id, addr, age, name, user,
                  MIN(captured_at - age * 1000) OVER (
                    PARTITION BY client_id, addr ORDER BY captured_at - age * 1000
                    RANGE BETWEEN ${CLIENT_REOPEN_TOLERANCE_MS} PRECEDING
                      AND ${CLIENT_REOPEN_TOLERANCE_MS} FOLLOWING
                  ) AS opened_at
             FROM bounded
            WHERE (SELECT COUNT(*) FROM bounded) <= @maxRows
         ), resolved AS (
           SELECT captured_at, client_id, addr, age, opened_at,
                  FIRST_VALUE(COALESCE(name, '')) OVER w AS name,
                  FIRST_VALUE(COALESCE(user, '')) OVER w AS user_name,
                  ${SQLITE_CLIENT_IP_EXPR} AS ip
             FROM readings
           WINDOW w AS (PARTITION BY client_id, addr, opened_at ORDER BY captured_at DESC, id DESC)
         )
         SELECT 'group' AS kind, captured_at, NULL AS client_id, NULL AS addr, name, user_name, ip,
                COUNT(DISTINCT client_id || ' ' || addr) AS count, MAX(age) AS oldest_age,
                MAX(CASE WHEN client_id <> '' AND client_id NOT GLOB '*[^0-9]*'
                         THEN CAST(client_id AS INTEGER) END) AS max_client_id,
                NULL AS opened_at
           FROM resolved
          GROUP BY captured_at, name, user_name, ip
         UNION ALL
         SELECT 'connection', MIN(captured_at), client_id, addr, name, user_name, ip,
                NULL, NULL, NULL, opened_at
           FROM resolved
          GROUP BY client_id, addr, opened_at, name, user_name, ip
         UNION ALL
         SELECT 'truncated', NULL, NULL, NULL, '', '', '', NULL, NULL, NULL, NULL
          WHERE (SELECT COUNT(*) FROM bounded) > @maxRows`,
      )
      .all({ connectionId, since, until, ...bounds }) as ClientCaptureSqlRow[];
    return clientCaptureSummaryFromSql(rows);
  }

  // The same two index ranges as getClientCaptureSummary, counted per capture
  // from idx_client_connection_captured alone.
  async getClientCaptureRowCounts(
    connectionId: string,
    since: number,
    until: number,
    skip: Pick<ClientCaptureReadBounds, 'skipFrom' | 'skipTo'>,
  ): Promise<ClientCaptureRowCount[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const rows = this.db
      .prepare(
        `SELECT captured_at, COUNT(*) AS row_count
           FROM client_snapshots
          WHERE connection_id = @connectionId AND captured_at >= @since
            AND captured_at < @skipFrom AND captured_at <= @until
          GROUP BY captured_at
         UNION ALL
         SELECT captured_at, COUNT(*)
           FROM client_snapshots
          WHERE connection_id = @connectionId AND captured_at >= MAX(@skipFrom, @skipTo)
            AND captured_at >= @since AND captured_at <= @until
          GROUP BY captured_at
          ORDER BY captured_at`,
      )
      .all({ connectionId, since, until, skipFrom: skip.skipFrom, skipTo: skip.skipTo }) as {
      captured_at: number;
      row_count: number;
    }[];
    return rows.map((row) => ({ capturedAt: row.captured_at, rows: row.row_count }));
  }

  async getClientTimeSeries(
    startTime: number,
    endTime: number,
    bucketSizeMs: number = 60000,
    connectionId?: string,
  ): Promise<ClientTimeSeriesPoint[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const conditions = ['captured_at >= ?', 'captured_at <= ?'];
    const params: any[] = [bucketSizeMs, bucketSizeMs, startTime, endTime];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }

    const query = `
      SELECT
        (captured_at / ? * ?) as bucket_time,
        COUNT(*) as total_connections,
        name,
        user,
        addr
      FROM client_snapshots
      WHERE ${conditions.join(' AND ')}
      GROUP BY bucket_time, name, user, addr
      ORDER BY bucket_time
    `;

    const rows = this.db.prepare(query).all(...params) as Array<{
      bucket_time: number;
      total_connections: number;
      name: string;
      user: string;
      addr: string;
    }>;

    const pointsMap = new Map<number, ClientTimeSeriesPoint>();

    for (const row of rows) {
      if (!pointsMap.has(row.bucket_time)) {
        pointsMap.set(row.bucket_time, {
          timestamp: row.bucket_time,
          totalConnections: 0,
          byName: {},
          byUser: {},
          byAddr: {},
        });
      }

      const point = pointsMap.get(row.bucket_time)!;
      point.totalConnections += row.total_connections;

      if (row.name) {
        point.byName[row.name] = (point.byName[row.name] || 0) + 1;
      }
      if (row.user) {
        point.byUser[row.user] = (point.byUser[row.user] || 0) + 1;
      }
      const ip = clientAddrIp(row.addr);
      point.byAddr[ip] = (point.byAddr[ip] || 0) + 1;
    }

    return Array.from(pointsMap.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  async getClientAnalyticsStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsStats> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (number | string)[] = [];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }

    if (startTime) {
      conditions.push('captured_at >= ?');
      params.push(startTime);
    }

    if (endTime) {
      conditions.push('captured_at <= ?');
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const groups = this.db
      .prepare(
        `SELECT captured_at, COALESCE(user, '') AS user, COALESCE(name, '') AS name,
                COUNT(*) AS count, SUM(age) AS age_sum
           FROM client_snapshots ${whereClause}
          GROUP BY captured_at, COALESCE(user, ''), COALESCE(name, '')`,
      )
      .all(...params) as Array<{
      captured_at: number;
      user: string;
      name: string;
      count: number;
      age_sum: number;
    }>;

    const ips = this.db
      .prepare(
        `SELECT COUNT(DISTINCT ${SQLITE_CLIENT_IP_EXPR}) AS count FROM client_snapshots ${whereClause}`,
      )
      .get(...params) as { count: number };

    return foldClientAnalyticsStats(
      groups.map((g) => ({
        capturedAt: Number(g.captured_at),
        user: g.user,
        name: g.name,
        count: Number(g.count),
        ageSum: Number(g.age_sum ?? 0),
      })),
      Number(ips.count),
    );
  }

  async getClientConnectionHistory(
    identifier: { name?: string; user?: string; addr?: string },
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<StoredClientSnapshot[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }

    if (identifier.name) {
      conditions.push('name = ?');
      params.push(identifier.name);
    }

    if (identifier.user) {
      conditions.push('user = ?');
      params.push(identifier.user);
    }

    if (identifier.addr) {
      conditions.push('addr = ?');
      params.push(identifier.addr);
    }

    if (startTime) {
      conditions.push('captured_at >= ?');
      params.push(startTime);
    }

    if (endTime) {
      conditions.push('captured_at <= ?');
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const query = `
      SELECT * FROM client_snapshots
      ${whereClause}
      ORDER BY captured_at ASC
    `;

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => this.mappers.mapClientRow(row));
  }

  async pruneOldClientSnapshots(
    olderThanTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'client_snapshots',
        'captured_at < ? AND connection_id = ?',
        [olderThanTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'client_snapshots', 'captured_at < ?', [
      olderThanTimestamp,
    ]);
  }

  async getClientSnapshotBounds(
    connectionId: string,
  ): Promise<{ earliest: number; latest: number } | null> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const row = this.db
      .prepare(
        `SELECT MIN(captured_at) AS earliest, MAX(captured_at) AS latest
           FROM client_snapshots WHERE connection_id = ?`,
      )
      .get(connectionId) as { earliest: number | null; latest: number | null } | undefined;
    if (!row || row.earliest === null || row.latest === null) {
      return null;
    }
    return { earliest: Number(row.earliest), latest: Number(row.latest) };
  }

  async getClientSnapshotNextCapturedAt(
    connectionId: string,
    afterExclusive: number,
  ): Promise<number | null> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    // MIN over a (connection_id, captured_at) range: one seek into the composite index.
    const row = this.db
      .prepare(
        `SELECT MIN(captured_at) AS next FROM client_snapshots WHERE connection_id = ? AND captured_at > ?`,
      )
      .get(connectionId, afterExclusive) as { next: number | null } | undefined;
    return row?.next === null || row?.next === undefined ? null : Number(row.next);
  }

  async getClientSnapshotGroups(
    connectionId: string,
    startExclusive: number,
    endInclusive: number,
  ): Promise<ClientSnapshotGroupRow[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const rows = this.db
      .prepare(
        `SELECT captured_at, COALESCE(name, '') AS name, COALESCE(user, '') AS user,
                ${SQLITE_CLIENT_IP_EXPR} AS ip, COUNT(*) AS count, SUM(age) AS age_sum
           FROM client_snapshots
          WHERE connection_id = ? AND captured_at > ? AND captured_at <= ?
          GROUP BY captured_at, COALESCE(name, ''), COALESCE(user, ''), ${SQLITE_CLIENT_IP_EXPR}
          ORDER BY 1 ASC, 2 ASC, 3 ASC, 4 ASC`,
      )
      .all(connectionId, startExclusive, endInclusive) as Array<{
      captured_at: number;
      name: string;
      user: string;
      ip: string;
      count: number;
      age_sum: number | null;
    }>;
    return rows.map((row) => ({
      capturedAt: Number(row.captured_at),
      name: row.name,
      user: row.user,
      ip: row.ip,
      count: Number(row.count),
      ageSum: Number(row.age_sum ?? 0),
    }));
  }

  async upsertClientAnalyticsRollups(rollups: ClientAnalyticsRollup[]): Promise<void> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    if (rollups.length === 0) {
      return;
    }
    const upsert = this.db.prepare(`
      INSERT INTO client_analytics_rollups (
        connection_id, bucket_start, first_captured_at, last_captured_at, batch_count, row_count,
        last_connections, peak_connections, peak_captured_at, by_name, by_user, by_user_name, ips,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (connection_id, bucket_start) DO UPDATE SET
        first_captured_at = excluded.first_captured_at,
        last_captured_at = excluded.last_captured_at,
        batch_count = excluded.batch_count,
        row_count = excluded.row_count,
        last_connections = excluded.last_connections,
        peak_connections = excluded.peak_connections,
        peak_captured_at = excluded.peak_captured_at,
        by_name = excluded.by_name,
        by_user = excluded.by_user,
        by_user_name = excluded.by_user_name,
        ips = excluded.ips,
        updated_at = excluded.updated_at
    `);
    const upsertMany = this.db.transaction((rows: ClientAnalyticsRollup[]) => {
      for (const r of rows) {
        upsert.run(
          r.connectionId,
          r.bucketStart,
          r.firstCapturedAt,
          r.lastCapturedAt,
          r.batchCount,
          r.rowCount,
          r.lastConnections,
          r.peakConnections,
          r.peakCapturedAt,
          SqliteDialect.toJson(r.byName),
          SqliteDialect.toJson(r.byUser),
          SqliteDialect.toJson(r.byUserAndName),
          SqliteDialect.toJson(r.ips),
          r.updatedAt,
        );
      }
    });
    upsertMany(rollups);
  }

  async getClientAnalyticsRollups(
    startBucket: number,
    endBucket: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsRollup[]> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const params: (string | number)[] = [startBucket, endBucket];
    let where = 'bucket_start >= ? AND bucket_start <= ?';
    if (connectionId) {
      where += ' AND connection_id = ?';
      params.push(connectionId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM client_analytics_rollups WHERE ${where} ORDER BY bucket_start ASC, connection_id ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => mapClientAnalyticsRollupRow(row, SqliteDialect));
  }

  async getClientAnalyticsRollupWatermark(connectionId: string): Promise<number | null> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const row = this.db
      .prepare(
        'SELECT MAX(last_captured_at) AS v FROM client_analytics_rollups WHERE connection_id = ?',
      )
      .get(connectionId) as { v: number | null } | undefined;
    return row?.v === null || row?.v === undefined ? null : Number(row.v);
  }

  async getClientAnalyticsRollupFloor(connectionId: string): Promise<number | null> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const row = this.db
      .prepare(
        'SELECT MIN(bucket_start) AS v FROM client_analytics_rollups WHERE connection_id = ?',
      )
      .get(connectionId) as { v: number | null } | undefined;
    return row?.v === null || row?.v === undefined ? null : Number(row.v);
  }

  async getClientAnalyticsRollupPeak(
    connectionId: string,
    sinceBucket: number,
  ): Promise<{ peak: number; capturedAt: number } | null> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    const row = this.db
      .prepare(
        `SELECT peak_connections, peak_captured_at FROM client_analytics_rollups
          WHERE connection_id = ? AND bucket_start >= ?
          ORDER BY peak_connections DESC, peak_captured_at ASC
          LIMIT 1`,
      )
      .get(connectionId, sinceBucket) as
      | { peak_connections: number; peak_captured_at: number }
      | undefined;
    return row
      ? { peak: Number(row.peak_connections), capturedAt: Number(row.peak_captured_at) }
      : null;
  }

  async pruneOldClientAnalyticsRollups(
    olderThanBucketStart: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) {
      throw new Error('Database not initialized');
    }
    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'client_analytics_rollups',
        'bucket_start < ? AND connection_id = ?',
        [olderThanBucketStart, connectionId],
      );
    }
    return chunkedSqliteDelete(this.db, 'client_analytics_rollups', 'bucket_start < ?', [
      olderThanBucketStart,
    ]);
  }

  async isClientSnapshotIndexReady(): Promise<boolean> {
    return true;
  }

  private migrateCveAdvisoriesTable(): void {
    if (!this.db) {
      return;
    }

    const columns = this.db.prepare('PRAGMA table_info(cve_advisories)').all() as Array<{
      name: string;
    }>;
    const hasDatasetVersionColumn = columns.some((column) => {
      return column.name === 'dataset_version';
    });
    const hasIdColumn = columns.some((column) => {
      return column.name === 'id';
    });

    if (hasDatasetVersionColumn && !hasIdColumn) {
      this.db.exec('DROP TABLE cve_advisories');
    }
  }

  private tableExists(name: string): boolean {
    if (!this.db) return false;
    return !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
  }

  private ensureActivityActorVia(): void {
    const db = this.db;
    if (!db) return;
    const table = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'`)
      .get() as { sql: string } | undefined;
    if (!table || table.sql.includes("'anonymous'")) return;
    rebuildTable(db, 'activity_events', ACTIVITY_EVENTS_COLUMNS, ACTIVITY_EVENTS_INDEXES);
  }

  private ensurePlacementPolicies(existedBefore: boolean): void {
    const db = this.db;
    if (!db) return;
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS placement_policies (
          connection_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          policy TEXT,
          version INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          paused_at INTEGER,
          auto_opt_in TEXT,
          auto_drop TEXT
        );
      `);
      const columns = new Set(
        (db.prepare('PRAGMA table_info(placement_policies)').all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      if (!columns.has('policy')) db.exec('ALTER TABLE placement_policies ADD COLUMN policy TEXT');
      if (!columns.has('version')) {
        db.exec('ALTER TABLE placement_policies ADD COLUMN version INTEGER NOT NULL DEFAULT 0');
      }
      if (!columns.has('paused_at')) {
        db.exec('ALTER TABLE placement_policies ADD COLUMN paused_at INTEGER');
      }
      if (!columns.has('auto_opt_in')) {
        db.exec('ALTER TABLE placement_policies ADD COLUMN auto_opt_in TEXT');
      }
      if (!columns.has('auto_drop')) {
        db.exec('ALTER TABLE placement_policies ADD COLUMN auto_drop TEXT');
      }
      if (existedBefore || !this.tableExists('connections')) return;
      this.ensureConnectionsSchema();
      db.prepare(
        `INSERT OR IGNORE INTO placement_policies (connection_id, mode, updated_at)
         SELECT id, 'recommend', ? FROM connections WHERE membership IS NULL`,
      ).run(Date.now());
    })();
  }

  private createSchema(): void {
    if (!this.db) {
      return;
    }

    this.migrateCveAdvisoriesTable();

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS acl_audit (${ACL_AUDIT_COLUMNS});
      ${ACL_AUDIT_INDEXES}

      CREATE TABLE IF NOT EXISTS client_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id TEXT NOT NULL,
        addr TEXT NOT NULL,
        name TEXT,
        user TEXT,
        db INTEGER NOT NULL,
        cmd TEXT,
        age INTEGER NOT NULL,
        idle INTEGER NOT NULL,
        flags TEXT,
        sub INTEGER NOT NULL DEFAULT 0,
        psub INTEGER NOT NULL DEFAULT 0,
        qbuf INTEGER NOT NULL DEFAULT 0,
        qbuf_free INTEGER NOT NULL DEFAULT 0,
        obl INTEGER NOT NULL DEFAULT 0,
        oll INTEGER NOT NULL DEFAULT 0,
        omem INTEGER NOT NULL DEFAULT 0,
        captured_at INTEGER NOT NULL,
        source_host TEXT NOT NULL,
        source_port INTEGER NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_client_captured_at ON client_snapshots(captured_at);
      CREATE INDEX IF NOT EXISTS idx_client_name ON client_snapshots(name);
      CREATE INDEX IF NOT EXISTS idx_client_user ON client_snapshots(user);
      CREATE INDEX IF NOT EXISTS idx_client_addr ON client_snapshots(addr);
      CREATE INDEX IF NOT EXISTS idx_client_idle ON client_snapshots(idle) WHERE idle > 300;
      CREATE INDEX IF NOT EXISTS idx_client_qbuf ON client_snapshots(qbuf) WHERE qbuf > 1000000;
      CREATE INDEX IF NOT EXISTS idx_client_omem ON client_snapshots(omem) WHERE omem > 10000000;
      CREATE INDEX IF NOT EXISTS idx_client_cmd ON client_snapshots(cmd);
      CREATE INDEX IF NOT EXISTS idx_client_captured_at_cmd ON client_snapshots(captured_at, cmd);
      CREATE INDEX IF NOT EXISTS idx_client_connection_id ON client_snapshots(connection_id);
      CREATE INDEX IF NOT EXISTS idx_client_connection_captured ON client_snapshots(connection_id, captured_at);

      -- One row per connection per fixed 5-minute bucket, folded from
      -- client_snapshots by the background rollup aggregator.
      CREATE TABLE IF NOT EXISTS client_analytics_rollups (
        connection_id TEXT NOT NULL,
        bucket_start INTEGER NOT NULL,
        first_captured_at INTEGER NOT NULL,
        last_captured_at INTEGER NOT NULL,
        batch_count INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        last_connections INTEGER NOT NULL,
        peak_connections INTEGER NOT NULL,
        peak_captured_at INTEGER NOT NULL,
        by_name TEXT NOT NULL,
        by_user TEXT NOT NULL,
        by_user_name TEXT NOT NULL,
        ips TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, bucket_start)
      );
      CREATE INDEX IF NOT EXISTS idx_client_rollups_bucket ON client_analytics_rollups(bucket_start);

      -- Anomaly Events Table
      CREATE TABLE IF NOT EXISTS anomaly_events (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        metric_type TEXT NOT NULL,
        anomaly_type TEXT NOT NULL,
        severity TEXT NOT NULL,
        value REAL NOT NULL,
        baseline REAL NOT NULL,
        std_dev REAL NOT NULL,
        z_score REAL NOT NULL,
        threshold REAL NOT NULL,
        message TEXT NOT NULL,
        correlation_id TEXT,
        related_metrics TEXT,
        replica_addr TEXT,
        node_addr TEXT,
        node TEXT,
        dedupe_key TEXT,
        commands TEXT,
        event_sequence INTEGER,
        kind TEXT,
        retry_trigger TEXT,
        fleet_episode_id TEXT,
        cluster_wide INTEGER,
        affected_connections INTEGER,
        scope_connections INTEGER,
        fleet_joined_late INTEGER,
        resolved INTEGER DEFAULT 0,
        resolved_at INTEGER,
        duration_ms INTEGER,
        source_host TEXT,
        source_port INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE INDEX IF NOT EXISTS idx_anomaly_events_timestamp ON anomaly_events(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_severity ON anomaly_events(severity, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_metric ON anomaly_events(metric_type, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_correlation ON anomaly_events(correlation_id);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_unresolved ON anomaly_events(resolved, timestamp DESC) WHERE resolved = 0;
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_connection_id ON anomaly_events(connection_id);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_created_at ON anomaly_events(created_at);

      -- Bulk-Delete Audit Table (one row per execute run of the SCANDEL-style tool)
      CREATE TABLE IF NOT EXISTS bulk_delete_audits (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL,
        match_pattern TEXT NOT NULL,
        type_filter TEXT,
        scope TEXT NOT NULL,
        matched INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        batches INTEGER NOT NULL DEFAULT 0,
        nodes INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        skipped_nodes TEXT,
        error TEXT,
        source_host TEXT,
        source_port INTEGER,
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE INDEX IF NOT EXISTS idx_bulk_delete_audits_connection ON bulk_delete_audits(connection_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_bulk_delete_audits_timestamp ON bulk_delete_audits(timestamp DESC);

      -- Correlated Anomaly Groups Table
      CREATE TABLE IF NOT EXISTS correlated_anomaly_groups (
        correlation_id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        pattern TEXT NOT NULL,
        severity TEXT NOT NULL,
        diagnosis TEXT NOT NULL,
        recommendations TEXT NOT NULL,
        anomaly_count INTEGER NOT NULL,
        metric_types TEXT NOT NULL,
        source_host TEXT,
        source_port INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        anomaly_ids TEXT,
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE TABLE IF NOT EXISTS incident_boundaries (
        scope_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        anomaly_id TEXT NOT NULL,
        PRIMARY KEY (scope_id, started_at, anomaly_id)
      );

      CREATE INDEX IF NOT EXISTS idx_incident_boundaries_started_at ON incident_boundaries(started_at);

      CREATE INDEX IF NOT EXISTS idx_correlated_groups_timestamp ON correlated_anomaly_groups(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_pattern ON correlated_anomaly_groups(pattern, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_severity ON correlated_anomaly_groups(severity, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_connection_id ON correlated_anomaly_groups(connection_id);

      CREATE TABLE IF NOT EXISTS key_pattern_snapshots (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        pattern TEXT NOT NULL,
        key_count INTEGER NOT NULL,
        sampled_key_count INTEGER NOT NULL,
        keys_with_ttl INTEGER NOT NULL,
        keys_expiring_soon INTEGER NOT NULL,
        total_memory_bytes INTEGER NOT NULL,
        avg_memory_bytes INTEGER NOT NULL,
        max_memory_bytes INTEGER NOT NULL,
        avg_access_frequency REAL,
        hot_key_count INTEGER,
        cold_key_count INTEGER,
        avg_idle_time_seconds REAL,
        stale_key_count INTEGER,
        avg_ttl_seconds INTEGER,
        min_ttl_seconds INTEGER,
        max_ttl_seconds INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        db INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE INDEX IF NOT EXISTS idx_kps_timestamp ON key_pattern_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_kps_pattern ON key_pattern_snapshots(pattern, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_kps_pattern_timestamp ON key_pattern_snapshots(pattern, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kps_connection_id ON key_pattern_snapshots(connection_id);

      CREATE TABLE IF NOT EXISTS hot_key_stats (
        id TEXT PRIMARY KEY,
        key_name TEXT NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        captured_at INTEGER NOT NULL,
        signal_type TEXT NOT NULL,
        freq_score INTEGER,
        idle_seconds INTEGER,
        memory_bytes INTEGER,
        cardinality INTEGER,
        key_type TEXT,
        ttl INTEGER,
        rank INTEGER NOT NULL,
        db INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_hks_connection_captured
        ON hot_key_stats(connection_id, captured_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hot_key_captured_at_global
        ON hot_key_stats(captured_at);

      CREATE TABLE IF NOT EXISTS app_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        audit_poll_interval_ms INTEGER NOT NULL DEFAULT 60000,
        client_analytics_poll_interval_ms INTEGER NOT NULL DEFAULT 60000,
        anomaly_poll_interval_ms INTEGER NOT NULL DEFAULT 1000,
        anomaly_cache_ttl_ms INTEGER NOT NULL DEFAULT 3600000,
        anomaly_prometheus_interval_ms INTEGER NOT NULL DEFAULT 30000,
        throughput_forecasting_enabled INTEGER NOT NULL DEFAULT 1,
        throughput_forecasting_default_rolling_window_ms INTEGER NOT NULL DEFAULT 21600000,
        throughput_forecasting_default_alert_threshold_ms INTEGER NOT NULL DEFAULT 7200000,
        inference_sla_config TEXT NOT NULL DEFAULT '{}',
        anomaly_detector_config TEXT NOT NULL DEFAULT '{}',
        local_retention_days INTEGER,
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE TABLE IF NOT EXISTS metric_forecast_settings (
        connection_id TEXT NOT NULL,
        metric_kind TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        ceiling REAL,
        rolling_window_ms INTEGER NOT NULL DEFAULT 21600000,
        alert_threshold_ms INTEGER NOT NULL DEFAULT 7200000,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, metric_kind)
      );

      CREATE TABLE IF NOT EXISTS scaling_readiness_scores (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        score INTEGER NOT NULL,
        band TEXT NOT NULL,
        binding_dimension TEXT,
        dimensions TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scaling_readiness_conn_ts
        ON scaling_readiness_scores(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_scaling_readiness_ts
        ON scaling_readiness_scores(timestamp);

      CREATE TABLE IF NOT EXISTS scaling_readiness_settings (
        connection_id TEXT PRIMARY KEY,
        alert_enabled INTEGER NOT NULL DEFAULT 1,
        alert_threshold INTEGER NOT NULL DEFAULT 40,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_cache_engines (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        scrape_url TEXT,
        scrape_auth_header TEXT,
        scrape_auth_encrypted INTEGER NOT NULL DEFAULT 0,
        otlp_engine_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_kv_cache_engines_conn ON kv_cache_engines(connection_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_kv_cache_engines_otlp ON kv_cache_engines(otlp_engine_id);

      CREATE TABLE IF NOT EXISTS kv_cache_engine_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        engine_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        requested_tokens REAL NOT NULL,
        hit_tokens REAL NOT NULL,
        lookup_tokens REAL NOT NULL,
        lookup_hits REAL NOT NULL,
        remote_read_bytes REAL NOT NULL,
        remote_write_bytes REAL NOT NULL,
        remote_read_requests REAL NOT NULL,
        remote_write_requests REAL NOT NULL,
        remote_ping_errors REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kv_cache_samples_conn_ts ON kv_cache_engine_samples(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kv_cache_samples_engine_ts ON kv_cache_engine_samples(engine_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kv_cache_samples_ts ON kv_cache_engine_samples(timestamp);

      CREATE TABLE IF NOT EXISTS kv_cache_footprint_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        detected INTEGER NOT NULL,
        layout TEXT,
        scanned_keys INTEGER NOT NULL,
        matched_keys INTEGER NOT NULL,
        sampled_keys INTEGER NOT NULL,
        scan_complete INTEGER NOT NULL,
        primaries_scanned INTEGER NOT NULL DEFAULT 1,
        primaries_total INTEGER,
        chunks_est REAL NOT NULL,
        bytes_est REAL,
        used_memory REAL NOT NULL,
        maxmemory REAL NOT NULL,
        maxmemory_policy TEXT NOT NULL,
        lmcache_memory_share REAL,
        no_ttl_ratio REAL,
        orphan_ratio REAL,
        evicted_keys_delta REAL,
        evicted_keys_interval_ms INTEGER,
        other_dbs TEXT NOT NULL,
        per_model TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kv_cache_footprint_conn_ts ON kv_cache_footprint_snapshots(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kv_cache_footprint_ts ON kv_cache_footprint_snapshots(timestamp);

      CREATE TABLE IF NOT EXISTS kv_cache_settings (
        connection_id TEXT PRIMARY KEY,
        hit_rate_alert_enabled INTEGER NOT NULL DEFAULT 1,
        hit_rate_threshold REAL NOT NULL DEFAULT 0.2,
        eviction_alert_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_explorer_namespaces (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        pattern TEXT NOT NULL,
        preset TEXT NOT NULL,
        custom_schema TEXT,
        oversize_threshold_bytes INTEGER NOT NULL DEFAULT 1048576,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_explorer_namespaces_conn
        ON session_explorer_namespaces(connection_id);

      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT,
        enabled INTEGER DEFAULT 1,
        events TEXT NOT NULL,
        headers TEXT DEFAULT '{}',
        retry_policy TEXT NOT NULL,
        delivery_config TEXT,
        alert_config TEXT,
        thresholds TEXT,
        payload_format TEXT DEFAULT 'generic',
        routing_key TEXT,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000),
        updated_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE INDEX IF NOT EXISTS idx_webhooks_connection_id ON webhooks(connection_id);

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        status_code INTEGER,
        response_body TEXT,
        attempts INTEGER DEFAULT 0,
        next_retry_at INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000),
        completed_at INTEGER,
        duration_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_id ON webhook_deliveries(webhook_id);
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_retry ON webhook_deliveries(next_retry_at) WHERE status = 'retrying';
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_connection_id ON webhook_deliveries(connection_id);
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created_at ON webhook_deliveries(created_at);

      CREATE TABLE IF NOT EXISTS slow_log_entries (${SLOW_LOG_ENTRIES_COLUMNS});
      ${SLOW_LOG_ENTRIES_INDEXES}

      -- Command Log Entries Table (Valkey-specific)
      CREATE TABLE IF NOT EXISTS command_log_entries (${COMMAND_LOG_ENTRIES_COLUMNS});
      ${COMMAND_LOG_ENTRIES_INDEXES}

      CREATE TABLE IF NOT EXISTS latency_snapshots (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        event_name TEXT NOT NULL,
        latest_event_timestamp INTEGER NOT NULL,
        max_latency INTEGER NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_latency_snap_timestamp ON latency_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_latency_snap_event_name ON latency_snapshots(event_name);
      CREATE INDEX IF NOT EXISTS idx_latency_snap_connection_id ON latency_snapshots(connection_id);

      CREATE TABLE IF NOT EXISTS latency_histograms (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        histogram_data TEXT NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_latency_hist_timestamp ON latency_histograms(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_latency_hist_connection_id ON latency_histograms(connection_id);

      CREATE TABLE IF NOT EXISTS memory_snapshots (${MEMORY_SNAPSHOTS_COLUMNS});
      ${MEMORY_SNAPSHOTS_INDEXES}

      CREATE TABLE IF NOT EXISTS command_stats_samples (${COMMAND_STATS_SAMPLES_COLUMNS});
      ${COMMAND_STATS_SAMPLES_INDEXES}

      CREATE TABLE IF NOT EXISTS latency_stats_samples (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        command TEXT NOT NULL,
        p50_us REAL NOT NULL DEFAULT 0,
        p99_us REAL NOT NULL DEFAULT 0,
        p999_us REAL NOT NULL DEFAULT 0,
        server_version TEXT NOT NULL DEFAULT '',
        captured_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_latstat_cmd_captured_at
        ON latency_stats_samples(connection_id, command, captured_at);
      CREATE INDEX IF NOT EXISTS idx_latstat_captured_at
        ON latency_stats_samples(connection_id, captured_at);
      CREATE INDEX IF NOT EXISTS idx_latstat_captured_at_global
        ON latency_stats_samples(captured_at);

      CREATE TABLE IF NOT EXISTS replication_divergence_windows (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        replica_addr TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        window_end INTEGER NOT NULL,
        gap_bytes REAL NOT NULL,
        bytes_per_sec REAL,
        seconds_behind REAL,
        replica_gap_bytes REAL,
        replica_view TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_repl_div_replica_end
        ON replication_divergence_windows(connection_id, replica_addr, window_end);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_repl_div_window
        ON replication_divergence_windows(connection_id, replica_addr, window_start, window_end);
      CREATE INDEX IF NOT EXISTS idx_repl_div_end
        ON replication_divergence_windows(window_end);

      CREATE TABLE IF NOT EXISTS ai_cache_samples (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        instance_field TEXT NOT NULL,
        instance_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        misses INTEGER NOT NULL DEFAULT 0,
        hit_rate REAL,
        cost_saved_micros INTEGER NOT NULL DEFAULT 0,
        evictions INTEGER NOT NULL DEFAULT 0,
        items INTEGER,
        index_bytes INTEGER,
        threshold REAL,
        extra TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_aicache_field_ts
        ON ai_cache_samples(connection_id, instance_field, timestamp);
      CREATE INDEX IF NOT EXISTS idx_aicache_ts
        ON ai_cache_samples(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_aicache_ts_global
        ON ai_cache_samples(timestamp);

      CREATE TABLE IF NOT EXISTS otel_spans (
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        name TEXT NOT NULL,
        scope_name TEXT NOT NULL DEFAULT '',
        service_name TEXT,
        kind INTEGER NOT NULL DEFAULT 0,
        start_time_unix_nano TEXT NOT NULL DEFAULT '0',
        end_time_unix_nano TEXT NOT NULL DEFAULT '0',
        start_time_ms INTEGER NOT NULL,
        duration_ns INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL DEFAULT 0,
        status_message TEXT,
        attributes TEXT NOT NULL DEFAULT '{}',
        ingested_at INTEGER NOT NULL,
        PRIMARY KEY (trace_id, span_id)
      );

      CREATE INDEX IF NOT EXISTS idx_otel_trace ON otel_spans(trace_id);
      CREATE INDEX IF NOT EXISTS idx_otel_start ON otel_spans(start_time_ms);
      CREATE INDEX IF NOT EXISTS idx_otel_ingested ON otel_spans(ingested_at);

      CREATE TABLE IF NOT EXISTS vector_index_snapshots (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        connection_id TEXT NOT NULL,
        index_name TEXT NOT NULL,
        num_docs INTEGER NOT NULL,
        num_records INTEGER NOT NULL DEFAULT 0,
        num_deleted_docs INTEGER NOT NULL DEFAULT 0,
        indexing_failures INTEGER NOT NULL DEFAULT 0,
        indexing_failures_delta INTEGER NOT NULL DEFAULT 0,
        percent_indexed REAL NOT NULL DEFAULT 0,
        indexing_state TEXT NOT NULL DEFAULT 'indexed',
        total_indexing_time INTEGER NOT NULL DEFAULT 0,
        memory_size_mb REAL NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_vis_timestamp ON vector_index_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_vis_connection_index ON vector_index_snapshots(connection_id, index_name);

      CREATE TABLE IF NOT EXISTS cve_advisories (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        dataset_version TEXT NOT NULL,
        refreshed_at INTEGER NOT NULL,
        advisories TEXT NOT NULL,
        snapshots TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cve_scan_results (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        dataset_version TEXT NOT NULL,
        scanned_at INTEGER NOT NULL,
        last_checked_at INTEGER NOT NULL,
        result TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cve_scan_connection
        ON cve_scan_results(connection_id, scanned_at DESC);

      CREATE TABLE IF NOT EXISTS cache_proposals (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        cache_name TEXT NOT NULL,
        cache_type TEXT NOT NULL CHECK (cache_type IN ('agent_cache','semantic_cache')),
        proposal_type TEXT NOT NULL,
        proposal_payload TEXT NOT NULL,
        reasoning TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','applied','failed','expired')),
        proposed_by TEXT,
        proposed_at INTEGER NOT NULL,
        reviewed_by TEXT,
        reviewed_at INTEGER,
        applied_at INTEGER,
        applied_result TEXT,
        expires_at INTEGER NOT NULL,
        CHECK (
          (cache_type = 'semantic_cache' AND proposal_type IN ('threshold_adjust','invalidate'))
          OR (cache_type = 'agent_cache' AND proposal_type IN ('tool_ttl_adjust','invalidate'))
        )
      );

      CREATE INDEX IF NOT EXISTS idx_cache_proposals_conn_status_proposed
        ON cache_proposals(connection_id, status, proposed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cache_proposals_pending_lookup
        ON cache_proposals(connection_id, cache_name, proposal_type)
        WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_cache_proposals_expires_at
        ON cache_proposals(expires_at)
        WHERE status = 'pending';
      -- Drop legacy indexes that did NOT COALESCE NULL category/tool_name.
      DROP INDEX IF EXISTS uniq_cache_proposals_pending_threshold;
      DROP INDEX IF EXISTS uniq_cache_proposals_pending_tool_ttl;
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_cache_proposals_pending_threshold_v2
        ON cache_proposals(
          connection_id,
          cache_name,
          COALESCE(json_extract(proposal_payload, '$.category'), '__betterdb_null__')
        )
        WHERE status = 'pending' AND proposal_type = 'threshold_adjust';
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_cache_proposals_pending_tool_ttl_v2
        ON cache_proposals(
          connection_id,
          cache_name,
          COALESCE(json_extract(proposal_payload, '$.tool_name'), '__betterdb_null__')
        )
        WHERE status = 'pending' AND proposal_type = 'tool_ttl_adjust';

      CREATE TABLE IF NOT EXISTS cache_proposal_audit (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL REFERENCES cache_proposals(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL CHECK (event_type IN ('proposed','approved','rejected','edited_and_approved','applied','failed','expired','outcome_evaluated')),
        event_payload TEXT,
        event_at INTEGER NOT NULL,
        actor TEXT,
        actor_source TEXT NOT NULL CHECK (actor_source IN ('ui','mcp','system'))
      );

      CREATE INDEX IF NOT EXISTS idx_cache_proposal_audit_proposal
        ON cache_proposal_audit(proposal_id, event_at DESC);

      CREATE TABLE IF NOT EXISTS memory_proposals (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        store_name TEXT NOT NULL,
        proposal_type TEXT NOT NULL CHECK (proposal_type = 'forget'),
        proposal_payload TEXT NOT NULL,
        reasoning TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending','approved','applying','applied','failed','rejected','expired')),
        proposed_by TEXT,
        proposed_at INTEGER NOT NULL,
        reviewed_by TEXT,
        reviewed_at INTEGER,
        applying_at INTEGER,
        applied_at INTEGER,
        applied_result TEXT,
        expires_at INTEGER NOT NULL,
        target_discriminator TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memory_proposals_conn_status_proposed
        ON memory_proposals(connection_id, status, proposed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_proposals_pending_lookup
        ON memory_proposals(connection_id, store_name)
        WHERE status = 'pending';


      CREATE TABLE IF NOT EXISTS memory_proposal_audit (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL REFERENCES memory_proposals(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL CHECK (event_type IN ('proposed','approved','rejected','edited_and_approved','applied','failed','expired','outcome_evaluated')),
        event_payload TEXT,
        event_at INTEGER NOT NULL,
        actor TEXT,
        actor_source TEXT NOT NULL CHECK (actor_source IN ('ui','mcp','system'))
      );

      CREATE INDEX IF NOT EXISTS idx_memory_proposal_audit_proposal
        ON memory_proposal_audit(proposal_id, event_at DESC);

      -- Monitor Capture Sessions Table
      CREATE TABLE IF NOT EXISTS capture_sessions (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','completed','truncated','failed','skipped')),
        source TEXT NOT NULL CHECK (source IN ('manual','trigger','schedule')),
        trigger_id TEXT,
        schedule_id TEXT,
        requested_by TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        byte_count INTEGER NOT NULL DEFAULT 0,
        line_count INTEGER NOT NULL DEFAULT 0,
        byte_cap INTEGER NOT NULL,
        line_cap INTEGER NOT NULL,
        termination_reason TEXT,
        target_node TEXT,
        node_segments TEXT,
        counter_snapshots TEXT,
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      );

      CREATE INDEX IF NOT EXISTS idx_capture_sessions_connection_id ON capture_sessions(connection_id);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_started_at ON capture_sessions(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_status ON capture_sessions(status, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_source ON capture_sessions(source, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_ended_at ON capture_sessions(ended_at);

      -- Monitor Capture Chunks Table (one row per batched MONITOR-line chunk; populated by CaptureWriter in a later PR)
      CREATE TABLE IF NOT EXISTS capture_chunks (
        session_id TEXT NOT NULL REFERENCES capture_sessions(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        bytes BLOB NOT NULL,
        line_count INTEGER NOT NULL,
        first_ts INTEGER NOT NULL,
        last_ts INTEGER NOT NULL,
        node_id TEXT,
        PRIMARY KEY(session_id, chunk_index)
      );

      CREATE INDEX IF NOT EXISTS idx_capture_chunks_session ON capture_chunks(session_id, chunk_index);
      CREATE INDEX IF NOT EXISTS idx_capture_chunks_last_ts ON capture_chunks(last_ts);

      -- Pro+ Capture Triggers Table (PR 15)
      CREATE TABLE IF NOT EXISTS capture_triggers (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        metric_type TEXT NOT NULL,
        anomaly_type TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT,
        status TEXT NOT NULL CHECK (status IN ('configured','queued','fired','skipped','expired','cancelled')),
        fired_at INTEGER,
        fired_session_id TEXT,
        skip_reason TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_capture_triggers_conn_status
        ON capture_triggers(connection_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_capture_triggers_dedup
        ON capture_triggers(connection_id, metric_type, anomaly_type, status);

      -- Pro+ Scheduled Captures Table (PR 19, cron column added in PR 20)
      CREATE TABLE IF NOT EXISTS scheduled_captures (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        interval_seconds INTEGER,
        cron_expression TEXT,
        duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
        status TEXT NOT NULL CHECK (status IN ('enabled','disabled')),
        created_at INTEGER NOT NULL,
        created_by TEXT,
        last_fired_at INTEGER,
        last_fired_session_id TEXT,
        last_skip_reason TEXT,
        CHECK (
          (interval_seconds IS NOT NULL AND cron_expression IS NULL)
          OR (interval_seconds IS NULL AND cron_expression IS NOT NULL)
        ),
        CHECK (interval_seconds IS NULL OR interval_seconds >= 10)
      );

      CREATE INDEX IF NOT EXISTS idx_scheduled_captures_conn_status
        ON scheduled_captures(connection_id, status);

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        invited_by TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_events (${ACTIVITY_EVENTS_COLUMNS});
      ${ACTIVITY_EVENTS_INDEXES}

      CREATE TABLE IF NOT EXISTS log_capture_gaps (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        log_type TEXT NOT NULL CHECK (log_type IN ('slowlog', 'commandlog-slow', 'commandlog-large-request', 'commandlog-large-reply')),
        first_missing_id INTEGER NOT NULL,
        last_missing_id INTEGER NOT NULL,
        missing_count INTEGER NOT NULL,
        cause TEXT NOT NULL CHECK (cause IN ('server_evicted', 'fetch_limit', 'monitor_offline')),
        captured_count INTEGER NOT NULL,
        previous_poll_at INTEGER,
        detected_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_log_capture_gaps_conn_detected
        ON log_capture_gaps(connection_id, detected_at);
      CREATE INDEX IF NOT EXISTS idx_log_capture_gaps_detected
        ON log_capture_gaps(detected_at);

      ${PLACEMENT_ACTIONS_DDL}

      ${ACTIONS_DDL}

      ${SCALE_RECOMMENDATION_DDL}
      CREATE TABLE IF NOT EXISTS cluster_node_load_commit_sequence (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_key INTEGER NOT NULL
      );
      INSERT INTO cluster_node_load_commit_sequence (id, last_key)
      SELECT 1, (SELECT COALESCE(MAX(commit_key), 0) FROM cluster_node_load_commits)
      WHERE NOT EXISTS (SELECT 1 FROM cluster_node_load_commit_sequence WHERE id = 1);
    `);

    for (const [table, added] of [
      ['action_modes', ACTION_MODES_ADDED_COLUMNS],
      ['actions', ACTIONS_ADDED_COLUMNS],
    ] as const) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      for (const [column, type] of added) {
        if (!cols.some((c) => c.name === column)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
      }
    }

    const scaleRecommendationCols = this.db
      .prepare('PRAGMA table_info(scale_recommendations)')
      .all() as { name: string }[];
    for (const [column, type] of SCALE_RECOMMENDATION_ADDED_COLUMNS) {
      if (!scaleRecommendationCols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE scale_recommendations ADD COLUMN ${column} ${type}`);
      }
    }
    this.db.exec(SCALE_RECOMMENDATION_INDEX_DDL);
    const loadSampleCols = this.db
      .prepare('PRAGMA table_info(cluster_node_load_samples)')
      .all() as { name: string }[];
    for (const [column, type] of LOAD_SAMPLE_ADDED_COLUMNS) {
      if (!loadSampleCols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE cluster_node_load_samples ADD COLUMN ${column} ${type}`);
      }
    }

    const placementStepCols = this.db.prepare('PRAGMA table_info(placement_steps)').all() as {
      name: string;
    }[];
    if (!placementStepCols.some((c) => c.name === 'claim_order')) {
      this.db.exec('ALTER TABLE placement_steps ADD COLUMN claim_order INTEGER');
    }
    if (!placementStepCols.some((c) => c.name === 'cancel_maybe_sent_at')) {
      this.db.exec('ALTER TABLE placement_steps ADD COLUMN cancel_maybe_sent_at INTEGER');
    }
    const placementActionCols = this.db.prepare('PRAGMA table_info(placement_actions)').all() as {
      name: string;
    }[];
    if (!placementActionCols.some((c) => c.name === 'proposed_by')) {
      this.db.exec('ALTER TABLE placement_actions ADD COLUMN proposed_by TEXT');
    }

    // Idempotent migration for deployments that ran the PR 19 schema before
    // cron support landed.
    const scheduledCols = this.db.prepare('PRAGMA table_info(scheduled_captures)').all() as {
      name: string;
    }[];
    if (!scheduledCols.some((c) => c.name === 'cron_expression')) {
      this.db.exec('ALTER TABLE scheduled_captures ADD COLUMN cron_expression TEXT');
    }

    // Idempotent migration for existing deployments without ops/CPU columns
    const addColumnIfMissing = (
      table: string,
      column: string,
      type: string,
      defaultVal: string,
    ) => {
      try {
        this.db!.exec(
          `ALTER TABLE ${table} ADD COLUMN ${column} ${type} NOT NULL DEFAULT ${defaultVal}`,
        );
      } catch {
        // Column already exists — ignore
      }
    };
    addColumnIfMissing('memory_snapshots', 'ops_per_sec', 'INTEGER', '0');
    addColumnIfMissing('memory_snapshots', 'cpu_sys', 'REAL', '0');
    addColumnIfMissing('memory_snapshots', 'cpu_user', 'REAL', '0');
    addColumnIfMissing('memory_snapshots', 'io_threaded_reads', 'INTEGER', '0');
    addColumnIfMissing('memory_snapshots', 'io_threaded_writes', 'INTEGER', '0');
    addColumnIfMissing('vector_index_snapshots', 'num_records', 'INTEGER', '0');
    addColumnIfMissing('vector_index_snapshots', 'num_deleted_docs', 'INTEGER', '0');
    addColumnIfMissing('vector_index_snapshots', 'indexing_failures', 'INTEGER', '0');
    addColumnIfMissing('vector_index_snapshots', 'indexing_failures_delta', 'INTEGER', '0');
    addColumnIfMissing('vector_index_snapshots', 'percent_indexed', 'REAL', '0');
    addColumnIfMissing('vector_index_snapshots', 'indexing_state', 'TEXT', "'indexed'");
    addColumnIfMissing('vector_index_snapshots', 'total_indexing_time', 'INTEGER', '0');
    addColumnIfMissing('command_stats_samples', 'calls_total', 'INTEGER', '0');
    addColumnIfMissing('command_stats_samples', 'usec_total', 'INTEGER', '0');
    addColumnIfMissing('command_stats_samples', 'usec_per_call', 'REAL', '0');
    addColumnIfMissing('command_stats_samples', 'rejected_calls', 'INTEGER', '0');
    addColumnIfMissing('command_stats_samples', 'failed_calls', 'INTEGER', '0');
    rebuildWithNullableColumns(
      this.db,
      'memory_snapshots',
      MEMORY_SNAPSHOTS_COLUMNS,
      MEMORY_SNAPSHOTS_INDEXES,
      MEMORY_SNAPSHOTS_NULLABLE,
    );
    const memorySnapshotColumns = new Set(
      (this.db.prepare('PRAGMA table_info(memory_snapshots)').all() as { name: string }[]).map(
        (col) => col.name,
      ),
    );
    for (const name of ['connected_clients', 'maxclients', 'total_keys']) {
      if (!memorySnapshotColumns.has(name)) {
        this.db.exec(`ALTER TABLE memory_snapshots ADD COLUMN ${name} INTEGER`);
      }
    }
    rebuildWithNullableColumns(
      this.db,
      'command_stats_samples',
      COMMAND_STATS_SAMPLES_COLUMNS,
      COMMAND_STATS_SAMPLES_INDEXES,
      COMMAND_STATS_SAMPLES_NULLABLE,
    );
    addCaptureSessionsTargetNodeColumn(this.db!);
    addCaptureSessionsCounterSnapshotsColumn(this.db!);
    addMemoryProposalIntegrityColumns(this.db!);
    addKvCacheCoverageColumns(this.db!);
    addDivergenceReplicaViewColumns(this.db!);

    // Agent Tokens Table (cloud-only, but created in all environments for interface compliance)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'agent',
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        last_used_at INTEGER,
        user_id TEXT
      )
    `);

    const atCols = this.db.prepare('PRAGMA table_info(agent_tokens)').all() as { name: string }[];
    const hasType = atCols.some((c) => {
      return c.name === 'type';
    });
    if (hasType === false) {
      this.db.exec("ALTER TABLE agent_tokens ADD COLUMN type TEXT NOT NULL DEFAULT 'agent'");
    }
    const hasUserId = atCols.some((c) => {
      return c.name === 'user_id';
    });
    if (hasUserId === false) {
      this.db.exec('ALTER TABLE agent_tokens ADD COLUMN user_id TEXT');
    }
  }

  async saveBulkDeleteAudit(record: StoredBulkDeleteAudit): Promise<string> {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.db.prepare(`
      INSERT INTO bulk_delete_audits (
        id, connection_id, timestamp, completed_at, status,
        match_pattern, type_filter, scope,
        matched, deleted, batches, nodes, truncated, skipped_nodes,
        error, source_host, source_port
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        completed_at = excluded.completed_at,
        status = excluded.status,
        matched = excluded.matched,
        deleted = excluded.deleted,
        batches = excluded.batches,
        nodes = excluded.nodes,
        truncated = excluded.truncated,
        skipped_nodes = excluded.skipped_nodes,
        error = excluded.error
    `);

    stmt.run(
      record.id,
      record.connectionId,
      record.timestamp,
      record.completedAt ?? null,
      record.status,
      record.match,
      record.type ?? null,
      record.scope,
      record.matched,
      record.deleted,
      record.batches,
      record.nodes,
      record.truncated ? 1 : 0,
      record.skippedNodes && record.skippedNodes.length
        ? JSON.stringify(record.skippedNodes)
        : null,
      record.error ?? null,
      record.sourceHost ?? null,
      record.sourcePort ?? null,
    );

    return record.id;
  }

  async markInterruptedBulkDeleteRuns(error: string, completedAt: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db
      .prepare(
        `UPDATE bulk_delete_audits
         SET status = 'failed', error = ?, completed_at = ?
         WHERE status = 'running'`,
      )
      .run(error, completedAt);
    return result.changes;
  }

  async getBulkDeleteAudits(
    options: BulkDeleteAuditQueryOptions = {},
  ): Promise<StoredBulkDeleteAudit[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;

    const rows = this.db
      .prepare(`SELECT * FROM bulk_delete_audits ${where} ORDER BY timestamp DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: row.id as string,
      connectionId: row.connection_id as string,
      timestamp: row.timestamp as number,
      completedAt: (row.completed_at as number | null) ?? null,
      status: row.status as StoredBulkDeleteAudit['status'],
      match: row.match_pattern as string,
      type: (row.type_filter as string | null) ?? null,
      scope: row.scope as StoredBulkDeleteAudit['scope'],
      matched: row.matched as number,
      deleted: row.deleted as number,
      batches: row.batches as number,
      nodes: row.nodes as number,
      truncated: Boolean(row.truncated),
      skippedNodes: row.skipped_nodes ? (JSON.parse(row.skipped_nodes as string) as string[]) : [],
      error: (row.error as string | null) ?? null,
      sourceHost: (row.source_host as string | null) ?? null,
      sourcePort: (row.source_port as number | null) ?? null,
    }));
  }

  async saveAnomalyEventIfNoneOpen(
    event: StoredAnomalyEvent,
    connectionId: string,
  ): Promise<boolean> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    return db.transaction((): boolean => {
      const open = db
        .prepare(
          'SELECT 1 FROM anomaly_events WHERE connection_id = ? AND dedupe_key = ? AND resolved = 0 LIMIT 1',
        )
        .get(connectionId, event.dedupeKey ?? null);
      if (open) return false;
      this.writeAnomalyEvent(db, event, connectionId);
      return true;
    })();
  }

  async saveAnomalyEvent(event: StoredAnomalyEvent, connectionId: string): Promise<string> {
    if (!this.db) throw new Error('Database not initialized');
    this.writeAnomalyEvent(this.db, event, connectionId);
    return event.id;
  }

  private writeAnomalyEvent(
    db: Database.Database,
    event: StoredAnomalyEvent,
    connectionId: string,
  ): void {
    const stmt = db.prepare(`
      INSERT INTO anomaly_events (
        id, timestamp, metric_type, anomaly_type, severity,
        value, baseline, std_dev, z_score, threshold,
        message, correlation_id, related_metrics, replica_addr, node_addr, node, dedupe_key, commands, event_sequence,
        kind, retry_trigger, fleet_episode_id, cluster_wide, affected_connections, scope_connections, fleet_joined_late,
        resolved, resolved_at, duration_ms,
        source_host, source_port, connection_id, scope_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        correlation_id = COALESCE(excluded.correlation_id, anomaly_events.correlation_id),
        related_metrics = COALESCE(excluded.related_metrics, anomaly_events.related_metrics),
        message = COALESCE(excluded.message, anomaly_events.message),
        scope_id = COALESCE(anomaly_events.scope_id, excluded.scope_id),
        replica_addr = COALESCE(excluded.replica_addr, anomaly_events.replica_addr),
        node_addr = COALESCE(excluded.node_addr, anomaly_events.node_addr),
        node = COALESCE(anomaly_events.node, excluded.node),
        dedupe_key = COALESCE(excluded.dedupe_key, anomaly_events.dedupe_key),
        commands = COALESCE(anomaly_events.commands, excluded.commands),
        event_sequence = COALESCE(anomaly_events.event_sequence, excluded.event_sequence),
        kind = COALESCE(anomaly_events.kind, excluded.kind),
        retry_trigger = COALESCE(anomaly_events.retry_trigger, excluded.retry_trigger),
        fleet_episode_id = COALESCE(anomaly_events.fleet_episode_id, excluded.fleet_episode_id),
        cluster_wide = COALESCE(excluded.cluster_wide, anomaly_events.cluster_wide),
        affected_connections = COALESCE(excluded.affected_connections, anomaly_events.affected_connections),
        scope_connections = COALESCE(excluded.scope_connections, anomaly_events.scope_connections),
        fleet_joined_late = COALESCE(anomaly_events.fleet_joined_late, excluded.fleet_joined_late),
        resolved = MAX(anomaly_events.resolved, excluded.resolved),
        resolved_at = COALESCE(anomaly_events.resolved_at, excluded.resolved_at),
        duration_ms = COALESCE(anomaly_events.duration_ms, excluded.duration_ms)
    `);

    stmt.run(
      event.id,
      event.timestamp,
      event.metricType,
      event.anomalyType,
      event.severity,
      event.value,
      event.baseline,
      event.stdDev,
      event.zScore,
      event.threshold,
      event.message,
      event.correlationId || null,
      event.relatedMetrics ? JSON.stringify(event.relatedMetrics) : null,
      event.replicaAddr ?? null,
      event.nodeAddr ?? null,
      event.node ? JSON.stringify(event.node) : null,
      event.dedupeKey ?? null,
      event.commands ? JSON.stringify(event.commands) : null,
      event.eventSequence ?? null,
      event.kind ?? null,
      event.retryTrigger ?? null,
      event.fleetEpisodeId ?? null,
      event.clusterWide === undefined ? null : event.clusterWide ? 1 : 0,
      event.affectedConnections ?? null,
      event.scopeConnections ?? null,
      event.fleetJoinedLate === undefined ? null : event.fleetJoinedLate ? 1 : 0,
      event.resolved ? 1 : 0,
      event.resolvedAt || null,
      event.durationMs || null,
      event.sourceHost || null,
      event.sourcePort || null,
      connectionId,
      event.scopeId ?? null,
      Date.now(),
    );
  }

  async saveAnomalyEvents(events: StoredAnomalyEvent[], connectionId: string): Promise<number> {
    if (!this.db || events.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO anomaly_events (
        id, timestamp, metric_type, anomaly_type, severity,
        value, baseline, std_dev, z_score, threshold,
        message, correlation_id, related_metrics, replica_addr, node_addr, node, dedupe_key, commands, event_sequence,
        kind, retry_trigger, fleet_episode_id, cluster_wide, affected_connections, scope_connections, fleet_joined_late,
        resolved, resolved_at, duration_ms,
        source_host, source_port, connection_id, scope_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        correlation_id = COALESCE(excluded.correlation_id, anomaly_events.correlation_id),
        related_metrics = COALESCE(excluded.related_metrics, anomaly_events.related_metrics),
        message = COALESCE(excluded.message, anomaly_events.message),
        scope_id = COALESCE(anomaly_events.scope_id, excluded.scope_id),
        replica_addr = COALESCE(excluded.replica_addr, anomaly_events.replica_addr),
        node_addr = COALESCE(excluded.node_addr, anomaly_events.node_addr),
        node = COALESCE(anomaly_events.node, excluded.node),
        dedupe_key = COALESCE(excluded.dedupe_key, anomaly_events.dedupe_key),
        commands = COALESCE(anomaly_events.commands, excluded.commands),
        event_sequence = COALESCE(anomaly_events.event_sequence, excluded.event_sequence),
        kind = COALESCE(anomaly_events.kind, excluded.kind),
        retry_trigger = COALESCE(anomaly_events.retry_trigger, excluded.retry_trigger),
        fleet_episode_id = COALESCE(anomaly_events.fleet_episode_id, excluded.fleet_episode_id),
        cluster_wide = COALESCE(excluded.cluster_wide, anomaly_events.cluster_wide),
        affected_connections = COALESCE(excluded.affected_connections, anomaly_events.affected_connections),
        scope_connections = COALESCE(excluded.scope_connections, anomaly_events.scope_connections),
        fleet_joined_late = COALESCE(anomaly_events.fleet_joined_late, excluded.fleet_joined_late),
        resolved = MAX(anomaly_events.resolved, excluded.resolved),
        resolved_at = COALESCE(anomaly_events.resolved_at, excluded.resolved_at),
        duration_ms = COALESCE(anomaly_events.duration_ms, excluded.duration_ms)
    `);

    const insertMany = this.db.transaction((events: StoredAnomalyEvent[], connId: string) => {
      for (const event of events) {
        stmt.run(
          event.id,
          event.timestamp,
          event.metricType,
          event.anomalyType,
          event.severity,
          event.value,
          event.baseline,
          event.stdDev,
          event.zScore,
          event.threshold,
          event.message,
          event.correlationId || null,
          event.relatedMetrics ? JSON.stringify(event.relatedMetrics) : null,
          event.replicaAddr ?? null,
          event.nodeAddr ?? null,
          event.node ? JSON.stringify(event.node) : null,
          event.dedupeKey ?? null,
          event.commands ? JSON.stringify(event.commands) : null,
          event.eventSequence ?? null,
          event.kind ?? null,
          event.retryTrigger ?? null,
          event.fleetEpisodeId ?? null,
          event.clusterWide === undefined ? null : event.clusterWide ? 1 : 0,
          event.affectedConnections ?? null,
          event.scopeConnections ?? null,
          event.fleetJoinedLate === undefined ? null : event.fleetJoinedLate ? 1 : 0,
          event.resolved ? 1 : 0,
          event.resolvedAt || null,
          event.durationMs || null,
          event.sourceHost || null,
          event.sourcePort || null,
          connId,
          event.scopeId ?? null,
          Date.now(),
        );
      }
    });

    insertMany(events, connectionId);
    return events.length;
  }

  async getAnomalyEvents(options: AnomalyQueryOptions = {}): Promise<StoredAnomalyEvent[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId && options.aboutNode?.connectionIds.length) {
      const siblings = options.aboutNode.connectionIds.map(() => '?').join(', ');
      conditions.push(
        `(connection_id = ? OR (connection_id IN (${siblings}) AND CASE WHEN json_valid(node) THEN json_type(node, '$.address') = 'text' AND json_extract(node, '$.nodeId') = ? END))`,
      );
      params.push(options.connectionId, ...options.aboutNode.connectionIds, options.aboutNode.nodeId);
    } else if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }
    if (options.savedAfter !== undefined) {
      // The column default, and rows written before created_at was stored
      // explicitly, are truncated to the start of the second. A cursor inside
      // that second still has to see a row inserted later in it.
      conditions.push('created_at >= ?');
      params.push(Math.floor(options.savedAfter / 1000) * 1000);
    }
    if (options.severity) {
      conditions.push('severity = ?');
      params.push(options.severity);
    }
    if (options.metricType) {
      conditions.push('metric_type = ?');
      params.push(options.metricType);
    }
    if (options.resolved !== undefined) {
      conditions.push('resolved = ?');
      params.push(options.resolved ? 1 : 0);
    }
    if (options.scope) {
      conditions.push(this.scopeCondition(options.scope));
      params.push(options.scope.id, ...options.scope.connectionIds);
    }
    if (options.nodeAddr) {
      conditions.push('node_addr = ?');
      params.push(options.nodeAddr);
    } else if (options.nodeAddr !== undefined) {
      conditions.push("(node_addr IS NULL OR node_addr = '')");
    }
    if (options.commands?.length) {
      conditions.push('commands = ?');
      params.push(JSON.stringify(options.commands));
    } else if (options.commands !== undefined) {
      conditions.push("(commands IS NULL OR commands = '[]')");
    }
    if (options.dedupeKeys) {
      conditions.push(`dedupe_key IN (${options.dedupeKeys.map(() => '?').join(', ')})`);
      params.push(...options.dedupeKeys);
    }
    if (options.excludeFleetMembers) {
      conditions.push('fleet_episode_id IS NULL');
    }
    if (options.fleetEpisodeId) {
      conditions.push('(id = ? OR fleet_episode_id = ?)');
      params.push(options.fleetEpisodeId, options.fleetEpisodeId);
    }
    const direction = options.order === 'asc' ? 'ASC' : 'DESC';
    if (options.after) {
      const past = direction === 'ASC' ? '>' : '<';
      conditions.push(`(timestamp ${past} ? OR (timestamp = ? AND id ${past} ?))`);
      params.push(options.after.timestamp, options.after.timestamp, options.after.id);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT * FROM anomaly_events
      ${whereClause}
      ORDER BY timestamp ${direction}, id ${direction}
      LIMIT ? OFFSET ?
    `;

    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => this.mappers.mapAnomalyEventRow(row));
  }

  async getAnomalyStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AnomalyStats> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: (number | string)[] = [];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }
    if (startTime) {
      conditions.push('timestamp >= ?');
      params.push(startTime);
    }
    if (endTime) {
      conditions.push('timestamp <= ?');
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalResult = this.db
      .prepare(`SELECT COUNT(*) as count FROM anomaly_events ${whereClause}`)
      .get(...params) as { count: number };

    const severityResult = this.db
      .prepare(
        `SELECT severity, COUNT(*) as count FROM anomaly_events ${whereClause} GROUP BY severity`,
      )
      .all(...params) as Array<{ severity: string; count: number }>;

    const metricResult = this.db
      .prepare(
        `SELECT metric_type, COUNT(*) as count FROM anomaly_events ${whereClause} GROUP BY metric_type`,
      )
      .all(...params) as Array<{ metric_type: string; count: number }>;

    const unresolvedResult = this.db
      .prepare(
        `SELECT COUNT(*) as count FROM anomaly_events ${whereClause ? whereClause + ' AND' : 'WHERE'} resolved = 0`,
      )
      .get(...params) as { count: number };

    const bySeverity: Record<string, number> = {};
    for (const row of severityResult) {
      bySeverity[row.severity] = row.count;
    }

    const byMetric: Record<string, number> = {};
    for (const row of metricResult) {
      byMetric[row.metric_type] = row.count;
    }

    return {
      totalEvents: totalResult.count,
      bySeverity,
      byMetric,
      byPattern: {},
      unresolvedCount: unresolvedResult.count,
    };
  }

  async resolveAnomaly(id: string, resolvedAt: number): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.db.prepare(`
      UPDATE anomaly_events
      SET resolved = 1, resolved_at = ?, duration_ms = ? - timestamp
      WHERE id = ? AND resolved = 0
    `);

    const result = stmt.run(resolvedAt, resolvedAt, id);
    if (result.changes > 0) return true;
    // No row updated — distinguish an already-resolved anomaly (idempotent success)
    // from a non-existent one, so group resolution isn't failed by an already-closed member.
    const existing = this.db.prepare('SELECT 1 FROM anomaly_events WHERE id = ?').get(id);
    return existing !== undefined;
  }
  async resolveOpenAnomaly(id: string, resolvedAt: number): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');

    const result = this.db
      .prepare(
        `UPDATE anomaly_events
         SET resolved = 1, resolved_at = ?, duration_ms = ? - timestamp
         WHERE id = ? AND resolved = 0`,
      )
      .run(resolvedAt, resolvedAt, id);
    return result.changes > 0;
  }


  async pruneOldAnomalyEvents(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(this.db, 'anomaly_events', 'timestamp < ? AND connection_id = ?', [
        cutoffTimestamp,
        connectionId,
      ]);
    }

    return chunkedSqliteDelete(this.db, 'anomaly_events', 'timestamp < ?', [cutoffTimestamp]);
  }

  async saveCorrelatedGroup(group: StoredCorrelatedGroup, connectionId: string): Promise<string> {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.db.prepare(`
      INSERT INTO correlated_anomaly_groups (
        correlation_id, timestamp, pattern, severity,
        diagnosis, recommendations, anomaly_count, metric_types,
        source_host, source_port, connection_id, anomaly_ids, scope_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(correlation_id) DO UPDATE SET
        diagnosis = excluded.diagnosis,
        recommendations = excluded.recommendations,
        anomaly_count = excluded.anomaly_count,
        anomaly_ids = COALESCE(excluded.anomaly_ids, correlated_anomaly_groups.anomaly_ids),
        scope_id = COALESCE(correlated_anomaly_groups.scope_id, excluded.scope_id)
    `);

    stmt.run(
      group.correlationId,
      group.timestamp,
      group.pattern,
      group.severity,
      group.diagnosis,
      JSON.stringify(group.recommendations),
      group.anomalyCount,
      JSON.stringify(group.metricTypes),
      group.sourceHost || null,
      group.sourcePort || null,
      connectionId,
      group.anomalyIds ? JSON.stringify(group.anomalyIds) : null,
      group.scopeId ?? null,
    );

    return group.correlationId;
  }

  async getCorrelatedGroups(
    options: CorrelatedGroupQueryOptions = {},
  ): Promise<StoredCorrelatedGroup[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }
    if (options.severity) {
      conditions.push('severity = ?');
      params.push(options.severity);
    }
    if (options.pattern) {
      conditions.push('pattern = ?');
      params.push(options.pattern);
    }
    if (options.scope) {
      conditions.push(this.scopeCondition(options.scope));
      params.push(options.scope.id, ...options.scope.connectionIds);
    }
    if (options.patterns) {
      conditions.push(
        options.patterns.length > 0
          ? `pattern IN (${options.patterns.map(() => '?').join(', ')})`
          : '1 = 0',
      );
      params.push(...options.patterns);
    }
    if (options.involvingConnectionId) {
      conditions.push(`(connection_id = ? OR EXISTS (
        SELECT 1 FROM anomaly_events member
        WHERE member.correlation_id = correlated_anomaly_groups.correlation_id
          AND member.connection_id = ?
      ))`);
      params.push(options.involvingConnectionId, options.involvingConnectionId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;

    const query = `
      SELECT * FROM correlated_anomaly_groups
      ${whereClause}
      ORDER BY timestamp DESC, correlation_id DESC
      LIMIT ? OFFSET ?
    `;

    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => this.mappers.mapCorrelatedGroupRow(row));
  }

  private scopeCondition(scope: AnomalyScopeFilter): string {
    const members = scope.connectionIds.map(() => '?').join(', ');
    return members ? `(scope_id = ? OR connection_id IN (${members}))` : 'scope_id = ?';
  }

  async getCorrelatedGroupMembers(
    correlationIds: string[],
    anomalyIds: string[],
    maxPerGroup: number,
    maxRows: number,
  ): Promise<StoredAnomalyEvent[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (correlationIds.length === 0 && anomalyIds.length === 0) return [];

    const placeholders = (values: string[]) => values.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY COALESCE(correlation_id, id) ORDER BY timestamp DESC, id DESC
          ) AS group_rank
          FROM anomaly_events
          WHERE correlation_id IN (${placeholders(correlationIds)})
            OR id IN (${placeholders(anomalyIds)})
        )
        WHERE group_rank <= ?
        ORDER BY timestamp DESC, id DESC
        LIMIT ?`,
      )
      .all(...correlationIds, ...anomalyIds, maxPerGroup, maxRows) as any[];

    return rows.map((row) => this.mappers.mapAnomalyEventRow(row)).reverse();
  }

  async saveIncidentBoundaries(boundaries: StoredIncidentBoundary[]): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    if (boundaries.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO incident_boundaries (scope_id, started_at, anomaly_id)
      VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING
    `);
    const insertMany = this.db.transaction((rows: StoredIncidentBoundary[]) =>
      rows.reduce(
        (saved, row) => saved + stmt.run(row.scopeId, row.startedAt, row.anomalyId).changes,
        0,
      ),
    );
    return insertMany(boundaries);
  }

  async getIncidentBoundaries(query: IncidentBoundaryQuery): Promise<StoredIncidentBoundary[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (query.scopeIds?.length === 0) return [];

    const scopes = query.scopeIds?.map(() => '?').join(', ');
    const inScope = scopes ? `scope_id IN (${scopes}) AND ` : '';
    const inWindow = query.endTime ? 'AND started_at <= ?' : '';
    const rows = this.db
      .prepare(
        `SELECT boundary.scope_id, boundary.started_at, boundary.anomaly_id,
                e.metric_type, e.connection_id
         FROM (
           SELECT scope_id, started_at, anomaly_id FROM incident_boundaries
           WHERE ${inScope}started_at >= ? ${inWindow}
           UNION ALL
           SELECT b.scope_id, b.started_at, b.anomaly_id
           FROM incident_boundaries b
           JOIN (
             SELECT scope_id, MAX(started_at) AS started_at FROM incident_boundaries
             WHERE ${inScope}started_at < ?
             GROUP BY scope_id
           ) latest ON b.scope_id = latest.scope_id AND b.started_at = latest.started_at
         ) boundary
         LEFT JOIN anomaly_events e ON e.id = boundary.anomaly_id
         ORDER BY boundary.started_at ASC, boundary.anomaly_id ASC`,
      )
      .all(
        ...(query.scopeIds ?? []),
        query.startTime,
        ...(query.endTime ? [query.endTime] : []),
        ...(query.scopeIds ?? []),
        query.startTime,
      ) as IncidentBoundaryRow[];
    return rows.map(toIncidentBoundary);
  }

  async pruneOldIncidentBoundaries(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return chunkedSqliteDelete(this.db, 'incident_boundaries', 'started_at < ?', [cutoffTimestamp]);
  }

  async pruneOldCorrelatedGroups(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'correlated_anomaly_groups',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'correlated_anomaly_groups', 'timestamp < ?', [
      cutoffTimestamp,
    ]);
  }

  async saveKeyPatternSnapshots(
    snapshots: KeyPatternSnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || snapshots.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO key_pattern_snapshots (
        id, timestamp, pattern, key_count, sampled_key_count,
        keys_with_ttl, keys_expiring_soon, total_memory_bytes,
        avg_memory_bytes, max_memory_bytes, avg_access_frequency,
        hot_key_count, cold_key_count, avg_idle_time_seconds,
        stale_key_count, avg_ttl_seconds, min_ttl_seconds, max_ttl_seconds, connection_id, db
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMany = this.db.transaction((snapshots: KeyPatternSnapshot[], connId: string) => {
      for (const snapshot of snapshots) {
        stmt.run(
          snapshot.id,
          snapshot.timestamp,
          snapshot.pattern,
          snapshot.keyCount,
          snapshot.sampledKeyCount,
          snapshot.keysWithTtl,
          snapshot.keysExpiringSoon,
          snapshot.totalMemoryBytes,
          snapshot.avgMemoryBytes,
          snapshot.maxMemoryBytes,
          snapshot.avgAccessFrequency ?? null,
          snapshot.hotKeyCount ?? null,
          snapshot.coldKeyCount ?? null,
          snapshot.avgIdleTimeSeconds ?? null,
          snapshot.staleKeyCount ?? null,
          snapshot.avgTtlSeconds ?? null,
          snapshot.minTtlSeconds ?? null,
          snapshot.maxTtlSeconds ?? null,
          connId,
          snapshot.db ?? 0,
        );
      }
    });

    insertMany(snapshots, connectionId);
    return snapshots.length;
  }

  async getKeyPatternSnapshots(
    options: KeyPatternQueryOptions = {},
  ): Promise<KeyPatternSnapshot[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }
    if (options.pattern) {
      conditions.push('pattern = ?');
      params.push(options.pattern);
    }
    if (options.db !== undefined) {
      conditions.push('db = ?');
      params.push(options.db);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    if (options.db !== undefined) {
      const query = `
        SELECT * FROM key_pattern_snapshots
        ${whereClause}
        ORDER BY timestamp DESC, db ASC, pattern ASC
        LIMIT ? OFFSET ?
      `;
      const rows = this.db.prepare(query).all(...params, limit, offset) as any[];
      return rows.map((row) => this.mappers.mapKeyPatternSnapshotRow(row));
    }

    // Without a db filter the limit applies PER logical database, not
    // globally: rows sort db0-first within a collection, so a global limit
    // would let a pattern-heavy db0 fill the page and hide later databases
    // from the all-databases view. One small LIMITed query per populated
    // database (each an early-terminating scan of the (connection_id, db,
    // timestamp) index) rather than a ROW_NUMBER() window, which would have
    // to number and sort the connection's full snapshot history on every
    // request — including the web's 60s patterns poll.
    //
    // The database list itself is enumerated with a loose index scan (one
    // MIN(db) index seek per populated database via the recursive CTE):
    // neither SQLite nor Postgres skip-scans DISTINCT over an index prefix,
    // so a plain SELECT DISTINCT db would still walk every index entry for
    // the connection — O(history) on every request.
    const dbRows = this.db
      .prepare(populatedDbsCte(whereClause))
      .all(...params, ...params) as Array<{ db: number | null }>;

    const perDbQuery = `
      SELECT * FROM key_pattern_snapshots
      ${whereClause ? `${whereClause} AND` : 'WHERE'} db = ?
      ORDER BY timestamp DESC, pattern ASC
      LIMIT ?
    `;
    const rows: any[] = [];
    for (const { db: dbValue } of dbRows) {
      rows.push(...(this.db.prepare(perDbQuery).all(...params, dbValue ?? 0, limit) as any[]));
    }
    rows.sort(
      (a, b) =>
        b.timestamp - a.timestamp ||
        a.db - b.db ||
        String(a.pattern).localeCompare(String(b.pattern)),
    );

    return rows
      .slice(offset, offset + limit * Math.max(1, dbRows.length))
      .map((row) => this.mappers.mapKeyPatternSnapshotRow(row));
  }

  async getKeyAnalyticsSummary(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
    db?: number,
  ): Promise<KeyAnalyticsSummary | null> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: (number | string)[] = [];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }
    if (startTime) {
      conditions.push('timestamp >= ?');
      params.push(startTime);
    }
    if (endTime) {
      conditions.push('timestamp <= ?');
      params.push(endTime);
    }
    if (db !== undefined) {
      conditions.push('db = ?');
      params.push(db);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Aggregate over the latest snapshot per (pattern, logical database)
    // within the time range. Per db, not per pattern: a partial collection
    // (one database scanned, a sibling's scan failed) legitimately moves the
    // pattern's newest timestamp forward for only some databases, and pinning
    // one MAX(timestamp) per pattern would silently drop the sibling's last
    // row and undercount the headline totals. The latest rows are selected by
    // JOINing a grouped subquery rather than expanding each (pattern, db,
    // timestamp) triple into an OR term with three bind parameters — that
    // expansion scales with patterns x databases and can exceed the engine's
    // bind-parameter limit (32766 for SQLite).
    //
    // connection scoping is re-applied on the outer rows: a (pattern, db,
    // timestamp) triple is not unique across connections, so without it
    // another connection's snapshot at the same triple would be summed in.
    const latestJoin = `
      FROM key_pattern_snapshots s
      JOIN (
        SELECT pattern, db, MAX(timestamp) as latest_timestamp
        FROM key_pattern_snapshots
        ${whereClause}
        GROUP BY pattern, db
      ) latest
        ON s.pattern = latest.pattern
        AND s.db = latest.db
        AND s.timestamp = latest.latest_timestamp
      ${connectionId ? 'WHERE s.connection_id = ?' : ''}
    `;
    const latestParams = connectionId ? [...params, connectionId] : params;

    const summaryQuery = `
      SELECT
        COUNT(DISTINCT s.pattern) as total_patterns,
        SUM(s.key_count) as total_keys,
        SUM(s.total_memory_bytes) as total_memory_bytes,
        SUM(s.stale_key_count) as stale_key_count,
        SUM(s.hot_key_count) as hot_key_count,
        SUM(s.cold_key_count) as cold_key_count,
        SUM(s.keys_expiring_soon) as keys_expiring_soon
      ${latestJoin}
    `;

    const summary = this.db.prepare(summaryQuery).get(...latestParams) as any;

    if (!summary || !summary.total_patterns) {
      return null;
    }

    // Get per-pattern breakdown, aggregated across the per-database rows of
    // each pattern (avg weighted by key count via the summed totals).
    const byPatternQuery = `
      SELECT
        s.pattern,
        SUM(s.key_count) as key_count,
        SUM(s.total_memory_bytes) as total_memory_bytes,
        SUM(s.stale_key_count) as stale_key_count,
        SUM(s.hot_key_count) as hot_key_count,
        SUM(s.cold_key_count) as cold_key_count,
        SUM(s.sampled_key_count) as sampled_key_count,
        SUM(s.avg_memory_bytes * s.sampled_key_count) as weighted_avg_memory
      ${latestJoin}
      GROUP BY s.pattern
    `;

    const patternRows = this.db.prepare(byPatternQuery).all(...latestParams) as any[];

    const byPattern: Record<string, any> = {};
    for (const row of patternRows) {
      byPattern[row.pattern] = {
        keyCount: row.key_count,
        memoryBytes: row.total_memory_bytes,
        avgMemoryBytes:
          row.sampled_key_count > 0
            ? Math.round(row.weighted_avg_memory / row.sampled_key_count)
            : 0,
        staleCount: row.stale_key_count ?? null,
        hotCount: row.hot_key_count ?? 0,
        coldCount: row.cold_key_count ?? 0,
      };
    }

    // Get time range
    const timeRangeResult = this.db
      .prepare(
        `SELECT MIN(timestamp) as earliest, MAX(timestamp) as latest FROM key_pattern_snapshots ${whereClause}`,
      )
      .get(...params) as { earliest: number | null; latest: number | null };

    const timeRange =
      timeRangeResult.earliest !== null && timeRangeResult.latest !== null
        ? { earliest: timeRangeResult.earliest, latest: timeRangeResult.latest }
        : null;

    return {
      totalPatterns: summary.total_patterns ?? 0,
      totalKeys: summary.total_keys ?? 0,
      totalMemoryBytes: summary.total_memory_bytes ?? 0,
      staleKeyCount: summary.stale_key_count ?? null,
      hotKeyCount: summary.hot_key_count ?? 0,
      coldKeyCount: summary.cold_key_count ?? 0,
      keysExpiringSoon: summary.keys_expiring_soon ?? 0,
      byPattern,
      timeRange,
    };
  }

  async getKeyPatternTrends(
    pattern: string,
    startTime: number,
    endTime: number,
    connectionId?: string,
    db?: number,
  ): Promise<
    Array<{
      timestamp: number;
      keyCount: number;
      memoryBytes: number;
      staleCount: number;
    }>
  > {
    if (!this.db) throw new Error('Database not initialized');

    const conditions = ['pattern = ?', 'timestamp >= ?', 'timestamp <= ?'];
    const params: any[] = [pattern, startTime, endTime];

    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }
    if (db !== undefined) {
      conditions.push('db = ?');
      params.push(db);
    }

    // One collection writes one row per logical database; aggregate them per
    // timestamp so an unfiltered trend stays a single series. When no
    // connectionId is given, also group by connection_id so trends from
    // different connections aren't merged into one series.
    const groupBy = connectionId ? 'timestamp' : 'timestamp, connection_id';
    const query = `
      SELECT
        timestamp,
        SUM(key_count) as key_count,
        SUM(total_memory_bytes) as total_memory_bytes,
        SUM(stale_key_count) as stale_key_count
      FROM key_pattern_snapshots
      WHERE ${conditions.join(' AND ')}
      GROUP BY ${groupBy}
      ORDER BY timestamp ASC
    `;

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => ({
      timestamp: row.timestamp,
      keyCount: row.key_count,
      memoryBytes: row.total_memory_bytes,
      staleCount: row.stale_key_count ?? 0,
    }));
  }

  async pruneOldKeyPatternSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'key_pattern_snapshots',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'key_pattern_snapshots', 'timestamp < ?', [
      cutoffTimestamp,
    ]);
  }

  async saveHotKeys(entries: HotKeyEntry[], connectionId: string): Promise<number> {
    if (!this.db || entries.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO hot_key_stats (
        id, key_name, connection_id, captured_at, signal_type,
        freq_score, idle_seconds, memory_bytes, cardinality, key_type, ttl, rank, db
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMany = this.db.transaction((entries: HotKeyEntry[], connId: string) => {
      for (const entry of entries) {
        stmt.run(
          entry.id,
          entry.keyName,
          connId,
          entry.capturedAt,
          entry.signalType,
          entry.freqScore ?? null,
          entry.idleSeconds ?? null,
          entry.memoryBytes ?? null,
          entry.cardinality ?? null,
          entry.keyType ?? null,
          entry.ttl ?? null,
          entry.rank,
          entry.db ?? 0,
        );
      }
    });

    insertMany(entries, connectionId);
    return entries.length;
  }

  async getHotKeys(options: HotKeyQueryOptions = {}): Promise<HotKeyEntry[]> {
    if (!this.db) throw new Error('Database not initialized');

    // Default to access signals so legacy callers never surface cardinality (largest-key) rows.
    const signalTypes = options.signalTypes ?? ['lfu', 'idletime'];
    const signalPlaceholders = signalTypes.map(() => '?').join(', ');

    const conditions: string[] = [];
    const params: any[] = [];

    conditions.push(`signal_type IN (${signalPlaceholders})`);
    params.push(...signalTypes);
    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('captured_at >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('captured_at <= ?');
      params.push(options.endTime);
    }
    if (options.db !== undefined) {
      conditions.push('db = ?');
      params.push(options.db);
    }
    if (options.latest || options.oldest) {
      const agg = options.latest ? 'MAX' : 'MIN';
      const subConditions: string[] = [`signal_type IN (${signalPlaceholders})`];
      const subParams: any[] = [...signalTypes];
      if (options.connectionId) {
        subConditions.push('connection_id = ?');
        subParams.push(options.connectionId);
      }
      if (options.startTime) {
        subConditions.push('captured_at >= ?');
        subParams.push(options.startTime);
      }
      if (options.endTime) {
        subConditions.push('captured_at <= ?');
        subParams.push(options.endTime);
      }
      if (options.db !== undefined) {
        subConditions.push('db = ?');
        subParams.push(options.db);
      }
      const subWhere = subConditions.length > 0 ? `WHERE ${subConditions.join(' AND ')}` : '';
      conditions.push(`captured_at = (SELECT ${agg}(captured_at) FROM hot_key_stats ${subWhere})`);
      params.push(...subParams);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    params.push(limit, offset);

    const rows = this.db
      .prepare(
        `
      SELECT id, key_name, connection_id, captured_at, signal_type,
             freq_score, idle_seconds, memory_bytes, cardinality, key_type, ttl, rank, db
      FROM hot_key_stats
      ${whereClause}
      ORDER BY captured_at DESC, rank ASC
      LIMIT ? OFFSET ?
    `,
      )
      .all(...params) as any[];

    return rows.map((row: any) => ({
      id: row.id,
      keyName: row.key_name,
      connectionId: row.connection_id,
      capturedAt: row.captured_at,
      signalType: row.signal_type,
      freqScore: row.freq_score ?? undefined,
      idleSeconds: row.idle_seconds ?? undefined,
      memoryBytes: row.memory_bytes ?? undefined,
      cardinality: row.cardinality ?? undefined,
      keyType: row.key_type ?? undefined,
      ttl: row.ttl ?? undefined,
      rank: row.rank,
      db: row.db ?? 0,
    }));
  }

  async getKeyAnalyticsDatabases(connectionId?: string): Promise<number[]> {
    if (!this.db) throw new Error('Database not initialized');

    // Loose index scan (one MIN(db) seek per populated database): this is
    // polled every 60s per open Key Analytics tab, and a plain DISTINCT would
    // walk every index entry for the connection on each poll.
    const where = connectionId ? 'WHERE connection_id = ?' : '';
    const params = connectionId ? [connectionId] : [];
    const rows = this.db.prepare(populatedDbsCte(where)).all(...params, ...params) as Array<{
      db: number | null;
    }>;
    return rows.map((row) => row.db ?? 0);
  }

  async getHotKeyDatabases(connectionId?: string): Promise<number[]> {
    if (!this.db) throw new Error('Database not initialized');

    // Distinct logical databases present in hot_key_stats. Composite/hot-key
    // rows live here, not in key_pattern_snapshots (which can diverge — e.g.
    // pattern-only retention pruning), so the composite read enumerates from
    // this table. A plain DISTINCT: hot_key_stats has no db index, and this
    // backs only the (infrequent) composite endpoint.
    const where = connectionId ? 'WHERE connection_id = ?' : '';
    const params = connectionId ? [connectionId] : [];
    const rows = this.db
      .prepare(`SELECT DISTINCT db FROM hot_key_stats ${where} ORDER BY db ASC`)
      .all(...params) as Array<{ db: number | null }>;
    return rows.map((row) => row.db ?? 0);
  }

  async pruneOldHotKeys(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'hot_key_stats',
        'captured_at < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'hot_key_stats', 'captured_at < ?', [cutoffTimestamp]);
  }

  async getSettings(): Promise<AppSettings | null> {
    if (!this.db) throw new Error('Database not initialized');

    const row = this.db.prepare('SELECT * FROM app_settings WHERE id = 1').get() as any;

    if (!row) {
      return null;
    }

    return this.mappers.mapSettingsRow(row);
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    if (!this.db) throw new Error('Database not initialized');

    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO app_settings (
        id, audit_poll_interval_ms, client_analytics_poll_interval_ms,
        anomaly_poll_interval_ms, anomaly_cache_ttl_ms, anomaly_prometheus_interval_ms,
        throughput_forecasting_enabled, throughput_forecasting_default_rolling_window_ms, throughput_forecasting_default_alert_threshold_ms,
        inference_sla_config, anomaly_detector_config, local_retention_days,
        updated_at, created_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        audit_poll_interval_ms = excluded.audit_poll_interval_ms,
        client_analytics_poll_interval_ms = excluded.client_analytics_poll_interval_ms,
        anomaly_poll_interval_ms = excluded.anomaly_poll_interval_ms,
        anomaly_cache_ttl_ms = excluded.anomaly_cache_ttl_ms,
        anomaly_prometheus_interval_ms = excluded.anomaly_prometheus_interval_ms,
        throughput_forecasting_enabled = excluded.throughput_forecasting_enabled,
        throughput_forecasting_default_rolling_window_ms = excluded.throughput_forecasting_default_rolling_window_ms,
        throughput_forecasting_default_alert_threshold_ms = excluded.throughput_forecasting_default_alert_threshold_ms,
        inference_sla_config = excluded.inference_sla_config,
        anomaly_detector_config = excluded.anomaly_detector_config,
        local_retention_days = excluded.local_retention_days,
        updated_at = excluded.updated_at
    `);

    stmt.run(
      settings.auditPollIntervalMs,
      settings.clientAnalyticsPollIntervalMs,
      settings.anomalyPollIntervalMs,
      settings.anomalyCacheTtlMs,
      settings.anomalyPrometheusIntervalMs,
      settings.metricForecastingEnabled ? 1 : 0,
      settings.metricForecastingDefaultRollingWindowMs,
      settings.metricForecastingDefaultAlertThresholdMs,
      JSON.stringify(settings.inferenceSlaConfig ?? {}),
      JSON.stringify(settings.anomalyDetectorConfig ?? {}),
      settings.localRetentionDays ?? null,
      now,
      settings.createdAt || now,
    );

    const saved = await this.getSettings();
    if (!saved) {
      throw new Error('Failed to save settings');
    }
    return saved;
  }

  async updateSettings(updates: Partial<AppSettings>): Promise<AppSettings> {
    if (!this.db) throw new Error('Database not initialized');

    const current = await this.getSettings();
    if (!current) {
      throw new Error('Settings not found. Initialize settings first.');
    }

    const merged: AppSettings = {
      ...current,
      ...updates,
      updatedAt: Date.now(),
    };

    return this.saveSettings(merged);
  }

  async createWebhook(webhook: Omit<Webhook, 'id' | 'createdAt' | 'updatedAt'>): Promise<Webhook> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.createWebhook(webhook);
  }

  async getWebhook(id: string): Promise<Webhook | null> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getWebhook(id);
  }

  async getWebhooksByInstance(connectionId?: string): Promise<Webhook[]> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getWebhooksByInstance(connectionId);
  }

  async getWebhooksByEvent(event: WebhookEventType, connectionId?: string): Promise<Webhook[]> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getWebhooksByEvent(event, connectionId);
  }

  async getScopedWebhooksByEvent(event: WebhookEventType): Promise<Webhook[]> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getScopedWebhooksByEvent(event);
  }

  async updateWebhook(
    id: string,
    updates: WebhookUpdate,
  ): Promise<Webhook | null> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.updateWebhook(id, updates);
  }

  async deleteWebhook(id: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.deleteWebhook(id);
  }

  async createDelivery(
    delivery: Omit<WebhookDelivery, 'id' | 'createdAt'>,
  ): Promise<WebhookDelivery> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.createDelivery(delivery);
  }

  async getDelivery(id: string): Promise<WebhookDelivery | null> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getDelivery(id);
  }

  async getDeliveriesByWebhook(
    webhookId: string,
    limit: number = 50,
    offset: number = 0,
  ): Promise<WebhookDelivery[]> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getDeliveriesByWebhook(webhookId, limit, offset);
  }

  async updateDelivery(
    id: string,
    updates: Partial<Omit<WebhookDelivery, 'id' | 'webhookId' | 'createdAt'>>,
  ): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.updateDelivery(id, updates);
  }

  async getRetriableDeliveries(
    limit: number = 100,
    connectionId?: string,
  ): Promise<WebhookDelivery[]> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.getRetriableDeliveries(limit, connectionId);
  }

  async pruneOldDeliveries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return this.webhookRepo.pruneOldDeliveries(cutoffTimestamp, connectionId);
  }

  // Slow Log Methods
  async saveSlowLogEntries(entries: StoredSlowLogEntry[], connectionId: string): Promise<number> {
    if (!this.db || entries.length === 0) return 0;
    return this.slowlogRepo.saveSlowLogEntries(entries, connectionId);
  }

  async getSlowLogEntries(options: SlowLogQueryOptions = {}): Promise<StoredSlowLogEntry[]> {
    if (!this.db) throw new Error('Database not initialized');
    return this.slowlogRepo.getSlowLogEntries(options);
  }

  async getLatestSlowLogId(connectionId?: string, source?: LogSource): Promise<number | null> {
    if (!this.db) throw new Error('Database not initialized');
    return this.slowlogRepo.getLatestSlowLogId(connectionId, source);
  }

  async pruneOldSlowLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return this.slowlogRepo.pruneOldSlowLogEntries(cutoffTimestamp, connectionId);
  }

  // Command Log Methods
  async saveCommandLogEntries(
    entries: StoredCommandLogEntry[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || entries.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO command_log_entries (
        commandlog_id, timestamp, duration, command,
        client_address, client_name, log_type, captured_at, source_host, source_port, source_run_id, connection_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const entry of entries) {
        const result = stmt.run(
          entry.id,
          entry.timestamp,
          entry.duration,
          JSON.stringify(entry.command),
          entry.clientAddress || '',
          entry.clientName || '',
          entry.type,
          entry.capturedAt,
          entry.sourceHost,
          entry.sourcePort,
          entry.sourceRunId ?? '',
          connId,
        );
        if (result.changes > 0) count++;
      }
    });

    transaction(connectionId);
    return count;
  }

  async getCommandLogEntries(
    options: CommandLogQueryOptions = {},
  ): Promise<StoredCommandLogEntry[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }
    if (options.command) {
      conditions.push("json_extract(command, '$[0]') LIKE ?");
      params.push(`%${options.command}%`);
    }
    if (options.clientName) {
      conditions.push('client_name LIKE ?');
      params.push(`%${options.clientName}%`);
    }
    if (options.type) {
      conditions.push('log_type = ?');
      params.push(options.type);
    }
    if (options.minDuration) {
      conditions.push('duration >= ?');
      params.push(options.minDuration);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    // `magnitude` returns the worst offenders first (top-N by duration, which is
    // µs for slow and bytes for large-request/large-reply); uses
    // idx_commandlog_duration. Default `recent` is newest-first.
    const orderBy =
      options.sortBy === 'magnitude'
        ? 'ORDER BY duration DESC, timestamp DESC'
        : 'ORDER BY timestamp DESC';

    const rows = this.db
      .prepare(
        `SELECT commandlog_id, timestamp, duration, command,
              client_address, client_name, log_type, captured_at, source_host, source_port, source_run_id, connection_id
       FROM command_log_entries
       ${whereClause}
       ${orderBy}
       LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as any[];

    return rows.map((row) => this.mappers.mapCommandLogEntryRow(row));
  }

  async getLatestCommandLogId(type: CommandLogType, connectionId?: string, source?: LogSource): Promise<number | null> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: unknown[] = [];
    conditions.push('log_type = ?');
    params.push(type);
    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }
    if (source) {
      conditions.push('source_run_id = ?');
      params.push(source.runId ?? '');
      if (!source.runId) {
        conditions.push('source_host = ?', 'source_port = ?');
        params.push(source.host, source.port);
      }
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const row = this.db
      .prepare(`SELECT MAX(commandlog_id) as max_id FROM command_log_entries${where}`)
      .get(...params) as { max_id: number | null } | undefined;
    return row?.max_id ?? null;
  }

  async hasRunIdLogEntries(connectionId: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM slow_log_entries WHERE connection_id = ? AND source_run_id <> '')
             OR EXISTS (SELECT 1 FROM command_log_entries WHERE connection_id = ? AND source_run_id <> '') AS found`,
      )
      .get(connectionId, connectionId) as { found: number } | undefined;
    return !!row?.found;
  }

  async pruneOldCommandLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'command_log_entries',
        'captured_at < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'command_log_entries', 'captured_at < ?', [
      cutoffTimestamp,
    ]);
  }

  // Latency Snapshot Methods
  async saveLatencySnapshots(
    snapshots: StoredLatencySnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || snapshots.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO latency_snapshots (id, timestamp, event_name, latest_event_timestamp, max_latency, connection_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const snapshot of snapshots) {
        const result = stmt.run(
          snapshot.id,
          snapshot.timestamp,
          snapshot.eventName,
          snapshot.latestEventTimestamp,
          snapshot.maxLatency,
          connId,
        );
        count += result.changes;
      }
    });
    transaction(connectionId);

    return count;
  }

  async getLatencySnapshots(
    options: LatencySnapshotQueryOptions = {},
  ): Promise<StoredLatencySnapshot[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT id, timestamp, event_name, latest_event_timestamp, max_latency, connection_id
      FROM latency_snapshots
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `;
    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params) as any[];
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      eventName: row.event_name,
      latestEventTimestamp: row.latest_event_timestamp,
      maxLatency: row.max_latency,
      connectionId: row.connection_id,
    }));
  }

  async pruneOldLatencySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'latency_snapshots',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'latency_snapshots', 'timestamp < ?', [cutoffTimestamp]);
  }

  // Latency Histogram Methods
  async saveLatencyHistogram(
    histogram: StoredLatencyHistogram,
    connectionId: string,
  ): Promise<number> {
    if (!this.db) return 0;

    const result = this.db
      .prepare(
        `INSERT INTO latency_histograms (id, timestamp, histogram_data, connection_id)
       VALUES (?, ?, ?, ?)`,
      )
      .run(histogram.id, histogram.timestamp, JSON.stringify(histogram.data), connectionId);
    return result.changes;
  }

  async getLatencyHistograms(
    options: { connectionId?: string; startTime?: number; endTime?: number; limit?: number } = {},
  ): Promise<StoredLatencyHistogram[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 1;

    const query = `
      SELECT id, timestamp, histogram_data, connection_id
      FROM latency_histograms
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT ?
    `;
    params.push(limit);

    const rows = this.db.prepare(query).all(...params) as any[];
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      data: JSON.parse(row.histogram_data),
      connectionId: row.connection_id,
    }));
  }

  async pruneOldLatencyHistograms(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'latency_histograms',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'latency_histograms', 'timestamp < ?', [cutoffTimestamp]);
  }

  // Memory Snapshot Methods
  async saveMemorySnapshots(
    snapshots: StoredMemorySnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || snapshots.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO memory_snapshots (
        id, timestamp, used_memory, used_memory_rss, used_memory_peak,
        mem_fragmentation_ratio, maxmemory, allocator_frag_ratio,
        ops_per_sec, cpu_sys, cpu_user, io_threaded_reads, io_threaded_writes,
        connected_clients, maxclients, total_keys, connection_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const snapshot of snapshots) {
        const result = stmt.run(
          snapshot.id,
          snapshot.timestamp,
          snapshot.usedMemory,
          snapshot.usedMemoryRss,
          snapshot.usedMemoryPeak,
          snapshot.memFragmentationRatio,
          snapshot.maxmemory,
          snapshot.allocatorFragRatio,
          snapshot.opsPerSec ?? 0,
          snapshot.cpuSys ?? 0,
          snapshot.cpuUser ?? 0,
          snapshot.ioThreadedReads ?? null,
          snapshot.ioThreadedWrites ?? null,
          snapshot.connectedClients ?? null,
          snapshot.maxclients ?? null,
          snapshot.totalKeys ?? null,
          connId,
        );
        count += result.changes;
      }
    });
    transaction(connectionId);

    return count;
  }

  async getMemorySnapshots(
    options: MemorySnapshotQueryOptions = {},
  ): Promise<StoredMemorySnapshot[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT id, timestamp, used_memory, used_memory_rss, used_memory_peak,
             mem_fragmentation_ratio, maxmemory, allocator_frag_ratio,
             ops_per_sec, cpu_sys, cpu_user, io_threaded_reads, io_threaded_writes,
             connected_clients, maxclients, total_keys, connection_id
      FROM memory_snapshots
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `;
    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params) as any[];
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      usedMemory: row.used_memory,
      usedMemoryRss: row.used_memory_rss,
      usedMemoryPeak: row.used_memory_peak,
      memFragmentationRatio: row.mem_fragmentation_ratio,
      maxmemory: row.maxmemory,
      allocatorFragRatio: row.allocator_frag_ratio,
      opsPerSec: row.ops_per_sec ?? 0,
      cpuSys: row.cpu_sys ?? 0,
      cpuUser: row.cpu_user ?? 0,
      ioThreadedReads: row.io_threaded_reads,
      ioThreadedWrites: row.io_threaded_writes,
      connectedClients: row.connected_clients ?? null,
      maxclients: row.maxclients ?? null,
      totalKeys: row.total_keys ?? null,
      connectionId: row.connection_id,
    }));
  }

  async pruneOldMemorySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'memory_snapshots',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'memory_snapshots', 'timestamp < ?', [cutoffTimestamp]);
  }

  async saveScalingReadinessScore(score: StoredScalingReadinessScore): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO scaling_readiness_scores
          (id, connection_id, timestamp, score, band, binding_dimension, dimensions)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        score.id,
        score.connectionId,
        score.timestamp,
        score.score,
        score.band,
        score.bindingDimension,
        JSON.stringify(score.dimensions),
      );
  }

  async getScalingReadinessScores(
    query: ScalingReadinessScoreQuery,
  ): Promise<StoredScalingReadinessScore[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM scaling_readiness_scores
           WHERE connection_id = ? AND timestamp >= ? AND timestamp <= ?
           ORDER BY timestamp DESC LIMIT ?
         ) ORDER BY timestamp ASC`,
      )
      .all(
        query.connectionId,
        query.from ?? 0,
        query.to ?? Number.MAX_SAFE_INTEGER,
        query.limit ?? 2000,
      ) as Array<{
      id: string;
      connection_id: string;
      timestamp: number;
      score: number;
      band: ReadinessBand;
      binding_dimension: ReadinessDimensionKey | null;
      dimensions: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      timestamp: r.timestamp,
      score: r.score,
      band: r.band,
      bindingDimension: r.binding_dimension,
      dimensions: JSON.parse(r.dimensions) as ReadinessDimension[],
    }));
  }

  async pruneOldScalingReadinessScores(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'scaling_readiness_scores',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'scaling_readiness_scores', 'timestamp < ?', [
      cutoffTimestamp,
    ]);
  }

  async getScalingReadinessSettings(
    connectionId: string,
  ): Promise<ScalingReadinessSettings | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare('SELECT * FROM scaling_readiness_settings WHERE connection_id = ?')
      .get(connectionId) as
      | {
          connection_id: string;
          alert_enabled: number;
          alert_threshold: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      connectionId: row.connection_id,
      alertEnabled: row.alert_enabled === 1,
      alertThreshold: row.alert_threshold,
      updatedAt: row.updated_at,
    };
  }

  async saveScalingReadinessSettings(
    settings: ScalingReadinessSettings,
  ): Promise<ScalingReadinessSettings> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO scaling_readiness_settings (connection_id, alert_enabled, alert_threshold, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(connection_id) DO UPDATE SET
           alert_enabled = excluded.alert_enabled,
           alert_threshold = excluded.alert_threshold,
           updated_at = excluded.updated_at`,
      )
      .run(
        settings.connectionId,
        settings.alertEnabled ? 1 : 0,
        settings.alertThreshold,
        settings.updatedAt,
      );
    return settings;
  }

  async saveClusterNodeLoadSamples(samples: ClusterNodeLoadSample[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    if (samples.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO cluster_node_load_samples (${LOAD_SAMPLE_COLUMNS.join(', ')}, stored_at, commit_xid)
       VALUES (${LOAD_SAMPLE_COLUMNS.map(() => '?').join(', ')}, ${LOAD_SAMPLE_STORED_AT.sqlite}, ${LOAD_SAMPLE_COMMIT_XID.sqlite})
       ON CONFLICT DO NOTHING
       RETURNING cluster_id, timestamp`,
    );
    const mark = this.db.prepare(
      `INSERT INTO cluster_node_load_commits (cluster_id, commit_key, timestamp)
       VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
    );
    const nextKey = this.db.prepare(
      'UPDATE cluster_node_load_commit_sequence SET last_key = last_key + 1 WHERE id = 1 RETURNING last_key',
    );
    this.db.transaction((rows: ClusterNodeLoadSample[]) => {
      let key: number | undefined;
      for (const sample of rows) {
        const stored = insert.get(...loadSampleParams(sample)) as
          | { cluster_id: string; timestamp: number }
          | undefined;
        if (!stored) continue;
        key ??= (nextKey.get() as { last_key: number }).last_key;
        mark.run(stored.cluster_id, key, stored.timestamp);
      }
    }).immediate(samples);
  }

  async getClusterNodeLoadSamples(
    query: ClusterNodeLoadSampleQuery,
  ): Promise<ClusterNodeLoadSample[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM cluster_node_load_samples
           WHERE cluster_id = ? AND timestamp >= ? AND timestamp <= ?
           ORDER BY timestamp DESC, node_id ASC LIMIT ?
         ) ORDER BY timestamp ASC, node_id ASC`,
      )
      .all(query.clusterId, query.from, query.to, query.limit ?? 200_000) as Record<
      string,
      unknown
    >[];
    return rows.map(loadSampleFromRow);
  }

  async clusterNodeLoadWatermark(
    query: ClusterNodeLoadSampleQuery & { storedAfter: number },
  ): Promise<{ latestStoredAt: number; earliestTimestamp: number | null }> {
    if (!this.db) throw new Error('Database not initialized');
    // The marker index, not the samples. SQLite runs this synchronously, so a
    // scan of the window would block the event loop for the whole 14 days.
    const row = this.db.prepare(LOAD_SAMPLE_WATERMARK_SQLITE).get(
      query.clusterId,
      query.storedAfter,
      query.from,
      query.to,
    ) as {
      earliest: number | null;
      latest: number | null;
    };
    return {
      latestStoredAt: row.latest === null ? 0 : Number(row.latest),
      earliestTimestamp: row.earliest === null ? null : Number(row.earliest),
    };
  }

  async getClusterLoadTotals(query: ClusterNodeLoadSampleQuery): Promise<ClusterLoadTotal[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT timestamp, COUNT(*) AS rows_read, MAX(primary_count) AS primary_count,
                SUM(used_memory) AS used_memory, SUM(maxmemory) AS maxmemory
         FROM cluster_node_load_samples
         WHERE cluster_id = ? AND timestamp >= ? AND timestamp <= ?
         GROUP BY timestamp
         HAVING MIN(used_memory) >= 0
            AND SUM(CASE WHEN used_memory = 0 AND (used_memory_known IS NULL OR used_memory_known <> 1) THEN 1 ELSE 0 END) = 0
         ORDER BY timestamp ASC`,
      )
      .all(query.clusterId, query.from, query.to) as Record<string, unknown>[];
    return rows.map((row) => ({
      timestamp: Number(row.timestamp),
      rows: Number(row.rows_read),
      primaryCount: Number(row.primary_count),
      usedMemory: Number(row.used_memory),
      maxmemory: Number(row.maxmemory),
    }));
  }

  async pruneOldClusterNodeLoadSamples(cutoffTimestamp: number, clusterId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    const where = clusterId ? 'timestamp < ? AND cluster_id = ?' : 'timestamp < ?';
    const params = clusterId ? [cutoffTimestamp, clusterId] : [cutoffTimestamp];
    const removed = await chunkedSqliteDelete(this.db, 'cluster_node_load_samples', where, params);
    await chunkedSqliteDelete(this.db, 'cluster_node_load_commits', where, params);
    return removed;
  }

  async getScaleEvaluation(clusterId: string): Promise<ScaleEvaluation | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare('SELECT evaluation FROM scale_evaluations WHERE cluster_id = ?')
      .get(clusterId) as { evaluation: string } | undefined;
    return row ? evaluationFromColumn(row.evaluation) : null;
  }

  async saveScaleEvaluation(evaluation: ScaleEvaluation): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO scale_evaluations (cluster_id, evaluated_at, evaluation)
         VALUES (?, ?, ?)
         ON CONFLICT(cluster_id) DO UPDATE SET
           evaluated_at = excluded.evaluated_at,
           evaluation = excluded.evaluation`,
      )
      .run(evaluation.clusterId, evaluation.evaluatedAt, JSON.stringify(evaluation));
  }

  async getScaleRecommendationSettings(
    clusterId: string,
  ): Promise<StoredScaleRecommendationSettings | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare('SELECT * FROM scale_recommendation_settings WHERE cluster_id = ?')
      .get(clusterId) as { cluster_id: string; settings: string; updated_at: number } | undefined;
    if (!row) return null;
    return {
      clusterId: row.cluster_id,
      settings: storedScaleRecommendationSettings(JSON.parse(row.settings)),
      updatedAt: Number(row.updated_at),
    };
  }

  async saveScaleRecommendationSettings(
    stored: StoredScaleRecommendationSettings,
  ): Promise<StoredScaleRecommendationSettings> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO scale_recommendation_settings (cluster_id, settings, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cluster_id) DO UPDATE SET
           settings = excluded.settings,
           updated_at = excluded.updated_at`,
      )
      .run(stored.clusterId, JSON.stringify(stored.settings), stored.updatedAt);
    return stored;
  }

  async createScaleRecommendation(record: ScaleRecommendation): Promise<ScaleRecommendation | null> {
    if (!this.db) throw new Error('Database not initialized');
    const db = this.db;
    const active = record.status === 'open' || record.actedOn?.verdict === 'pending';
    try {
      const inserted = db.transaction(() => {
        if (active && record.direction === 'in') {
          const blocking = db
            .prepare(
              `SELECT 1 FROM scale_recommendations
               WHERE cluster_id = ? AND direction = 'out'
                 AND (status = 'open' OR pending_verdict = 1)
               LIMIT 1`,
            )
            .get(record.clusterId);
          if (blocking) return false;
        }
        db.prepare(
          `INSERT INTO scale_recommendations (${RECOMMENDATION_COLUMNS.join(', ')})
           VALUES (${RECOMMENDATION_COLUMNS.map(() => '?').join(', ')})`,
        ).run(...recommendationParams(record));
        return true;
      }).immediate();
      return inserted ? record : null;
    } catch (error) {
      if (scaleRecommendationTaken(error)) return null;
      throw error;
    }
  }

  async applyScaleRecommendationWrites(
    write: Parameters<StoragePort['applyScaleRecommendationWrites']>[0],
  ): Promise<{ applied: boolean; cleared: ScaleRecommendation[] }> {
    if (!this.db) throw new Error('Database not initialized');
    const db = this.db;
    const cleared: ScaleRecommendation[] = [];
    const activeOf = (record: ScaleRecommendation) =>
      record.status === 'open' || record.actedOn?.verdict === 'pending';
    const blocking = db.prepare(
      `SELECT 1 FROM scale_recommendations
       WHERE cluster_id = ? AND direction = ?
         AND (status = 'open' OR pending_verdict = 1)
       LIMIT 1`,
    );
    try {
      db.transaction(() => {
        const expected = write.expectedSettings;
        if (expected) {
          const row = db.prepare('SELECT settings FROM scale_recommendation_settings WHERE cluster_id = ?')
            .get(expected.clusterId) as { settings: string } | undefined;
          const settings = row ? storedScaleRecommendationSettings(JSON.parse(row.settings)) : null;
          if (!matchesScaleRecommendationSettings(settings, expected)) throw scaleWriteConflict();
        }
        for (const record of write.creates) {
          if (activeOf(record) && blocking.get(record.clusterId, record.direction)) {
            throw scaleWriteConflict();
          }
          const outInBatch = write.creates.some(
            (each) =>
              each.clusterId === record.clusterId && each.direction === 'out' && activeOf(each),
          );
          if (
            record.direction === 'in' &&
            activeOf(record) &&
            (outInBatch || blocking.get(record.clusterId, 'out'))
          ) {
            throw scaleWriteConflict();
          }
          if (record.direction === 'in' && activeOf(record)) {
            const latest = db
              .prepare(
                `SELECT * FROM scale_recommendations
                 WHERE cluster_id = ? AND direction = 'in'
                 ORDER BY opened_at DESC, id DESC
                 LIMIT 1`,
              )
              .get(record.clusterId) as Record<string, unknown> | undefined;
            if (scaleInCreateCooling(latest ? recommendationFromRow(latest) : null, record.openedAt)) {
              throw scaleWriteConflict();
            }
          }
          db.prepare(
            `INSERT INTO scale_recommendations (${RECOMMENDATION_COLUMNS.join(', ')})
             VALUES (${RECOMMENDATION_COLUMNS.map(() => '?').join(', ')})`,
          ).run(...recommendationParams(record));
        }
        for (const record of write.updates) {
          const update = recommendationUpdate(record);
          const result = db
            .prepare(
              `UPDATE scale_recommendations
               SET ${update.columns.map((column) => `${column} = ?`).join(', ')}
               WHERE id = ? AND revision = ?`,
            )
            .run(...update.params, update.id, update.expectedRevision);
          if (result.changes === 0) throw scaleWriteConflict();
        }
        const openIn = db.prepare(
          `SELECT * FROM scale_recommendations
           WHERE cluster_id = ? AND direction = 'in' AND status = 'open'`,
        );
        for (const created of write.creates) {
          if (created.direction !== 'out' || !activeOf(created)) continue;
          for (const row of openIn.all(created.clusterId) as Record<string, unknown>[]) {
            const record = recommendationFromRow(row);
            // The open read is after the updates, so a record this batch closed is gone.
            // One it left open is still cleared. One that changed after the scale-out
            // was evaluated is not: the batch rolls back instead.
            if (record.updatedAt > created.updatedAt) throw scaleWriteConflict();
            const next: ScaleRecommendation = {
              ...record,
              status: 'cleared',
              closedAt: created.updatedAt,
              updatedAt: Math.max(record.updatedAt, created.updatedAt),
              clearedReason: 'scale_out',
            };
            const update = recommendationUpdate(next);
            const result = db
              .prepare(
                `UPDATE scale_recommendations
                 SET ${update.columns.map((column) => `${column} = ?`).join(', ')}
                 WHERE id = ? AND revision = ?`,
              )
              .run(...update.params, update.id, update.expectedRevision);
            if (result.changes === 0) throw scaleWriteConflict();
            cleared.push({ ...next, revision: record.revision + 1 });
          }
        }
      }).immediate();
      return { applied: true, cleared };
    } catch (error) {
      if (scaleRecommendationTaken(error)) return { applied: false, cleared: [] };
      throw error;
    }
  }

  async updateScaleRecommendation(record: ScaleRecommendation): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const update = recommendationUpdate(record);
    const result = this.db
      .prepare(
        `UPDATE scale_recommendations
         SET ${update.columns.map((column) => `${column} = ?`).join(', ')}
         WHERE id = ? AND revision = ?`,
      )
      .run(...update.params, update.id, update.expectedRevision);
    return result.changes > 0;
  }

  async getScaleRecommendation(id: string): Promise<ScaleRecommendation | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM scale_recommendations WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? recommendationFromRow(row) : null;
  }

  async listScaleRecommendations(query: ScaleRecommendationQuery): Promise<ScaleRecommendation[]> {
    if (!this.db) throw new Error('Database not initialized');
    const where = ['cluster_id = ?'];
    const params: unknown[] = [query.clusterId];
    if (query.directions?.length) {
      where.push(`direction IN (${query.directions.map(() => '?').join(', ')})`);
      params.push(...query.directions);
    }
    if (query.statuses?.length) {
      where.push(`status IN (${query.statuses.map(() => '?').join(', ')})`);
      params.push(...query.statuses);
    }
    if (query.actedOnFrom !== undefined) {
      where.push('acted_on_at >= ?');
      params.push(query.actedOnFrom);
    }
    if (query.actedOnTo !== undefined) {
      where.push('acted_on_at <= ?');
      params.push(query.actedOnTo);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM scale_recommendations WHERE ${where.join(' AND ')}
         ORDER BY opened_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, query.limit ?? 100) as Record<string, unknown>[];
    return rows.map(recommendationFromRow);
  }

  async pruneOldScaleRecommendations(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return chunkedSqliteDelete(
      this.db,
      'scale_recommendations',
      `${PRUNABLE_RECOMMENDATION} ?`,
      [cutoffTimestamp],
    );
  }

  async getPlacementPolicy(connectionId: string): Promise<PlacementPolicy | null> {
    if (!this.db) throw new Error('Database not initialized');
    return this.readPlacementPolicy(connectionId);
  }

  async listPlacementPolicies(): Promise<PlacementPolicy[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        'SELECT connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop FROM placement_policies ORDER BY connection_id',
      )
      .all() as PlacementPolicyRow[];
    return rows.map((row) => this.placementPolicyOfRow(row));
  }

  private readPlacementPolicy(connectionId: string): PlacementPolicy | null {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        'SELECT connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop FROM placement_policies WHERE connection_id = ?',
      )
      .get(connectionId) as PlacementPolicyRow | undefined;
    return row ? this.placementPolicyOfRow(row) : null;
  }

  private placementPolicyOfRow(row: PlacementPolicyRow): PlacementPolicy {
    const { settings, invalid } = readStoredPlacementSettings(row.policy);
    const optIn = readStoredAutoOptIn(row.auto_opt_in);
    return {
      connectionId: row.connection_id,
      mode: readStoredPlacementMode(row.mode, optIn),
      settings,
      version: row.version,
      updatedAt: row.updated_at,
      ...(invalid ? { invalid } : {}),
      ...(row.paused_at === null || row.paused_at === undefined ? {} : { pausedAt: row.paused_at }),
      ...placementAutoFieldsOf(optIn, readStoredAutoDrop(row.auto_drop)),
    };
  }

  async savePlacementMode(write: PlacementModeWrite): Promise<PlacementModeSaved | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    const optIn = write.autoOptIn ? JSON.stringify(write.autoOptIn) : null;
    return db.transaction((): PlacementModeSaved | null => {
      const replaced = this.readPlacementPolicy(write.connectionId);
      if (write.autoOptIn && (replaced?.version ?? 0) !== write.autoOptIn.policyVersion) {
        return null;
      }
      db.prepare(
        `INSERT INTO placement_policies (connection_id, mode, updated_at, auto_opt_in)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(connection_id) DO UPDATE SET
           mode = excluded.mode,
           updated_at = excluded.updated_at,
           auto_opt_in = CASE WHEN ? THEN excluded.auto_opt_in ELSE auto_opt_in END,
           auto_drop = CASE WHEN ? THEN NULL ELSE auto_drop END`,
      ).run(
        write.connectionId,
        write.mode,
        write.updatedAt,
        optIn,
        write.autoOptIn === undefined ? 0 : 1,
        write.autoOptIn === undefined ? 0 : 1,
      );
      const policy = this.readPlacementPolicy(write.connectionId);
      if (!policy) throw new Error('Placement policy was not saved');
      return { policy, replacedMode: replaced?.mode ?? null };
    }).immediate();
  }

  async savePlacementSettings(
    write: PlacementSettingsWrite,
    expectedVersion: number,
  ): Promise<PlacementPolicy | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    if (write.autoOptInAt === undefined) return this.writePlacementSettings(db, write, expectedVersion);
    return db.transaction((): PlacementPolicy | null => {
      const stored = this.readPlacementPolicy(write.connectionId);
      if ((stored?.autoOptIn?.at ?? null) !== write.autoOptInAt) return null;
      return this.writePlacementSettings(db, write, expectedVersion);
    }).immediate();
  }

  private writePlacementSettings(
    db: Database.Database,
    write: PlacementSettingsWrite,
    expectedVersion: number,
  ): PlacementPolicy | null {
    const policy = JSON.stringify(write.settings);
    const row = (
      expectedVersion === 0
        ? db
            .prepare(
              `INSERT INTO placement_policies (connection_id, mode, policy, version, updated_at)
               VALUES (?, ?, ?, 1, ?)
               ON CONFLICT(connection_id) DO UPDATE SET
                 policy = excluded.policy,
                 version = 1,
                 updated_at = excluded.updated_at
               WHERE placement_policies.version = 0
               RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
            )
            .get(write.connectionId, write.modeIfNew, policy, write.updatedAt)
        : db
            .prepare(
              `UPDATE placement_policies SET policy = ?, version = version + 1, updated_at = ?
               WHERE connection_id = ? AND version = ?
               RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
            )
            .get(policy, write.updatedAt, write.connectionId, expectedVersion)
    ) as PlacementPolicyRow | undefined;
    return row ? this.placementPolicyOfRow(row) : null;
  }

  async savePlacementPause(write: PlacementPauseWrite): Promise<PlacementPauseSaved> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    return db.transaction((): PlacementPauseSaved => {
      const replaced = this.readPlacementPolicy(write.connectionId);
      db.prepare(
        `INSERT INTO placement_policies (connection_id, mode, updated_at, paused_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(connection_id) DO UPDATE SET
           paused_at = CASE WHEN excluded.paused_at IS NULL THEN NULL
                            ELSE COALESCE(paused_at, excluded.paused_at) END,
           updated_at = excluded.updated_at`,
      ).run(write.connectionId, write.modeIfNew, write.updatedAt, write.pausedAt);
      const policy = this.readPlacementPolicy(write.connectionId);
      if (!policy) throw new Error('Placement pause was not saved');
      return { policy, replacedPausedAt: replaced?.pausedAt ?? null };
    }).immediate();
  }

  async pausePlacementAuto(write: PlacementAutoPauseWrite): Promise<PlacementPolicy | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        `UPDATE placement_policies
         SET paused_at = ?, updated_at = ?
         WHERE connection_id = ? AND mode = 'auto' AND paused_at IS NULL
         RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
      )
      .get(write.pausedAt, write.updatedAt, write.connectionId) as PlacementPolicyRow | undefined;
    return row ? this.placementPolicyOfRow(row) : null;
  }

  async dropPlacementAuto(write: PlacementAutoDropWrite): Promise<PlacementPolicy | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        `UPDATE placement_policies
         SET mode = 'approve', auto_opt_in = NULL, auto_drop = ?, updated_at = ?
         WHERE connection_id = ? AND mode = 'auto' AND json_extract(auto_opt_in, '$.at') = ?
           AND (? IS NULL OR version = ?)
         RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
      )
      .get(
        JSON.stringify(write.drop),
        write.updatedAt,
        write.connectionId,
        write.optInAt,
        write.version ?? null,
        write.version ?? null,
      ) as
      | PlacementPolicyRow
      | undefined;
    return row ? this.placementPolicyOfRow(row) : null;
  }

  async createPlacementAction(
    action: PlacementAction,
    steps: PlacementStep[],
  ): Promise<PlacementAction> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    assertPlacementSteps(action, steps);
    const stored = placementActionToCreate(action, Date.now());
    return db.transaction(() => insertPlacementAction(db, stored, steps))();
  }

  async createPlacementActionIfNoneOpen(
    action: PlacementAction,
    steps: PlacementStep[],
    options: PlacementCreateOptions = {},
  ): Promise<PlacementAction | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    assertPlacementSteps(action, steps);
    const stored = placementActionToCreate(action, Date.now());
    return db
      .transaction(() => {
        const taken = db
          .prepare(
            `SELECT 1 FROM placement_actions
           WHERE connection_id = ?
             AND state IN (${PLACEMENT_OPEN_STATES.map(() => '?').join(', ')})
             AND (source_shard_id = ?
               OR (? = 1 AND state <> 'proposed'))
           LIMIT 1`,
          )
          .get(
            action.connectionId,
            ...PLACEMENT_OPEN_STATES,
            action.sourceShardId,
            options.aloneOnConnection === true ? 1 : 0,
          );
        return taken ? null : insertPlacementAction(db, stored, steps);
      })
      .immediate();
  }

  async createPlacementRollback(
    rollback: PlacementAction,
    steps: PlacementStep[],
    link: PlacementRollbackLink,
  ): Promise<{ rollback: PlacementAction; original: PlacementAction } | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    const originalId = rollback.rollbackOf;
    if (originalId === null) {
      throw new Error(`Placement rollback ${rollback.id} rolls back no action`);
    }
    assertPlacementSteps(rollback, steps);
    if (link.from.length === 0) return null;
    const stored = placementActionToCreate(rollback, Date.now());
    return db
      .transaction(() => {
        const row = db
          .prepare(
            `UPDATE placement_actions SET rolled_back_by = ?
             WHERE id = ? AND state IN (${link.from.map(() => '?').join(', ')})
               AND rolled_back_by IS ?
             RETURNING *`,
          )
          .get(rollback.id, originalId, ...link.from, link.rolledBackBy) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return {
          rollback: insertPlacementAction(db, stored, steps),
          original: placementFromRow<PlacementAction>(PLACEMENT_ACTION_COLUMNS, row),
        };
      })
      .immediate();
  }

  async getPlacementAction(
    id: string,
  ): Promise<{ action: PlacementAction; steps: PlacementStep[] } | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    return db.transaction(() => {
      const row = db.prepare('SELECT * FROM placement_actions WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      const steps = db
        .prepare('SELECT * FROM placement_steps WHERE action_id = ? ORDER BY step_index ASC')
        .all(id) as Record<string, unknown>[];
      return {
        action: placementFromRow<PlacementAction>(PLACEMENT_ACTION_COLUMNS, row),
        steps: steps.map((step) => placementFromRow<PlacementStep>(PLACEMENT_STEP_COLUMNS, step)),
      };
    })();
  }

  async listPlacementActions(
    connectionId: string,
    params: PlacementActionListParams,
  ): Promise<PlacementActionPage> {
    if (!this.db) throw new Error('Database not initialized');
    const limit = placementPageLimit(params.limit);
    const where = ['connection_id = ?'];
    const args: unknown[] = [connectionId];
    if (params.states) {
      if (params.states.length === 0) return { items: [], nextCursor: null };
      where.push(`state IN (${params.states.map(() => '?').join(', ')})`);
      args.push(...params.states);
    }
    if (params.startedOnly) where.push('started_at IS NOT NULL');
    if (params.verifiedFrom !== undefined) {
      where.push('verified_at >= ?');
      args.push(params.verifiedFrom);
    }
    if (params.endedFrom !== undefined) {
      where.push('ended_at >= ?');
      args.push(params.endedFrom);
    }
    if (params.openOrEndedFrom !== undefined) {
      where.push('(ended_at IS NULL OR ended_at >= ?)');
      args.push(params.openOrEndedFrom);
    }
    if (params.from !== undefined) {
      where.push('created_at >= ?');
      args.push(params.from);
    }
    if (params.to !== undefined) {
      where.push('created_at <= ?');
      args.push(params.to);
    }
    if (params.cursor) {
      const after = parsePlacementCursor(params.cursor);
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      args.push(after.createdAt, after.createdAt, after.id);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM placement_actions WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...args, limit + 1) as Record<string, unknown>[];
    const items = rows
      .slice(0, limit)
      .map((row) => placementFromRow(PLACEMENT_ACTION_COLUMNS, row));
    return {
      items,
      nextCursor: rows.length > limit ? placementCursor(items[items.length - 1]) : null,
    };
  }

  async listOpenPlacementActions(): Promise<PlacementAction[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT * FROM placement_actions WHERE state NOT IN (${TERMINAL_PLACEHOLDERS})
         ORDER BY created_at ASC`,
      )
      .all(...PLACEMENT_TERMINAL_STATES) as Record<string, unknown>[];
    return rows.map((row) => placementFromRow(PLACEMENT_ACTION_COLUMNS, row));
  }

  async transitionPlacementAction(
    id: string,
    from: readonly PlacementActionState[],
    patch: PlacementActionPatch,
    expect: PlacementActionExpect = {},
  ): Promise<PlacementAction | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    assertPlacementMove(id, from, patch.state);
    if (from.length === 0) return null;
    const set = placementPatchColumns(patch, Date.now());
    const params = [...set.params];
    const assignments = set.columns.map((column) => `${column} = ?`);
    if (set.endStamp !== null) {
      params.push(set.endStamp);
      assignments.push('ended_at = COALESCE(ended_at, ?)');
    }
    const where = ['id = ?', `state IN (${from.map(() => '?').join(', ')})`];
    const whereParams: unknown[] = [id, ...from];
    for (const [column, length] of [
      ['gate_decisions', expect.gateDecisions],
      ['anomaly_event_ids', expect.anomalyEventIds],
    ] as const) {
      if (length === undefined) continue;
      where.push(`json_array_length(${column}) = ?`);
      whereParams.push(length);
    }
    if (expect.rolledBackBy !== undefined) {
      where.push('rolled_back_by IS ?');
      whereParams.push(expect.rolledBackBy);
    }
    if (expect.stepStates !== undefined) {
      const states = expect.stepStates;
      where.push('(SELECT COUNT(*) FROM placement_steps s WHERE s.action_id = placement_actions.id) = ?');
      whereParams.push(states.length);
      where.push(
        `NOT EXISTS (SELECT 1 FROM placement_steps s WHERE s.action_id = placement_actions.id
          AND (s.step_index || ':' || s.state) NOT IN (${states.length === 0 ? "''" : states.map(() => '?').join(', ')}))`,
      );
      whereParams.push(...states);
    }
    if (patch.state === 'approved') {
      const running = PLACEMENT_OPEN_STATES.filter((state) => state !== 'proposed');
      where.push(
        `NOT EXISTS (SELECT 1 FROM placement_actions other
          WHERE other.connection_id = placement_actions.connection_id
            AND other.id <> placement_actions.id AND other.mode_at_creation = 'auto'
            AND other.state IN (${running.map(() => '?').join(', ')}))`,
      );
      whereParams.push(...running);
    }
    try {
      return db.transaction(() => {
        const row = db
          .prepare(
            `UPDATE placement_actions SET ${assignments.join(', ')}
             WHERE ${where.join(' AND ')}
             RETURNING *`,
          )
          .get(...params, ...whereParams) as Record<string, unknown> | undefined;
        if (!row) return null;
        const action = placementFromRow<PlacementAction>(PLACEMENT_ACTION_COLUMNS, row);
        if (action.state === 'running') {
          const nodeIds = placementNodesToLock(action);
          const rolledBack =
            action.kind !== 'rollback' || action.rollbackOf === null
              ? undefined
              : (db
                  .prepare('SELECT state FROM placement_actions WHERE id = ?')
                  .get(action.rollbackOf) as { state: string } | undefined);
          const handedFrom = rolledBack?.state === 'rolling_back' ? action.rollbackOf : null;
          const acquiredAt = action.startedAt ?? Date.now();
          const take = db.prepare(
            `INSERT INTO placement_locks (node_id, action_id, acquired_at) VALUES (?, ?, ?)
             ON CONFLICT(node_id) DO UPDATE SET action_id = excluded.action_id
             WHERE placement_locks.action_id = ?`,
          );
          const holderOf = db.prepare('SELECT action_id FROM placement_locks WHERE node_id = ?');
          for (const nodeId of nodeIds) {
            take.run(nodeId, id, acquiredAt, handedFrom);
            const holder = holderOf.get(nodeId) as { action_id: string };
            if (holder.action_id !== id) throw new PlacementLockTaken();
          }
        }
        if (PLACEMENT_TERMINAL_STATES.includes(action.state)) {
          const original =
            action.kind !== 'rollback' || action.rollbackOf === null
              ? undefined
              : (db
                  .prepare('SELECT * FROM placement_actions WHERE id = ?')
                  .get(action.rollbackOf) as Record<string, unknown> | undefined);
          if (original && holdsPlacementLocks(original.state)) {
            const { clusterNodes } = placementFromRow<PlacementAction>(
              PLACEMENT_ACTION_COLUMNS,
              original,
            );
            const handBack = db.prepare(
              'UPDATE placement_locks SET action_id = ? WHERE action_id = ? AND node_id = ?',
            );
            for (const nodeId of new Set(clusterNodes)) handBack.run(action.rollbackOf, id, nodeId);
          }
          db.prepare('DELETE FROM placement_locks WHERE action_id = ?').run(id);
        }
        return action;
      })();
    } catch (error) {
      if (lostPlacementStart(error, patch.state)) return null;
      throw error;
    }
  }

  async updatePlacementStep(
    actionId: string,
    index: number,
    from: readonly PlacementStepState[] | null,
    patch: PlacementStepPatch,
    claim?: PlacementStepClaimHeld,
  ): Promise<PlacementStep | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    if (from && from.length === 0) return null;
    const set = placementColumns<PlacementStep>(PLACEMENT_STEP_COLUMNS, patch, [
      'actionId',
      'index',
      'sourceNodeId',
      'targetNodeId',
    ]);
    const assignments = set.columns.length
      ? set.columns.map((column) => `${column} = ?`).join(', ')
      : 'state = state';
    const stateCheck = from ? ` AND state IN (${from.map(() => '?').join(', ')})` : '';
    const claimCheck = claim ? ' AND claim_order IS ? AND sending_at IS ?' : '';
    const row = db
      .prepare(
        `UPDATE placement_steps SET ${assignments}
         WHERE action_id = ? AND step_index = ?${stateCheck}${claimCheck}
         RETURNING *`,
      )
      .get(
        ...set.params,
        actionId,
        index,
        ...(from ?? []),
        ...(claim ? [claim.claimOrder, claim.sendingAt] : []),
      ) as Record<string, unknown> | undefined;
    return row ? placementFromRow(PLACEMENT_STEP_COLUMNS, row) : null;
  }

  async claimPlacementStep(
    actionId: string,
    index: number,
    claim: PlacementStepClaim,
  ): Promise<PlacementStep | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        `UPDATE placement_steps
         SET state = 'sending', jobs_before = ?, sending_at = ?,
           claim_order = (SELECT COALESCE(MAX(claim_order), 0) + 1 FROM placement_steps)
         WHERE action_id = ? AND step_index = ? AND state = 'planned'
           AND (? = 0 OR NOT EXISTS (
             SELECT 1 FROM placement_policies p
             JOIN placement_actions a ON a.connection_id = p.connection_id
             WHERE a.id = placement_steps.action_id AND p.mode <> 'auto'))
         RETURNING *`,
      )
      .get(
        claim.jobsBefore === null ? null : JSON.stringify(claim.jobsBefore),
        claim.sendingAt,
        actionId,
        index,
        claim.requireAuto ? 1 : 0,
      ) as Record<string, unknown> | undefined;
    return row ? placementFromRow(PLACEMENT_STEP_COLUMNS, row) : null;
  }

  async freeOrphanedPlacementLocks(): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return this.db
      .prepare(
        `DELETE FROM placement_locks WHERE action_id NOT IN (
           SELECT id FROM placement_actions WHERE state NOT IN (${TERMINAL_PLACEHOLDERS})
         ) AND action_id NOT LIKE 'act:%'`,
      )
      .run(...PLACEMENT_TERMINAL_STATES).changes;
  }

  async placementStepsSince(connectionId: string, since: number): Promise<PlacementStepRead[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT s.*, a.source_shard_id AS action_source_shard_id FROM placement_steps s
         JOIN placement_actions a ON a.id = s.action_id
         WHERE a.connection_id = ? AND s.sending_at IS NOT NULL
           AND (s.sending_at >= ? OR s.ended_at IS NULL OR s.ended_at >= ?)
         ORDER BY s.action_id, s.step_index`,
      )
      .all(connectionId, since, since) as Record<string, unknown>[];
    return rows.map((row) => placementStepReadOf(row));
  }

  async prunePlacementActions(before: number): Promise<number> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    const ended = `SELECT id FROM placement_actions
      WHERE state IN (${TERMINAL_PLACEHOLDERS}) AND ended_at IS NOT NULL AND ended_at < ?`;
    return db.transaction(() => {
      db.prepare(`DELETE FROM placement_steps WHERE action_id IN (${ended})`).run(
        ...PLACEMENT_TERMINAL_STATES,
        before,
      );
      return db
        .prepare(`DELETE FROM placement_actions WHERE id IN (${ended})`)
        .run(...PLACEMENT_TERMINAL_STATES, before).changes;
    })();
  }

  async getActionModes(connectionId: string): Promise<ActionModeRecord[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db.prepare(ACTION_MODES_OF_CONNECTION('?')).all(connectionId) as Record<
      string,
      unknown
    >[];
    return rows.map(actionModeFromRow);
  }

  async saveActionMode(
    connectionId: string,
    kind: string,
    mode: ActionMode,
    updatedAt: number,
    autoOptIn: ActionAutoOptIn | null = null,
  ): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO action_modes (connection_id, kind, mode, updated_at,
           auto_opt_in_at, auto_opt_in_user, auto_opt_in_email, auto_opt_in_host, auto_opt_in_port,
           auto_drop_reason, auto_drop_detail, auto_drop_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
         ON CONFLICT(connection_id, kind) DO UPDATE SET
           mode = excluded.mode,
           updated_at = excluded.updated_at,
           auto_opt_in_at = excluded.auto_opt_in_at,
           auto_opt_in_user = excluded.auto_opt_in_user,
           auto_opt_in_email = excluded.auto_opt_in_email,
           auto_opt_in_host = excluded.auto_opt_in_host,
           auto_opt_in_port = excluded.auto_opt_in_port,
           auto_drop_reason = NULL,
           auto_drop_detail = NULL,
           auto_drop_at = NULL`,
      )
      .run(
        connectionId,
        kind,
        mode,
        updatedAt,
        autoOptIn?.at ?? null,
        autoOptIn?.userId ?? null,
        autoOptIn?.email ?? null,
        autoOptIn?.host ?? null,
        autoOptIn?.port ?? null,
      );
  }

  async dropActionAuto(
    connectionId: string,
    kind: string,
    optInAt: number,
    drop: ActionAutoDrop,
  ): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const changed = this.db
      .prepare(
        `UPDATE action_modes SET mode = 'approve', updated_at = ?,
           auto_opt_in_at = NULL, auto_opt_in_user = NULL, auto_opt_in_email = NULL,
           auto_opt_in_host = NULL, auto_opt_in_port = NULL,
           auto_drop_reason = ?, auto_drop_detail = ?, auto_drop_at = ?
         WHERE connection_id = ? AND kind = ? AND mode = 'auto' AND auto_opt_in_at = ?`,
      )
      .run(drop.at, drop.reason, drop.detail, drop.at, connectionId, kind, optInAt).changes;
    return changed > 0;
  }

  async createActionIfNoneOpen(action: Action): Promise<Action | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    assertNewAction(action);
    const values = actionColumns(action);
    try {
      return db
        .transaction(() => {
          const taken = db
            .prepare(
              `SELECT 1 FROM actions
               WHERE connection_id = ? AND kind = ? AND finding_key = ?
                 AND state IN ('proposed', 'approved', 'running')
               LIMIT 1`,
            )
            .get(action.connectionId, action.kind, action.findingKey);
          if (taken) return null;
          const row = db
            .prepare(
              `INSERT INTO actions (${values.columns.join(', ')})
               VALUES (${values.columns.map(() => '?').join(', ')})
               RETURNING *`,
            )
            .get(...values.params) as Record<string, unknown>;
          return actionFromRow(row);
        })
        .immediate();
    } catch (error) {
      if (openActionTaken(error)) return null;
      throw error;
    }
  }

  async getAction(id: string): Promise<Action | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM actions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? actionFromRow(row) : null;
  }

  async listActions(connectionId: string | null, params: ActionListParams): Promise<ActionPage> {
    if (!this.db) throw new Error('Database not initialized');
    const limit = actionPageLimit(params.limit);
    const where: string[] = [];
    const args: unknown[] = [];
    if (connectionId !== null) {
      where.push('connection_id = ?');
      args.push(connectionId);
    }
    for (const [column, values] of [
      ['state', params.states],
      ['kind', params.kinds],
    ] as const) {
      if (!values) continue;
      if (values.length === 0) return { items: [], nextCursor: null };
      where.push(`${column} IN (${values.map(() => '?').join(', ')})`);
      args.push(...values);
    }
    if (params.findingKey !== undefined) {
      where.push('finding_key = ?');
      args.push(params.findingKey);
    }
    if (params.createdFrom !== undefined) {
      where.push('created_at >= ?');
      args.push(params.createdFrom);
    }
    if (params.cursor) {
      const after = parseActionCursor(params.cursor);
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      args.push(after.createdAt, after.createdAt, after.id);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...args, limit + 1) as Record<string, unknown>[];
    const page = rows.slice(0, limit);
    this.endUnreadableActions(unreadableActionsToEnd(page, Date.now()));
    return {
      items: actionsFromRows(page),
      nextCursor: rows.length > limit ? actionRowCursor(page[page.length - 1]) : null,
    };
  }

  private endUnreadableActions(entries: readonly UnreadableAction[]): void {
    const db = this.db;
    if (!db || entries.length === 0) return;
    const read = db.prepare('SELECT * FROM actions WHERE id = ?');
    const end = db.prepare(
      `UPDATE actions SET state = ?, ended_at = COALESCE(ended_at, ?), message = ?
       WHERE id = ? AND state IN ('proposed', 'approved', 'running')`,
    );
    const free = db.prepare('DELETE FROM placement_locks WHERE action_id = ?');
    // Immediate, so no other writer can commit between the re-read and the update.
    db.transaction(() => {
      for (const entry of entries) {
        // The row is read again here: it may have ended or been rewritten since it was listed.
        const row = read.get(entry.id) as Record<string, unknown> | undefined;
        if (!row || !isActionOpen(row.state as ActionState) || actionRowReadable(row)) continue;
        end.run(entry.end, Date.now(), ACTION_UNREADABLE_MESSAGE, entry.id);
        free.run(entry.id);
      }
    }).immediate();
  }

  async listOpenActions(): Promise<Action[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT * FROM actions WHERE state IN ('proposed', 'approved', 'running')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Record<string, unknown>[];
    this.endUnreadableActions(unreadableActionsToEnd(rows, Date.now()));
    return actionsFromRows(rows);
  }

  async transitionAction(
    id: string,
    from: readonly ActionState[],
    patch: ActionPatch,
  ): Promise<Action | null> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    assertActionMove(id, from, patch.state);
    if (from.length === 0) return null;
    const set = actionPatchColumns(patch, Date.now());
    const params = [...set.params];
    const assignments = set.columns.map((column) => `${column} = ?`);
    if (set.endStamp !== null) {
      params.push(set.endStamp);
      assignments.push('ended_at = COALESCE(ended_at, ?)');
    }
    try {
      return db.transaction(() => {
        const row = db
          .prepare(
            `UPDATE actions SET ${assignments.join(', ')}
             WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})
             RETURNING *`,
          )
          .get(...params, id, ...from) as Record<string, unknown> | undefined;
        if (!row) return null;
        const action = actionFromRow(row);
        if (action.state === 'running') {
          const acquiredAt = action.startedAt ?? Date.now();
          const take = db.prepare(
            `INSERT INTO placement_locks (node_id, action_id, acquired_at) VALUES (?, ?, ?)
             ON CONFLICT(node_id) DO NOTHING`,
          );
          const holderOf = db.prepare('SELECT action_id FROM placement_locks WHERE node_id = ?');
          for (const nodeId of actionNodesToLock(action)) {
            take.run(nodeId, id, acquiredAt);
            const holder = holderOf.get(nodeId) as { action_id: string };
            if (holder.action_id !== id) throw new ActionLockTaken();
          }
        }
        if (ACTION_TERMINAL_STATES.includes(action.state)) {
          db.prepare('DELETE FROM placement_locks WHERE action_id = ?').run(id);
        }
        return action;
      })();
    } catch (error) {
      if (lostActionStart(error, patch.state, from)) return null;
      throw error;
    }
  }

  async getNodeLockHolders(nodeIds: readonly string[]): Promise<Record<string, string>> {
    if (!this.db) throw new Error('Database not initialized');
    if (nodeIds.length === 0) return {};
    const rows = this.db
      .prepare(
        `SELECT node_id, action_id FROM placement_locks
         WHERE node_id IN (${nodeIds.map(() => '?').join(', ')})`,
      )
      .all(...nodeIds) as { node_id: string; action_id: string }[];
    return Object.fromEntries(rows.map((row) => [row.node_id, row.action_id]));
  }

  async freeOrphanedActionLocks(): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return this.db
      .prepare(
        `DELETE FROM placement_locks WHERE action_id LIKE ? AND action_id NOT IN (
           SELECT id FROM actions WHERE state = 'running'
         )`,
      )
      .run(ACTION_LOCK_PREFIX_PATTERN).changes;
  }

  async pruneActions(before: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return this.db
      .prepare(
        `DELETE FROM actions
         WHERE state NOT IN ('proposed', 'approved', 'running')
           AND ended_at IS NOT NULL AND ended_at < ?`,
      )
      .run(before).changes;
  }

  async listActionIgnores(connectionId: string, kind?: string): Promise<ActionIgnore[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT * FROM action_ignores WHERE connection_id = ? AND (? IS NULL OR kind = ?)
         ORDER BY created_at, ignore_key`,
      )
      .all(connectionId, kind ?? null, kind ?? null) as Record<string, unknown>[];
    return rows.map(actionIgnoreFromRow);
  }

  async addActionIgnore(ignore: ActionIgnore): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const inserted = this.db
      .prepare(
        `INSERT INTO action_ignores (connection_id, kind, ignore_key, created_at, created_by)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(connection_id, kind, ignore_key) DO NOTHING`,
      )
      .run(ignore.connectionId, ignore.kind, ignore.key, ignore.createdAt, ignore.createdBy);
    return inserted.changes > 0;
  }

  async removeActionIgnore(connectionId: string, kind: string, key: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const deleted = this.db
      .prepare('DELETE FROM action_ignores WHERE connection_id = ? AND kind = ? AND ignore_key = ?')
      .run(connectionId, kind, key);
    return deleted.changes > 0;
  }

  private kvCacheSnapshotFromRow(r: Record<string, any>): KvCacheFootprintSnapshot {
    return {
      connectionId: r.connection_id,
      timestamp: r.timestamp,
      detected: r.detected === 1,
      layout: r.layout,
      scannedKeys: r.scanned_keys,
      matchedKeys: r.matched_keys,
      sampledKeys: r.sampled_keys,
      scanComplete: r.scan_complete === 1,
      primariesScanned: r.primaries_scanned,
      primariesTotal: r.primaries_total,
      chunksEst: r.chunks_est,
      bytesEst: r.bytes_est,
      usedMemory: r.used_memory,
      maxmemory: r.maxmemory,
      maxmemoryPolicy: r.maxmemory_policy,
      lmcacheMemoryShare: r.lmcache_memory_share,
      noTtlRatio: r.no_ttl_ratio,
      orphanRatio: r.orphan_ratio,
      evictedKeysDelta: r.evicted_keys_delta,
      evictedKeysIntervalMs: r.evicted_keys_interval_ms ?? null,
      otherDbs: JSON.parse(r.other_dbs) as number[],
      perModel: JSON.parse(r.per_model) as KvCacheModelFootprint[],
    };
  }

  private kvCacheSampleFromRow(r: Record<string, any>): KvCacheEngineSample {
    return {
      engineId: r.engine_id,
      connectionId: r.connection_id,
      modelName: r.model_name,
      timestamp: r.timestamp,
      requestedTokens: r.requested_tokens,
      hitTokens: r.hit_tokens,
      lookupTokens: r.lookup_tokens,
      lookupHits: r.lookup_hits,
      remoteReadBytes: r.remote_read_bytes,
      remoteWriteBytes: r.remote_write_bytes,
      remoteReadRequests: r.remote_read_requests,
      remoteWriteRequests: r.remote_write_requests,
      remotePingErrors: r.remote_ping_errors,
    };
  }

  private kvCacheEngineFromRow(r: Record<string, any>): StoredKvCacheEngine {
    return {
      id: r.id,
      connectionId: r.connection_id,
      name: r.name,
      source: r.source,
      scrapeUrl: r.scrape_url,
      scrapeAuthHeader: r.scrape_auth_header,
      scrapeAuthEncrypted: r.scrape_auth_encrypted === 1,
      otlpEngineId: r.otlp_engine_id,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      lastError: r.last_error,
    };
  }

  async saveKvCacheFootprintSnapshot(s: KvCacheFootprintSnapshot): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO kv_cache_footprint_snapshots
          (connection_id, timestamp, detected, layout, scanned_keys, matched_keys, sampled_keys,
           scan_complete, primaries_scanned, primaries_total, chunks_est, bytes_est, used_memory, maxmemory,
           maxmemory_policy, lmcache_memory_share, no_ttl_ratio, orphan_ratio, evicted_keys_delta, evicted_keys_interval_ms,
           other_dbs, per_model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.connectionId,
        s.timestamp,
        s.detected ? 1 : 0,
        s.layout,
        s.scannedKeys,
        s.matchedKeys,
        s.sampledKeys,
        s.scanComplete ? 1 : 0,
        s.primariesScanned,
        s.primariesTotal,
        s.chunksEst,
        s.bytesEst,
        s.usedMemory,
        s.maxmemory,
        s.maxmemoryPolicy,
        s.lmcacheMemoryShare,
        s.noTtlRatio,
        s.orphanRatio,
        s.evictedKeysDelta,
        s.evictedKeysIntervalMs,
        JSON.stringify(s.otherDbs),
        JSON.stringify(s.perModel),
      );
  }

  async getKvCacheFootprintSnapshots(
    query: KvCacheFootprintQuery,
  ): Promise<KvCacheFootprintSnapshot[]> {
    if (!this.db) throw new Error('Database not initialized');
    const from = query.from ?? 0;
    const range = [query.connectionId, from, query.to ?? Number.MAX_SAFE_INTEGER];
    const limit = query.limit ?? 2000;
    const rows = (
      query.bucketMs
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM (
                   SELECT *, ROW_NUMBER() OVER (
                     PARTITION BY CAST((timestamp - ?) / ? AS INTEGER) ORDER BY timestamp DESC, id DESC
                   ) AS bucket_rank
                   FROM kv_cache_footprint_snapshots
                   WHERE connection_id = ? AND timestamp >= ? AND timestamp <= ?
                 ) WHERE bucket_rank = 1
                 ORDER BY timestamp DESC, id DESC LIMIT ?
               ) ORDER BY timestamp ASC, id ASC`,
            )
            .all(from, Math.ceil(query.bucketMs), ...range, limit)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM kv_cache_footprint_snapshots
                 WHERE connection_id = ? AND timestamp >= ? AND timestamp <= ?
                 ORDER BY timestamp DESC, id DESC LIMIT ?
               ) ORDER BY timestamp ASC, id ASC`,
            )
            .all(...range, limit)
    ) as Record<string, any>[];
    return rows.map((r) => this.kvCacheSnapshotFromRow(r));
  }

  async pruneOldKvCacheFootprintSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'kv_cache_footprint_snapshots',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }
    return chunkedSqliteDelete(this.db, 'kv_cache_footprint_snapshots', 'timestamp < ?', [
      cutoffTimestamp,
    ]);
  }

  async saveKvCacheEngineSamples(samples: KvCacheEngineSample[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const insert = this.db.prepare(
      `INSERT INTO kv_cache_engine_samples
        (engine_id, connection_id, model_name, timestamp, requested_tokens, hit_tokens, lookup_tokens,
         lookup_hits, remote_read_bytes, remote_write_bytes, remote_read_requests, remote_write_requests,
         remote_ping_errors)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAll = this.db.transaction((rows: KvCacheEngineSample[]) => {
      for (const s of rows) {
        insert.run(
          s.engineId,
          s.connectionId,
          s.modelName,
          s.timestamp,
          s.requestedTokens,
          s.hitTokens,
          s.lookupTokens,
          s.lookupHits,
          s.remoteReadBytes,
          s.remoteWriteBytes,
          s.remoteReadRequests,
          s.remoteWriteRequests,
          s.remotePingErrors,
        );
      }
    });
    insertAll(samples);
  }

  async getKvCacheEngineSamples(query: KvCacheSampleQuery): Promise<KvCacheEngineSample[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (query.bucketMs)
      return this.getBucketedKvCacheEngineSamples(query, Math.ceil(query.bucketMs));
    const { where, params } = this.kvCacheSampleFilter(query);
    params.push(query.limit ?? 50_000);
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM kv_cache_engine_samples WHERE ${where.join(' AND ')}
           ORDER BY timestamp DESC, id DESC LIMIT ?
         ) ORDER BY timestamp ASC, id ASC`,
      )
      .all(...params) as Record<string, any>[];
    return rows.map((r) => this.kvCacheSampleFromRow(r));
  }

  private getBucketedKvCacheEngineSamples(
    query: KvCacheSampleQuery,
    bucketMs: number,
  ): KvCacheEngineSample[] {
    const { where, params } = this.kvCacheSampleFilter(query);
    const sums = KV_CACHE_SAMPLE_COUNTER_COLUMNS.map(
      (column) => `SUM(${column}) AS ${column}`,
    ).join(', ');
    const rows = this.db!.prepare(
      `SELECT * FROM (
           SELECT engine_id, connection_id, model_name, (timestamp / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ts, ${sums}
           FROM kv_cache_engine_samples WHERE ${where.join(' AND ')}
           GROUP BY engine_id, connection_id, model_name, bucket_ts
           ORDER BY bucket_ts DESC, engine_id DESC, model_name DESC LIMIT ?
         ) ORDER BY bucket_ts ASC, engine_id ASC, model_name ASC`,
    ).all(bucketMs, bucketMs, ...params, query.limit ?? 50_000) as Record<string, any>[];
    return rows.map((r) => this.kvCacheSampleFromRow({ ...r, timestamp: r.bucket_ts }));
  }

  async getKvCacheSampleTotals(
    query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>,
  ): Promise<KvCacheSampleTotals> {
    if (!this.db) throw new Error('Database not initialized');
    const { where, params } = this.kvCacheSampleFilter(query);
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(requested_tokens), 0) AS requested, COALESCE(SUM(hit_tokens), 0) AS hit
         FROM kv_cache_engine_samples WHERE ${where.join(' AND ')}`,
      )
      .get(...params) as { requested: number; hit: number };
    return { requestedTokens: Number(row.requested), hitTokens: Number(row.hit) };
  }

  private kvCacheSampleFilter(query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>): {
    where: string[];
    params: unknown[];
  } {
    const where = ['connection_id = ?', 'timestamp >= ?', 'timestamp <= ?'];
    const params: unknown[] = [
      query.connectionId,
      query.from ?? 0,
      query.to ?? Number.MAX_SAFE_INTEGER,
    ];
    if (query.engineId !== undefined) {
      where.push('engine_id = ?');
      params.push(query.engineId);
    }
    if (query.modelName !== undefined) {
      where.push('model_name = ?');
      params.push(query.modelName);
    }
    return { where, params };
  }

  async pruneOldKvCacheEngineSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'kv_cache_engine_samples',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }
    return chunkedSqliteDelete(this.db, 'kv_cache_engine_samples', 'timestamp < ?', [
      cutoffTimestamp,
    ]);
  }

  async deleteKvCacheEngineSamples(engineId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await chunkedSqliteDelete(this.db, 'kv_cache_engine_samples', 'engine_id = ?', [engineId]);
  }

  async saveKvCacheEngine(e: StoredKvCacheEngine): Promise<StoredKvCacheEngine> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        `INSERT INTO kv_cache_engines
          (id, connection_id, name, source, scrape_url, scrape_auth_header, scrape_auth_encrypted,
           otlp_engine_id, enabled, created_at, last_seen_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           scrape_url = excluded.scrape_url,
           scrape_auth_header = excluded.scrape_auth_header,
           scrape_auth_encrypted = excluded.scrape_auth_encrypted,
           otlp_engine_id = excluded.otlp_engine_id,
           enabled = excluded.enabled,
           last_seen_at = excluded.last_seen_at,
           last_error = excluded.last_error
         RETURNING *`,
      )
      .get(
        e.id,
        e.connectionId,
        e.name,
        e.source,
        e.scrapeUrl,
        e.scrapeAuthHeader,
        e.scrapeAuthEncrypted ? 1 : 0,
        e.otlpEngineId,
        e.enabled ? 1 : 0,
        e.createdAt,
        e.lastSeenAt,
        e.lastError,
      ) as Record<string, any>;
    return this.kvCacheEngineFromRow(row);
  }

  async getKvCacheEngines(connectionId?: string): Promise<StoredKvCacheEngine[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = (
      connectionId === undefined
        ? this.db.prepare('SELECT * FROM kv_cache_engines ORDER BY created_at ASC').all()
        : this.db
            .prepare(
              'SELECT * FROM kv_cache_engines WHERE connection_id = ? ORDER BY created_at ASC',
            )
            .all(connectionId)
    ) as Record<string, any>[];
    return rows.map((r) => this.kvCacheEngineFromRow(r));
  }

  async getKvCacheEngine(id: string): Promise<StoredKvCacheEngine | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM kv_cache_engines WHERE id = ?').get(id) as
      | Record<string, any>
      | undefined;
    return row ? this.kvCacheEngineFromRow(row) : null;
  }

  async deleteKvCacheEngine(id: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    return this.db.prepare('DELETE FROM kv_cache_engines WHERE id = ?').run(id).changes > 0;
  }

  async getKvCacheSettings(connectionId: string): Promise<KvCacheSettings | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare('SELECT * FROM kv_cache_settings WHERE connection_id = ?')
      .get(connectionId) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      connectionId: row.connection_id,
      hitRateAlertEnabled: row.hit_rate_alert_enabled === 1,
      hitRateThreshold: row.hit_rate_threshold,
      evictionAlertEnabled: row.eviction_alert_enabled === 1,
      updatedAt: row.updated_at,
    };
  }

  async saveKvCacheSettings(settings: KvCacheSettings): Promise<KvCacheSettings> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO kv_cache_settings (connection_id, hit_rate_alert_enabled, hit_rate_threshold, eviction_alert_enabled, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(connection_id) DO UPDATE SET
           hit_rate_alert_enabled = excluded.hit_rate_alert_enabled,
           hit_rate_threshold = excluded.hit_rate_threshold,
           eviction_alert_enabled = excluded.eviction_alert_enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        settings.connectionId,
        settings.hitRateAlertEnabled ? 1 : 0,
        settings.hitRateThreshold,
        settings.evictionAlertEnabled ? 1 : 0,
        settings.updatedAt,
      );
    return settings;
  }

  async deleteKvCacheConnectionData(connectionId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    for (const table of [
      'kv_cache_footprint_snapshots',
      'kv_cache_engine_samples',
      'kv_cache_engines',
      'kv_cache_settings',
    ]) {
      await chunkedSqliteDelete(this.db, table, 'connection_id = ?', [connectionId]);
    }
  }

  private mapSessionNamespaceRow(row: {
    id: string;
    connection_id: string;
    name: string;
    pattern: string;
    preset: string;
    custom_schema: string | null;
    oversize_threshold_bytes: number;
    created_at: number;
    updated_at: number;
  }): SessionNamespace {
    return {
      id: row.id,
      connectionId: row.connection_id,
      name: row.name,
      pattern: row.pattern,
      preset: row.preset as SessionNamespace['preset'],
      customSchema: row.custom_schema ? JSON.parse(row.custom_schema) : null,
      oversizeThresholdBytes: row.oversize_threshold_bytes,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async listSessionNamespaces(connectionId: string): Promise<SessionNamespace[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        'SELECT * FROM session_explorer_namespaces WHERE connection_id = ? ORDER BY created_at ASC, id ASC',
      )
      .all(connectionId) as Parameters<SqliteAdapter['mapSessionNamespaceRow']>[0][];
    return rows.map((row) => this.mapSessionNamespaceRow(row));
  }

  async getSessionNamespace(connectionId: string, id: string): Promise<SessionNamespace | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare('SELECT * FROM session_explorer_namespaces WHERE connection_id = ? AND id = ?')
      .get(connectionId, id) as Parameters<SqliteAdapter['mapSessionNamespaceRow']>[0] | undefined;
    return row ? this.mapSessionNamespaceRow(row) : null;
  }

  async saveSessionNamespace(ns: SessionNamespace): Promise<SessionNamespace> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO session_explorer_namespaces
           (id, connection_id, name, pattern, preset, custom_schema, oversize_threshold_bytes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           pattern = excluded.pattern,
           preset = excluded.preset,
           custom_schema = excluded.custom_schema,
           oversize_threshold_bytes = excluded.oversize_threshold_bytes,
           updated_at = excluded.updated_at
         WHERE session_explorer_namespaces.connection_id = excluded.connection_id`,
      )
      .run(
        ns.id,
        ns.connectionId,
        ns.name,
        ns.pattern,
        ns.preset,
        ns.customSchema ? JSON.stringify(ns.customSchema) : null,
        ns.oversizeThresholdBytes,
        ns.createdAt,
        ns.updatedAt,
      );
    const saved = await this.getSessionNamespace(ns.connectionId, ns.id);
    if (!saved) throw new Error('Session namespace id belongs to another connection');
    return saved;
  }

  async deleteSessionNamespace(connectionId: string, id: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db
      .prepare('DELETE FROM session_explorer_namespaces WHERE connection_id = ? AND id = ?')
      .run(connectionId, id);
    return result.changes > 0;
  }

  // Command Stats Sample Methods
  async saveCommandStatsSamples(
    samples: Omit<StoredCommandStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || samples.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO command_stats_samples
        (id, connection_id, command,
         calls_total, usec_total, usec_per_call, rejected_calls, failed_calls,
         calls_delta, usec_delta, interval_ms, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const s of samples) {
        const result = stmt.run(
          randomUUID(),
          connId,
          s.command,
          s.callsTotal,
          s.usecTotal,
          s.usecPerCall,
          s.rejectedCalls,
          s.failedCalls,
          s.callsDelta,
          s.usecDelta,
          s.intervalMs,
          s.capturedAt,
        );
        count += result.changes;
      }
    });
    transaction(connectionId);

    return count;
  }

  async getCommandStatsHistory(
    options: CommandStatsHistoryQueryOptions,
  ): Promise<StoredCommandStatsSample[]> {
    if (!this.db) throw new Error('Database not initialized');

    const rows = this.db
      .prepare(
        `SELECT id, connection_id, command,
                calls_total, usec_total, usec_per_call, rejected_calls, failed_calls,
                calls_delta, usec_delta, interval_ms, captured_at
         FROM command_stats_samples
         WHERE connection_id = ? AND command = ? AND captured_at >= ? AND captured_at <= ?
         ORDER BY captured_at ASC
         LIMIT ?`,
      )
      .all(
        options.connectionId,
        options.command,
        options.startTime,
        options.endTime,
        options.limit ?? 10_000,
      ) as any[];

    return rows.map((row) => ({
      id: row.id,
      connectionId: row.connection_id,
      command: row.command,
      callsTotal: row.calls_total,
      usecTotal: row.usec_total,
      usecPerCall: row.usec_per_call,
      rejectedCalls: row.rejected_calls,
      failedCalls: row.failed_calls,
      callsDelta: row.calls_delta,
      usecDelta: row.usec_delta,
      intervalMs: row.interval_ms,
      capturedAt: row.captured_at,
    }));
  }

  async pruneOldCommandStatsSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'command_stats_samples',
        'captured_at < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'command_stats_samples', 'captured_at < ?', [
      cutoffTimestamp,
    ]);
  }

  // Latency Stats Sample Methods (INFO latencystats)
  async saveLatencyStatsSamples(
    samples: Omit<StoredLatencyStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || samples.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO latency_stats_samples
        (id, connection_id, command, p50_us, p99_us, p999_us, server_version, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const s of samples) {
        const result = stmt.run(
          randomUUID(),
          connId,
          s.command,
          s.p50Us,
          s.p99Us,
          s.p999Us,
          s.serverVersion,
          s.capturedAt,
        );
        count += result.changes;
      }
    });
    transaction(connectionId);

    return count;
  }

  async getLatencyStatsHistory(
    options: LatencyStatsHistoryQueryOptions,
  ): Promise<StoredLatencyStatsSample[]> {
    if (!this.db) throw new Error('Database not initialized');

    const commandFilter = options.command ? 'AND command = ?' : '';
    const params: (string | number)[] = [options.connectionId];
    if (options.command) params.push(options.command);
    params.push(options.startTime, options.endTime, options.limit ?? 10_000);

    // Keep the most-recent `limit` rows PER COMMAND (ROW_NUMBER partitioned by command), then
    // return them ascending. A single global LIMIT would split its budget across all commands,
    // starving per-command baselines on busy instances; DESC inside the partition keeps the
    // newest rows (the guard relies on freshness/version/consecutive logic). With a command
    // filter the partition is that one command, so behaviour is unchanged.
    const rows = this.db
      .prepare(
        `SELECT id, connection_id, command, p50_us, p99_us, p999_us, server_version, captured_at
         FROM (
           SELECT id, connection_id, command, p50_us, p99_us, p999_us, server_version, captured_at,
                  ROW_NUMBER() OVER (PARTITION BY command ORDER BY captured_at DESC) AS rn
           FROM latency_stats_samples
           WHERE connection_id = ? ${commandFilter} AND captured_at >= ? AND captured_at <= ?
         )
         WHERE rn <= ?
         ORDER BY captured_at ASC`,
      )
      .all(...params) as any[];

    return rows.map((row) => ({
      id: row.id,
      connectionId: row.connection_id,
      command: row.command,
      p50Us: row.p50_us,
      p99Us: row.p99_us,
      p999Us: row.p999_us,
      serverVersion: row.server_version,
      capturedAt: row.captured_at,
    }));
  }

  async pruneOldLatencyStatsSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'latency_stats_samples',
        'captured_at < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'latency_stats_samples', 'captured_at < ?', [
      cutoffTimestamp,
    ]);
  }

  async saveReplicationDivergenceWindows(
    windows: Omit<StoredReplicationDivergenceWindow, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    if (windows.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO replication_divergence_windows
        (id, connection_id, replica_addr, window_start, window_end, gap_bytes, bytes_per_sec, seconds_behind,
         replica_gap_bytes, replica_view)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const w of windows) {
        count += stmt.run(
          randomUUID(),
          connId,
          w.replicaAddr,
          w.windowStart,
          w.windowEnd,
          w.gapBytes,
          w.bytesPerSec,
          w.secondsBehind,
          w.replicaGapBytes,
          w.replicaView,
        ).changes;
      }
    });
    transaction(connectionId);
    return count;
  }

  async getReplicationDivergenceWindows(
    options: ReplicationDivergenceWindowQueryOptions,
  ): Promise<StoredReplicationDivergenceWindow[]> {
    if (!this.db) throw new Error('Database not initialized');

    const replicaFilter = options.replicaAddr ? 'AND replica_addr = ?' : '';
    const params: (string | number)[] = [options.connectionId];
    if (options.replicaAddr) params.push(options.replicaAddr);
    params.push(options.startTime, options.endTime, options.limit ?? 10_000);

    const rows = this.db
      .prepare(
        `SELECT id, connection_id, replica_addr, window_start, window_end, gap_bytes, bytes_per_sec, seconds_behind,
                replica_gap_bytes, replica_view
         FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY replica_addr ORDER BY window_end DESC) AS rn
           FROM replication_divergence_windows
           WHERE connection_id = ? ${replicaFilter} AND window_end >= ? AND window_end <= ?
         )
         WHERE rn <= ?
         ORDER BY window_end ASC`,
      )
      .all(...params) as any[];

    return rows.map((row: any) => ({
      id: row.id,
      connectionId: row.connection_id,
      replicaAddr: row.replica_addr,
      windowStart: Number(row.window_start),
      windowEnd: Number(row.window_end),
      gapBytes: Number(row.gap_bytes),
      bytesPerSec: row.bytes_per_sec === null ? null : Number(row.bytes_per_sec),
      secondsBehind: row.seconds_behind === null ? null : Number(row.seconds_behind),
      replicaGapBytes: row.replica_gap_bytes === null ? null : Number(row.replica_gap_bytes),
      replicaView: row.replica_view ?? null,
    }));
  }

  async pruneOldReplicationDivergenceWindows(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(this.db, 'replication_divergence_windows', 'window_end < ? AND connection_id = ?', [
        cutoffTimestamp,
        connectionId,
      ]);
    }

    return chunkedSqliteDelete(this.db, 'replication_divergence_windows', 'window_end < ?', [cutoffTimestamp]);
  }

  // AI Cache/Memory Sample Methods
  async saveAiCacheSamples(
    samples: Omit<StoredAiCacheSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || samples.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO ai_cache_samples
        (id, connection_id, instance_field, instance_name, kind, timestamp,
         hits, misses, hit_rate, cost_saved_micros, evictions, items, index_bytes, threshold, extra)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const s of samples) {
        const result = stmt.run(
          randomUUID(),
          connId,
          s.instanceField,
          s.instanceName,
          s.kind,
          s.timestamp,
          s.hits,
          s.misses,
          s.hitRate,
          s.costSavedMicros,
          s.evictions,
          s.items,
          s.indexBytes,
          s.threshold,
          s.extra,
        );
        count += result.changes;
      }
    });
    transaction(connectionId);

    return count;
  }

  async getAiCacheHistory(options: AiCacheHistoryQueryOptions): Promise<StoredAiCacheSample[]> {
    if (!this.db) throw new Error('Database not initialized');

    const filters: string[] = [];
    const params: (string | number)[] = [];
    if (options.connectionId) {
      filters.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.instanceField) {
      filters.push('instance_field = ?');
      params.push(options.instanceField);
    }
    if (options.kind) {
      filters.push('kind = ?');
      params.push(options.kind);
    }
    if (options.startTime !== undefined) {
      filters.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime !== undefined) {
      filters.push('timestamp <= ?');
      params.push(options.endTime);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    params.push(options.limit ?? 10_000);

    // Keep the most-recent `limit` rows PER INSTANCE (ROW_NUMBER partitioned by instance_field),
    // then return ascending — same rationale as latency_stats_samples: a global LIMIT would
    // starve per-instance history on connections with many caches.
    const rows = this.db
      .prepare(
        `SELECT id, connection_id, instance_field, instance_name, kind, timestamp,
                hits, misses, hit_rate, cost_saved_micros, evictions, items, index_bytes, threshold, extra
         FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY instance_field ORDER BY timestamp DESC) AS rn
           FROM ai_cache_samples
           ${where}
         )
         WHERE rn <= ?
         ORDER BY timestamp ASC`,
      )
      .all(...params) as any[];

    return rows.map((row) => ({
      id: row.id,
      connectionId: row.connection_id,
      instanceField: row.instance_field,
      instanceName: row.instance_name,
      kind: row.kind,
      timestamp: row.timestamp,
      hits: row.hits,
      misses: row.misses,
      hitRate: row.hit_rate,
      costSavedMicros: row.cost_saved_micros,
      evictions: row.evictions,
      items: row.items,
      indexBytes: row.index_bytes,
      threshold: row.threshold,
      extra: row.extra,
    }));
  }

  async pruneOldAiCacheSamples(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'ai_cache_samples',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'ai_cache_samples', 'timestamp < ?', [cutoffTimestamp]);
  }

  // OTLP Trace Methods
  async saveOtelSpans(spans: StoredOtelSpan[]): Promise<number> {
    if (!this.db || spans.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO otel_spans
        (trace_id, span_id, parent_span_id, name, scope_name, service_name, kind,
         start_time_unix_nano, end_time_unix_nano, start_time_ms, duration_ns,
         status_code, status_message, attributes, ingested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction(() => {
      for (const s of spans) {
        const result = stmt.run(
          s.traceId,
          s.spanId,
          s.parentSpanId,
          s.name,
          s.scopeName,
          s.serviceName,
          s.kind,
          s.startTimeUnixNano,
          s.endTimeUnixNano,
          s.startTimeMs,
          s.durationNs,
          s.statusCode,
          s.statusMessage,
          s.attributes,
          s.ingestedAt,
        );
        count += result.changes;
      }
    });
    transaction();
    await this.maybeEnforceOtelSpanCapOnSave(spans.length);
    return count;
  }

  // Inserts since the cap was last checked on save. The time-based retention
  // sweep is the primary bound, but between sweeps the public ingest route can
  // still grow the table; checking on save every `check interval` inserts keeps
  // the disk bound at ~cap regardless of the sweep interval, without paying a
  // COUNT per request.
  private otelSpansSinceCapCheck = 0;

  private async maybeEnforceOtelSpanCapOnSave(inserted: number): Promise<void> {
    this.otelSpansSinceCapCheck += inserted;
    if (this.otelSpansSinceCapCheck < otelSpanCapCheckInterval()) return;
    this.otelSpansSinceCapCheck = 0;
    await this.enforceOtelSpanCap();
  }

  async getOtelTraces(options: OtelTraceQueryOptions): Promise<OtelTraceSummary[]> {
    if (!this.db) throw new Error('Database not initialized');

    // Filter whole traces by their trace-level start / service (via a subquery on
    // grouped traces), then aggregate ALL spans of the matching traces — so a
    // boundary trace still gets a complete summary, not a partial one.
    const having: string[] = [];
    const params: (string | number)[] = [];
    if (options.startTime !== undefined) {
      having.push('MIN(start_time_ms) >= ?');
      params.push(options.startTime);
    }
    if (options.endTime !== undefined) {
      having.push('MIN(start_time_ms) <= ?');
      params.push(options.endTime);
    }
    if (options.service) {
      having.push('SUM(CASE WHEN service_name = ? THEN 1 ELSE 0 END) > 0');
      params.push(options.service);
    }
    const traceFilter = having.length
      ? `WHERE trace_id IN (SELECT trace_id FROM otel_spans GROUP BY trace_id HAVING ${having.join(' AND ')})`
      : '';
    params.push(options.limit ?? 100);

    const rows = this.db
      .prepare(
        `SELECT
           trace_id,
           MIN(start_time_ms) AS start_time_ms,
           COUNT(*) AS span_count,
           SUM(CASE WHEN scope_name LIKE '@betterdb/%' THEN 1 ELSE 0 END) AS betterdb_span_count,
           MAX(CASE WHEN status_code = 2 THEN 1 ELSE 0 END) AS has_error,
           MAX(CASE WHEN parent_span_id IS NULL THEN name END) AS root_name,
           COALESCE(
             MAX(CASE WHEN parent_span_id IS NULL THEN service_name END),
             MAX(service_name)
           ) AS service_name,
           COALESCE(
             MAX(CASE WHEN parent_span_id IS NULL THEN duration_ns END),
             (MAX(start_time_ms + duration_ns / 1000000) - MIN(start_time_ms)) * 1000000
           ) AS duration_ns
         FROM otel_spans
         ${traceFilter}
         GROUP BY trace_id
         ORDER BY start_time_ms DESC
         LIMIT ?`,
      )
      .all(...params) as any[];

    return rows.map((row) => ({
      traceId: row.trace_id,
      rootName: row.root_name ?? null,
      serviceName: row.service_name ?? null,
      startTimeMs: row.start_time_ms,
      durationNs: row.duration_ns ?? 0,
      spanCount: row.span_count,
      betterdbSpanCount: row.betterdb_span_count,
      hasError: row.has_error === 1,
    }));
  }

  async getOtelTraceSpans(traceId: string): Promise<StoredOtelSpan[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `SELECT * FROM otel_spans WHERE trace_id = ? ORDER BY start_time_ms ASC, start_time_unix_nano ASC`,
      )
      .all(traceId) as any[];
    return rows.map((row) => ({
      traceId: row.trace_id,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id ?? null,
      name: row.name,
      scopeName: row.scope_name,
      serviceName: row.service_name ?? null,
      kind: row.kind,
      startTimeUnixNano: row.start_time_unix_nano,
      endTimeUnixNano: row.end_time_unix_nano,
      startTimeMs: row.start_time_ms,
      durationNs: row.duration_ns,
      statusCode: row.status_code,
      statusMessage: row.status_message ?? null,
      attributes: row.attributes,
      ingestedAt: row.ingested_at,
    }));
  }

  async pruneOldOtelSpans(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    // Prune whole traces (never split one) by the server-stamped ingest time,
    // NOT the sender-supplied start time: start_time_ms comes from the OTLP
    // payload, so keying retention on it let a far-future value make spans
    // permanently un-prunable (unbounded growth via the public ingest route).
    // "MIN(ingested_at) < c" is equivalent to "any span < c", so the
    // index-driven DISTINCT probe replaces the full GROUP BY aggregate scan.
    //
    // Batched per TRACE, not per row: a generic rowid-chunked delete would
    // re-evaluate the "which traces are old" probe after a chunk removed a
    // trace's old spans, letting its newer spans survive as orphans. One
    // statement per batch selects up to TRACE_BATCH old trace ids and deletes
    // ALL their spans atomically, so no trace is ever split; terminate on an
    // empty batch (row counts count spans, not traces, so a short batch
    // proves nothing).
    const TRACE_BATCH = 1_000;
    const deleteBatch = this.db.prepare(
      `DELETE FROM otel_spans WHERE trace_id IN (
         SELECT DISTINCT trace_id FROM otel_spans WHERE ingested_at < ? LIMIT ?
       )`,
    );
    let total = 0;
    for (;;) {
      const { changes } = deleteBatch.run(cutoffTimestamp, TRACE_BATCH);
      if (changes === 0) break;
      total += changes;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    total += await this.enforceOtelSpanCap();
    return total;
  }

  /**
   * Hard backstop for the public ingest route: time-based retention cannot
   * bound the store within the window, so after the time prune, evict whole
   * traces oldest-ingested-first until the span count is back under the cap.
   * The GROUP BY probe only runs while the store is over the cap.
   */
  private async enforceOtelSpanCap(): Promise<number> {
    if (!this.db) return 0;
    const cap = otelSpanCap();
    const lowWater = otelSpanLowWaterMark(cap);
    const countStmt = this.db.prepare('SELECT COUNT(*) AS c FROM otel_spans');
    // Find the ingested_at boundary that leaves ~lowWater newest spans, then
    // evict whole traces that have any span at or below it. Both the boundary
    // probe (an OFFSET walk) and the delete's inner filter ride
    // idx_otel_ingested / idx_otel_trace, so a pass costs O(spans removed), not
    // a full-table `GROUP BY trace_id ORDER BY MIN(ingested_at)` per batch — the
    // old approach ran that aggregate scan ~once per 500 traces, which at a
    // large OTEL_MAX_RETAINED_SPANS meant minutes of synchronous event-loop
    // blocking. Draining to the low-water mark (not just back to the cap) keeps
    // the amortized cost down under a sustained flood on the public route.
    const boundaryStmt = this.db.prepare(
      'SELECT ingested_at FROM otel_spans ORDER BY ingested_at ASC LIMIT 1 OFFSET ?',
    );
    const evictBatch = this.db.prepare(
      `DELETE FROM otel_spans WHERE trace_id IN (
         SELECT DISTINCT trace_id FROM otel_spans WHERE ingested_at <= ?
       )`,
    );
    let total = 0;
    for (;;) {
      const count = (countStmt.get() as { c: number }).c;
      if (count <= cap) break;
      // Position of the first span to KEEP in ascending ingest order; `<=` on
      // its ingest time removes the older ones plus any ties on the boundary
      // value, so a flood that stamps many spans the same millisecond still
      // makes progress (whole-trace eviction may overshoot the low-water mark —
      // the price of never splitting a trace).
      const boundary = boundaryStmt.get(count - lowWater) as { ingested_at: number } | undefined;
      if (boundary === undefined) break;
      const { changes } = evictBatch.run(boundary.ingested_at);
      if (changes === 0) break;
      total += changes;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return total;
  }

  // Vector Index Snapshot Methods
  async saveVectorIndexSnapshots(
    snapshots: VectorIndexSnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.db || snapshots.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO vector_index_snapshots (
        id, timestamp, connection_id, index_name,
        num_docs, num_records, num_deleted_docs,
        indexing_failures, indexing_failures_delta,
        percent_indexed, indexing_state, total_indexing_time,
        memory_size_mb
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    const transaction = this.db.transaction((connId: string) => {
      for (const snapshot of snapshots) {
        const result = stmt.run(
          snapshot.id || randomUUID(),
          snapshot.timestamp,
          connId,
          snapshot.indexName,
          snapshot.numDocs,
          snapshot.numRecords,
          snapshot.numDeletedDocs,
          snapshot.indexingFailures,
          snapshot.indexingFailuresDelta,
          snapshot.percentIndexed,
          snapshot.indexingState,
          snapshot.totalIndexingTime,
          snapshot.memorySizeMb,
        );
        count += result.changes;
      }
    });
    transaction(connectionId);

    return count;
  }

  async getVectorIndexSnapshots(
    options: VectorIndexSnapshotQueryOptions = {},
  ): Promise<VectorIndexSnapshot[]> {
    if (!this.db) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];

    if (options.connectionId) {
      conditions.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.indexName) {
      conditions.push('index_name = ?');
      params.push(options.indexName);
    }
    if (options.startTime) {
      conditions.push('timestamp >= ?');
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push('timestamp <= ?');
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 200;

    const query = `
      SELECT id, timestamp, connection_id, index_name,
             num_docs, num_records, num_deleted_docs,
             indexing_failures, indexing_failures_delta,
             percent_indexed, indexing_state, total_indexing_time,
             memory_size_mb
      FROM vector_index_snapshots
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT ?
    `;
    params.push(limit);

    const rows = this.db.prepare(query).all(...params) as any[];
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      connectionId: row.connection_id,
      indexName: row.index_name,
      numDocs: row.num_docs,
      numRecords: row.num_records ?? 0,
      numDeletedDocs: row.num_deleted_docs ?? 0,
      indexingFailures: row.indexing_failures ?? 0,
      indexingFailuresDelta: row.indexing_failures_delta ?? 0,
      percentIndexed: row.percent_indexed ?? 0,
      indexingState: row.indexing_state ?? 'indexed',
      totalIndexingTime: row.total_indexing_time ?? 0,
      memorySizeMb: row.memory_size_mb,
    }));
  }

  async pruneOldVectorIndexSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedSqliteDelete(
        this.db,
        'vector_index_snapshots',
        'timestamp < ? AND connection_id = ?',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedSqliteDelete(this.db, 'vector_index_snapshots', 'timestamp < ?', [
      cutoffTimestamp,
    ]);
  }

  // CVE Inspection Methods
  async saveCveDataset(dataset: StoredCveDataset): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    this.db
      .prepare(
        `INSERT INTO cve_advisories (id, dataset_version, refreshed_at, advisories, snapshots)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           dataset_version = excluded.dataset_version,
           refreshed_at = excluded.refreshed_at,
           advisories = excluded.advisories,
           snapshots = excluded.snapshots`,
      )
      .run(
        dataset.datasetVersion,
        dataset.refreshedAt,
        JSON.stringify(dataset.advisories),
        JSON.stringify(encodeCveSnapshots(dataset.snapshots)),
      );
  }

  async getCveDataset(): Promise<StoredCveDataset | null> {
    if (!this.db) throw new Error('Database not initialized');

    const row = this.db
      .prepare(
        `SELECT dataset_version, refreshed_at, advisories, snapshots
         FROM cve_advisories
         WHERE id = 1`,
      )
      .get() as
      | { dataset_version: string; refreshed_at: number; advisories: string; snapshots: string }
      | undefined;

    if (!row) {
      return null;
    }

    return readCveDataset({
      datasetVersion: row.dataset_version,
      refreshedAt: row.refreshed_at,
      advisories: row.advisories,
      snapshots: row.snapshots,
    });
  }

  async saveCveScanResult(result: CveScanResult): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    this.db
      .prepare(
        `INSERT INTO cve_scan_results
           (id, connection_id, fingerprint, dataset_version, scanned_at, last_checked_at, result)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        result.connectionId,
        result.fingerprint,
        result.datasetVersion,
        result.scannedAt,
        result.lastCheckedAt,
        JSON.stringify(result),
      );

    this.db
      .prepare(
        `DELETE FROM cve_scan_results
         WHERE connection_id = ?
           AND id NOT IN (
             SELECT id FROM cve_scan_results WHERE connection_id = ?
             ORDER BY scanned_at DESC, rowid DESC LIMIT 1
           )`,
      )
      .run(result.connectionId, result.connectionId);
  }

  async getCveScanResult(connectionId: string): Promise<CveScanResult | null> {
    if (!this.db) throw new Error('Database not initialized');

    const row = this.db
      .prepare(
        `SELECT result FROM cve_scan_results
         WHERE connection_id = ?
         ORDER BY scanned_at DESC, rowid DESC LIMIT 1`,
      )
      .get(connectionId) as { result: string } | undefined;

    if (!row) {
      return null;
    }

    return readCveScanResult(row.result);
  }

  async deleteCveScanResult(connectionId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    this.db.prepare('DELETE FROM cve_scan_results WHERE connection_id = ?').run(connectionId);
  }

  // Connection Management Methods
  private ensureConnectionsSchema(): void {
    if (!this.db) throw new Error('Database not initialized');

    // Ensure connections table exists
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT,
        password TEXT,
        password_encrypted INTEGER DEFAULT 0,
        db_index INTEGER DEFAULT 0,
        tls INTEGER DEFAULT 0,
        tls_config TEXT,
        auth_mode TEXT,
        ssh_tunnel TEXT,
        connection_type TEXT,
        auto_register_nodes INTEGER,
        membership TEXT,
        node_availability_zones TEXT,
        managed_by TEXT,
        memory_limit_bytes INTEGER,
        node_username TEXT,
        node_password TEXT,
        node_password_encrypted INTEGER,
        is_default INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER
      )
    `);

    // Migration: add password_encrypted column if it doesn't exist
    const columns = this.db.prepare('PRAGMA table_info(connections)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'password_encrypted')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN password_encrypted INTEGER DEFAULT 0');
    }
    // Migration: add ssh_tunnel column if it doesn't exist
    if (!columns.some((c) => c.name === 'ssh_tunnel')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN ssh_tunnel TEXT');
    }
    if (!columns.some((c) => c.name === 'connection_type')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN connection_type TEXT');
    }
    if (!columns.some((c) => c.name === 'auto_register_nodes')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN auto_register_nodes INTEGER');
    }
    if (!columns.some((c) => c.name === 'membership')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN membership TEXT');
    }
    if (!columns.some((c) => c.name === 'node_username')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN node_username TEXT');
    }
    if (!columns.some((c) => c.name === 'node_password')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN node_password TEXT');
    }
    if (!columns.some((c) => c.name === 'node_password_encrypted')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN node_password_encrypted INTEGER');
    }
    // Migration: custom CA / client certificate material and auth mode (mTLS).
    if (!columns.some((c) => c.name === 'tls_config')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN tls_config TEXT');
    }
    if (!columns.some((c) => c.name === 'auth_mode')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN auth_mode TEXT');
    }
    if (!columns.some((c) => c.name === 'node_availability_zones')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN node_availability_zones TEXT');
    }
    if (!columns.some((c) => c.name === 'managed_by')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN managed_by TEXT');
    }
    if (!columns.some((c) => c.name === 'memory_limit_bytes')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN memory_limit_bytes INTEGER');
    }
  }

  async saveConnection(config: DatabaseConnectionConfig): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    this.ensureConnectionsSchema();

    const stmt = this.db.prepare(`
      INSERT INTO connections (id, name, host, port, username, password, password_encrypted, node_username, node_password, node_password_encrypted, db_index, tls, tls_config, auth_mode, ssh_tunnel, connection_type, auto_register_nodes, membership, node_availability_zones, managed_by, memory_limit_bytes, is_default, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        host = excluded.host,
        port = excluded.port,
        username = excluded.username,
        password = excluded.password,
        password_encrypted = excluded.password_encrypted,
        node_username = excluded.node_username,
        node_password = excluded.node_password,
        node_password_encrypted = excluded.node_password_encrypted,
        db_index = excluded.db_index,
        tls = excluded.tls,
        tls_config = excluded.tls_config,
        auth_mode = excluded.auth_mode,
        ssh_tunnel = excluded.ssh_tunnel,
        connection_type = excluded.connection_type,
        auto_register_nodes = excluded.auto_register_nodes,
        membership = excluded.membership,
        node_availability_zones = excluded.node_availability_zones,
        managed_by = excluded.managed_by,
        memory_limit_bytes = excluded.memory_limit_bytes,
        is_default = excluded.is_default,
        updated_at = excluded.updated_at
    `);

    stmt.run(
      config.id,
      config.name,
      config.host,
      config.port,
      config.username || null,
      config.password || null,
      config.passwordEncrypted ? 1 : 0,
      config.nodeUsername ?? null,
      // '' (no password) is kept apart from unset (falls back to the seed's).
      config.nodePassword ?? null,
      config.nodePassword ? (config.nodePasswordEncrypted ? 1 : 0) : null,
      config.dbIndex || 0,
      config.tls ? 1 : 0,
      config.tlsConfig ? JSON.stringify(config.tlsConfig) : null,
      config.authMode ?? null,
      config.sshTunnel ? JSON.stringify(config.sshTunnel) : null,
      config.connectionType ?? null,
      config.autoRegisterNodes === undefined ? null : config.autoRegisterNodes ? 1 : 0,
      config.membership ? JSON.stringify(config.membership) : null,
      config.nodeAvailabilityZones ? JSON.stringify(config.nodeAvailabilityZones) : null,
      config.managedBy ? JSON.stringify(config.managedBy) : null,
      config.memoryLimitBytes ?? null,
      config.isDefault ? 1 : 0,
      config.createdAt,
      config.updatedAt || null,
    );
  }

  async getConnections(): Promise<DatabaseConnectionConfig[]> {
    if (!this.db) throw new Error('Database not initialized');

    // Return empty array if table doesn't exist
    const tableExists = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='connections'")
      .get();
    if (!tableExists) return [];

    const rows = this.db
      .prepare('SELECT * FROM connections ORDER BY created_at ASC')
      .all() as any[];

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username || undefined,
      password: row.password || undefined,
      passwordEncrypted: row.password_encrypted === 1,
      nodeUsername: row.node_username ?? undefined,
      nodePassword: row.node_password ?? undefined,
      nodePasswordEncrypted: row.node_password_encrypted === 1 ? true : undefined,
      dbIndex: row.db_index,
      tls: row.tls === 1,
      tlsConfig: parseTlsConfig(row.tls_config),
      authMode: row.auth_mode === 'certificate' ? 'certificate' : undefined,
      sshTunnel: parseSshTunnel(row.ssh_tunnel),
      connectionType: row.connection_type === 'external' ? 'external' : 'direct',
      autoRegisterNodes:
        row.auto_register_nodes === null || row.auto_register_nodes === undefined
          ? undefined
          : row.auto_register_nodes === 1,
      membership: parseMembership(row.membership),
      nodeAvailabilityZones: parseNodeAvailabilityZones(row.node_availability_zones),
      managedBy: parseManagedBy(row.managed_by),
      memoryLimitBytes: normalizeMemoryLimitBytes(row.memory_limit_bytes) ?? undefined,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at || undefined,
    }));
  }

  async getConnection(id: string): Promise<DatabaseConnectionConfig | null> {
    if (!this.db) throw new Error('Database not initialized');

    const tableExists = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='connections'")
      .get();
    if (!tableExists) return null;

    const row = this.db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as any;
    if (!row) return null;

    return {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username || undefined,
      password: row.password || undefined,
      passwordEncrypted: row.password_encrypted === 1,
      nodeUsername: row.node_username ?? undefined,
      nodePassword: row.node_password ?? undefined,
      nodePasswordEncrypted: row.node_password_encrypted === 1 ? true : undefined,
      dbIndex: row.db_index,
      tls: row.tls === 1,
      tlsConfig: parseTlsConfig(row.tls_config),
      authMode: row.auth_mode === 'certificate' ? 'certificate' : undefined,
      sshTunnel: parseSshTunnel(row.ssh_tunnel),
      connectionType: row.connection_type === 'external' ? 'external' : 'direct',
      autoRegisterNodes:
        row.auto_register_nodes === null || row.auto_register_nodes === undefined
          ? undefined
          : row.auto_register_nodes === 1,
      membership: parseMembership(row.membership),
      nodeAvailabilityZones: parseNodeAvailabilityZones(row.node_availability_zones),
      managedBy: parseManagedBy(row.managed_by),
      memoryLimitBytes: normalizeMemoryLimitBytes(row.memory_limit_bytes) ?? undefined,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at || undefined,
    };
  }

  async deleteConnection(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    this.db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM placement_policies WHERE connection_id = ?').run(id);
    const db = this.db;
    db.transaction(() => {
      db.prepare(
        'DELETE FROM placement_locks WHERE action_id IN (SELECT id FROM actions WHERE connection_id = ?)',
      ).run(id);
      db.prepare('DELETE FROM actions WHERE connection_id = ?').run(id);
      db.prepare('DELETE FROM action_modes WHERE connection_id = ?').run(id);
      db.prepare('DELETE FROM action_ignores WHERE connection_id = ?').run(id);
    })();
  }

  async updateConnection(id: string, updates: Partial<DatabaseConnectionConfig>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    this.ensureConnectionsSchema();

    const setClauses: string[] = [];
    const params: any[] = [];

    if (updates.name !== undefined) {
      setClauses.push('name = ?');
      params.push(updates.name);
    }
    if (updates.host !== undefined) {
      setClauses.push('host = ?');
      params.push(updates.host);
    }
    if (updates.port !== undefined) {
      setClauses.push('port = ?');
      params.push(updates.port);
    }
    if (updates.username !== undefined) {
      setClauses.push('username = ?');
      params.push(updates.username);
    }
    if (updates.password !== undefined) {
      setClauses.push('password = ?');
      params.push(updates.password);
    }
    if (updates.dbIndex !== undefined) {
      setClauses.push('db_index = ?');
      params.push(updates.dbIndex);
    }
    if (updates.tls !== undefined) {
      setClauses.push('tls = ?');
      params.push(updates.tls ? 1 : 0);
    }
    if (updates.isDefault !== undefined) {
      setClauses.push('is_default = ?');
      params.push(updates.isDefault ? 1 : 0);
    }
    if ('autoRegisterNodes' in updates) {
      setClauses.push('auto_register_nodes = ?');
      params.push(
        updates.autoRegisterNodes === undefined ? null : updates.autoRegisterNodes ? 1 : 0,
      );
    }
    if ('membership' in updates) {
      setClauses.push('membership = ?');
      params.push(updates.membership ? JSON.stringify(updates.membership) : null);
    }
    if ('nodeAvailabilityZones' in updates) {
      setClauses.push('node_availability_zones = ?');
      params.push(updates.nodeAvailabilityZones ? JSON.stringify(updates.nodeAvailabilityZones) : null);
    }
    if ('managedBy' in updates) {
      setClauses.push('managed_by = ?');
      params.push(updates.managedBy ? JSON.stringify(updates.managedBy) : null);
    }
    if ('memoryLimitBytes' in updates) {
      setClauses.push('memory_limit_bytes = ?');
      params.push(updates.memoryLimitBytes ?? null);
    }

    if (setClauses.length === 0) return;

    setClauses.push('updated_at = ?');
    params.push(Date.now());
    params.push(id);

    this.db.prepare(`UPDATE connections SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);
  }

  // Agent Token Methods

  async saveAgentToken(token: AgentToken): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_tokens (id, name, type, token_hash, created_at, expires_at, revoked_at, last_used_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        token.id,
        token.name,
        token.type,
        token.tokenHash,
        token.createdAt,
        token.expiresAt,
        token.revokedAt,
        token.lastUsedAt,
        token.userId,
      );
  }

  async getAgentTokens(type?: TokenType): Promise<AgentToken[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (type === undefined) {
      const rows = this.db
        .prepare('SELECT * FROM agent_tokens ORDER BY created_at DESC')
        .all() as AgentTokenRow[];
      return rows.map(toAgentToken);
    }
    const rows = this.db
      .prepare('SELECT * FROM agent_tokens WHERE type = ? ORDER BY created_at DESC')
      .all(type) as AgentTokenRow[];
    return rows.map(toAgentToken);
  }

  async getAgentTokenByHash(hash: string): Promise<AgentToken | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM agent_tokens WHERE token_hash = ?').get(hash) as
      | AgentTokenRow
      | undefined;
    if (row === undefined) {
      return null;
    }
    return toAgentToken(row);
  }

  async revokeAgentToken(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
  }

  async updateAgentTokenLastUsed(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    this.db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
  }

  // Metric Forecasting Settings

  private mapMetricForecastRow(row: MetricForecastSettingsRow): MetricForecastSettings {
    return {
      connectionId: row.connection_id,
      metricKind: row.metric_kind as MetricKind,
      enabled: !!row.enabled,
      ceiling: row.ceiling ?? null,
      rollingWindowMs: row.rolling_window_ms,
      alertThresholdMs: row.alert_threshold_ms,
      updatedAt: row.updated_at,
    };
  }

  async getMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<MetricForecastSettings | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare('SELECT * FROM metric_forecast_settings WHERE connection_id = ? AND metric_kind = ?')
      .get(connectionId, metricKind) as unknown as MetricForecastSettingsRow;
    if (!row) return null;
    return this.mapMetricForecastRow(row);
  }

  async saveMetricForecastSettings(
    settings: MetricForecastSettings,
  ): Promise<MetricForecastSettings> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `
      INSERT INTO metric_forecast_settings
        (connection_id, metric_kind, enabled, ceiling, rolling_window_ms, alert_threshold_ms, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, metric_kind) DO UPDATE SET
        enabled = excluded.enabled,
        ceiling = excluded.ceiling,
        rolling_window_ms = excluded.rolling_window_ms,
        alert_threshold_ms = excluded.alert_threshold_ms,
        updated_at = excluded.updated_at
    `,
      )
      .run(
        settings.connectionId,
        settings.metricKind,
        settings.enabled ? 1 : 0,
        settings.ceiling,
        settings.rollingWindowMs,
        settings.alertThresholdMs,
        settings.updatedAt,
      );
    return { ...settings };
  }

  async deleteMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db
      .prepare('DELETE FROM metric_forecast_settings WHERE connection_id = ? AND metric_kind = ?')
      .run(connectionId, metricKind);
    return result.changes > 0;
  }

  async getActiveMetricForecastSettings(): Promise<MetricForecastSettings[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare('SELECT * FROM metric_forecast_settings WHERE enabled = 1')
      .all() as MetricForecastSettingsRow[];
    return rows.map((row) => this.mapMetricForecastRow(row));
  }

  private mapCacheProposalRow(row: CacheProposalRow): StoredCacheProposal {
    return StoredCacheProposalSchema.parse(row);
  }

  private mapCacheProposalAuditRow(row: CacheProposalAuditRow): StoredCacheProposalAudit {
    return StoredCacheProposalAuditSchema.parse(row);
  }

  async createCacheProposal(input: CreateCacheProposalInput): Promise<StoredCacheProposal> {
    if (!this.db) throw new Error('Database not initialized');
    const proposedAt = input.proposed_at ?? Date.now();
    const expiresAt = input.expires_at ?? proposedAt + PROPOSAL_DEFAULT_EXPIRY_MS;
    this.db
      .prepare(
        `INSERT INTO cache_proposals (
          id, connection_id, cache_name, cache_type, proposal_type,
          proposal_payload, reasoning, status, proposed_by, proposed_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.connection_id,
        input.cache_name,
        input.cache_type,
        input.proposal_type,
        JSON.stringify(input.proposal_payload),
        input.reasoning ?? null,
        input.proposed_by ?? null,
        proposedAt,
        expiresAt,
      );
    const row = this.db
      .prepare('SELECT * FROM cache_proposals WHERE id = ?')
      .get(input.id) as CacheProposalRow;
    return this.mapCacheProposalRow(row);
  }

  async getCacheProposal(id: string): Promise<StoredCacheProposal | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM cache_proposals WHERE id = ?').get(id) as
      | CacheProposalRow
      | undefined;
    if (!row) {
      return null;
    }
    return this.mapCacheProposalRow(row);
  }

  async listCacheProposals(options: ListCacheProposalsOptions): Promise<StoredCacheProposal[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (Array.isArray(options.status) && options.status.length === 0) {
      return [];
    }
    const conditions: string[] = ['connection_id = ?'];
    const params: (string | number)[] = [options.connection_id];

    if (options.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      const placeholders = statuses.map(() => '?').join(', ');
      conditions.push(`status IN (${placeholders})`);
      params.push(...statuses);
    }
    if (options.cache_name) {
      conditions.push('cache_name = ?');
      params.push(options.cache_name);
    }
    if (options.cache_type) {
      conditions.push('cache_type = ?');
      params.push(options.cache_type);
    }
    if (options.proposal_type) {
      conditions.push('proposal_type = ?');
      params.push(options.proposal_type);
    }

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM cache_proposals
         WHERE ${conditions.join(' AND ')}
         ORDER BY proposed_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as CacheProposalRow[];
    return rows.map((row) => this.mapCacheProposalRow(row));
  }

  async updateCacheProposalStatus(
    input: UpdateProposalStatusInput,
  ): Promise<StoredCacheProposal | null> {
    if (!this.db) throw new Error('Database not initialized');
    if (input.expected_status !== undefined || input.proposal_payload !== undefined) {
      const existing = await this.getCacheProposal(input.id);
      if (existing === null) {
        return null;
      }
      if (input.expected_status !== undefined) {
        const allowed = Array.isArray(input.expected_status)
          ? input.expected_status
          : [input.expected_status];
        if (allowed.length === 0 || !allowed.includes(existing.status)) {
          return null;
        }
      }
      if (input.proposal_payload !== undefined) {
        const variantSchema = variantPayloadSchemaFor(existing.cache_type, existing.proposal_type);
        variantSchema.parse(input.proposal_payload);
      }
    }
    const sets: string[] = ['status = ?'];
    const params: (string | number | null)[] = [input.status];
    const whereClauses: string[] = ['id = ?'];
    const whereParams: (string | number)[] = [];

    if (input.reviewed_by !== undefined) {
      sets.push('reviewed_by = ?');
      params.push(input.reviewed_by);
    }
    if (input.reviewed_at !== undefined) {
      sets.push('reviewed_at = ?');
      params.push(input.reviewed_at);
    }
    if (input.applied_at !== undefined) {
      sets.push('applied_at = ?');
      params.push(input.applied_at);
    }
    if (input.applied_result !== undefined) {
      sets.push('applied_result = ?');
      params.push(input.applied_result === null ? null : JSON.stringify(input.applied_result));
    }
    if (input.proposal_payload !== undefined) {
      sets.push('proposal_payload = ?');
      params.push(JSON.stringify(input.proposal_payload));
    }

    whereParams.push(input.id);

    if (input.expected_status !== undefined) {
      const expected = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (expected.length === 0) {
        return null;
      }
      const placeholders = expected.map(() => '?').join(', ');
      whereClauses.push(`status IN (${placeholders})`);
      whereParams.push(...expected);
    }

    const result = this.db
      .prepare(`UPDATE cache_proposals SET ${sets.join(', ')} WHERE ${whereClauses.join(' AND ')}`)
      .run(...params, ...whereParams);
    if (result.changes === 0) {
      return null;
    }
    return this.getCacheProposal(input.id);
  }

  async expireCacheProposalsBefore(now: number): Promise<StoredCacheProposal[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `UPDATE cache_proposals
         SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= ?
         RETURNING *`,
      )
      .all(now) as CacheProposalRow[];
    return rows.map((row) => this.mapCacheProposalRow(row));
  }

  async appendCacheProposalAudit(
    input: AppendProposalAuditInput,
  ): Promise<StoredCacheProposalAudit> {
    if (!this.db) throw new Error('Database not initialized');
    const eventAt = input.event_at ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO cache_proposal_audit (
          id, proposal_id, event_type, event_payload, event_at, actor, actor_source
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.proposal_id,
        input.event_type,
        input.event_payload == null ? null : JSON.stringify(input.event_payload),
        eventAt,
        input.actor ?? null,
        input.actor_source,
      );
    const row = this.db
      .prepare('SELECT * FROM cache_proposal_audit WHERE id = ?')
      .get(input.id) as CacheProposalAuditRow;
    return this.mapCacheProposalAuditRow(row);
  }

  async getCacheProposalAudit(proposalId: string): Promise<StoredCacheProposalAudit[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare('SELECT * FROM cache_proposal_audit WHERE proposal_id = ? ORDER BY event_at ASC')
      .all(proposalId) as CacheProposalAuditRow[];
    return rows.map((row) => this.mapCacheProposalAuditRow(row));
  }

  private mapMemoryProposalRow(row: MemoryProposalRow): StoredMemoryProposal {
    return StoredMemoryProposalSchema.parse(row);
  }

  private mapMemoryProposalAuditRow(row: MemoryProposalAuditRow): StoredMemoryProposalAudit {
    return StoredMemoryProposalAuditSchema.parse(row);
  }

  async createMemoryProposal(input: CreateMemoryProposalInput): Promise<StoredMemoryProposal> {
    if (!this.db) throw new Error('Database not initialized');
    const proposedAt = input.proposed_at ?? Date.now();
    const expiresAt = input.expires_at ?? proposedAt + MEMORY_PROPOSAL_DEFAULT_EXPIRY_MS;
    this.db
      .prepare(
        `INSERT INTO memory_proposals (
          id, connection_id, store_name, proposal_type,
          proposal_payload, reasoning, status, proposed_by, proposed_at, expires_at,
          target_discriminator
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.connection_id,
        input.store_name,
        input.proposal_type,
        JSON.stringify(input.proposal_payload),
        input.reasoning ?? null,
        input.proposed_by ?? null,
        proposedAt,
        expiresAt,
        memoryForgetTargetDiscriminator(input.proposal_payload),
      );
    const row = this.db
      .prepare('SELECT * FROM memory_proposals WHERE id = ?')
      .get(input.id) as MemoryProposalRow;
    return this.mapMemoryProposalRow(row);
  }

  async getMemoryProposal(id: string): Promise<StoredMemoryProposal | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM memory_proposals WHERE id = ?').get(id) as
      | MemoryProposalRow
      | undefined;
    if (!row) {
      return null;
    }
    return this.mapMemoryProposalRow(row);
  }

  async listMemoryProposals(options: ListMemoryProposalsOptions): Promise<StoredMemoryProposal[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (Array.isArray(options.status) && options.status.length === 0) {
      return [];
    }
    const conditions: string[] = ['connection_id = ?'];
    const params: (string | number)[] = [options.connection_id];

    if (options.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      const placeholders = statuses.map(() => '?').join(', ');
      conditions.push(`status IN (${placeholders})`);
      params.push(...statuses);
    }
    if (options.store_name) {
      conditions.push('store_name = ?');
      params.push(options.store_name);
    }

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_proposals
         WHERE ${conditions.join(' AND ')}
         ORDER BY proposed_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as MemoryProposalRow[];
    return rows.map((row) => this.mapMemoryProposalRow(row));
  }

  async updateMemoryProposalStatus(
    input: UpdateMemoryProposalStatusInput,
  ): Promise<StoredMemoryProposal | null> {
    if (!this.db) throw new Error('Database not initialized');
    if (input.expected_status !== undefined) {
      const existing = await this.getMemoryProposal(input.id);
      if (existing === null) {
        return null;
      }
      const allowed = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (allowed.length === 0 || !allowed.includes(existing.status)) {
        return null;
      }
    }
    const sets: string[] = ['status = ?'];
    const params: (string | number | null)[] = [input.status];
    const whereClauses: string[] = ['id = ?'];
    const whereParams: (string | number)[] = [];

    if (input.reviewed_by !== undefined) {
      sets.push('reviewed_by = ?');
      params.push(input.reviewed_by);
    }
    if (input.reviewed_at !== undefined) {
      sets.push('reviewed_at = ?');
      params.push(input.reviewed_at);
    }
    if (input.applied_at !== undefined) {
      sets.push('applied_at = ?');
      params.push(input.applied_at);
    }
    if (input.applying_at !== undefined) {
      sets.push('applying_at = ?');
      params.push(input.applying_at);
    }
    if (input.applied_result !== undefined) {
      sets.push('applied_result = ?');
      params.push(input.applied_result === null ? null : JSON.stringify(input.applied_result));
    }
    if (input.proposal_payload !== undefined) {
      sets.push('proposal_payload = ?');
      params.push(JSON.stringify(input.proposal_payload));
    }

    whereParams.push(input.id);

    if (input.expected_status !== undefined) {
      const expected = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (expected.length === 0) {
        return null;
      }
      const placeholders = expected.map(() => '?').join(', ');
      whereClauses.push(`status IN (${placeholders})`);
      whereParams.push(...expected);
    }

    const result = this.db
      .prepare(`UPDATE memory_proposals SET ${sets.join(', ')} WHERE ${whereClauses.join(' AND ')}`)
      .run(...params, ...whereParams);
    if (result.changes === 0) {
      return null;
    }
    return this.getMemoryProposal(input.id);
  }

  async appendMemoryProposalAudit(
    input: AppendMemoryProposalAuditInput,
  ): Promise<StoredMemoryProposalAudit> {
    if (!this.db) throw new Error('Database not initialized');
    const eventAt = input.event_at ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO memory_proposal_audit (
          id, proposal_id, event_type, event_payload, event_at, actor, actor_source
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.proposal_id,
        input.event_type,
        input.event_payload == null ? null : JSON.stringify(input.event_payload),
        eventAt,
        input.actor ?? null,
        input.actor_source,
      );
    const row = this.db
      .prepare('SELECT * FROM memory_proposal_audit WHERE id = ?')
      .get(input.id) as MemoryProposalAuditRow;
    return this.mapMemoryProposalAuditRow(row);
  }

  async getMemoryProposalAudit(proposalId: string): Promise<StoredMemoryProposalAudit[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare('SELECT * FROM memory_proposal_audit WHERE proposal_id = ? ORDER BY event_at ASC')
      .all(proposalId) as MemoryProposalAuditRow[];
    return rows.map((row) => this.mapMemoryProposalAuditRow(row));
  }

  async expireMemoryProposalsBefore(now: number): Promise<StoredMemoryProposal[]> {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db
      .prepare(
        `UPDATE memory_proposals
         SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= ?
         RETURNING *`,
      )
      .all(now) as MemoryProposalRow[];
    return rows.map((row) => this.mapMemoryProposalRow(row));
  }

  async failStaleApplyingMemoryProposalsBefore(cutoff: number): Promise<StoredMemoryProposal[]> {
    if (!this.db) throw new Error('Database not initialized');
    // `failed` rather than a new status: it already exists everywhere, and it
    // is honest — the apply did not complete. The result says explicitly that
    // partial deletion is unknown, because a crash mid-dispatch may have
    // removed memories already and claiming a clean rollback would be a lie.
    const rows = this.db
      .prepare(
        `UPDATE memory_proposals
         SET status = 'failed', applied_at = ?, applied_result = ?
         WHERE status = 'applying' AND applying_at IS NOT NULL AND applying_at <= ?
         RETURNING *`,
      )
      .all(
        Date.now(),
        JSON.stringify({
          success: false,
          error: 'apply presumed dead',
          details: { reason: 'stale_apply', partial: 'unknown' },
        }),
        cutoff,
      ) as MemoryProposalRow[];
    return rows.map((row) => this.mapMemoryProposalRow(row));
  }

  async countPendingMemoryProposalsByTarget(input: {
    connection_id: string;
    store_name: string;
    target_discriminator: string;
  }): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM memory_proposals
         WHERE connection_id = ? AND store_name = ? AND target_discriminator = ?
           AND status = 'pending'`,
      )
      .get(input.connection_id, input.store_name, input.target_discriminator) as {
      count: number;
    };
    return row.count;
  }

  async saveCaptureSession(session: StoredCaptureSession, connectionId: string): Promise<string> {
    if (!this.db) throw new Error('Database not initialized');

    this.db
      .prepare(
        `
      INSERT INTO capture_sessions (
        id, connection_id, status, source, trigger_id, schedule_id, requested_by,
        started_at, ended_at, duration_ms, byte_count, line_count, byte_cap, line_cap,
        termination_reason, target_node, node_segments, counter_snapshots
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        session.id,
        connectionId,
        session.status,
        session.source,
        session.triggerId ?? null,
        session.scheduleId ?? null,
        session.requestedBy ?? null,
        session.startedAt,
        session.endedAt ?? null,
        session.durationMs ?? null,
        session.byteCount,
        session.lineCount,
        session.byteCap,
        session.lineCap,
        session.terminationReason ?? null,
        session.targetNode ?? null,
        session.nodeSegments ? JSON.stringify(session.nodeSegments) : null,
        encodeCounterSnapshots(session.counterSnapshots),
      );

    return session.id;
  }

  async getCaptureSession(id: string): Promise<StoredCaptureSession | null> {
    if (!this.db) throw new Error('Database not initialized');

    const row = this.db.prepare('SELECT * FROM capture_sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;

    return row ? this.mapCaptureSessionRow(row) : null;
  }

  async getCaptureSessions(
    options: CaptureSessionQueryOptions = {},
  ): Promise<StoredCaptureSession[]> {
    if (!this.db) throw new Error('Database not initialized');

    const where: string[] = [];
    const params: unknown[] = [];

    if (options.connectionId) {
      where.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.status) {
      where.push('status = ?');
      params.push(options.status);
    }
    if (options.source) {
      where.push('source = ?');
      params.push(options.source);
    }
    if (options.startedAfter !== undefined) {
      where.push('started_at >= ?');
      params.push(options.startedAfter);
    }
    if (options.startedBefore !== undefined) {
      where.push('started_at <= ?');
      params.push(options.startedBefore);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const rows = this.db
      .prepare(
        `SELECT * FROM capture_sessions ${whereClause} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    return rows.map((row) => this.mapCaptureSessionRow(row));
  }

  private mapCaptureSessionRow(row: Record<string, unknown>): StoredCaptureSession {
    return {
      id: row.id as string,
      connectionId: row.connection_id as string,
      status: row.status as StoredCaptureSession['status'],
      source: row.source as StoredCaptureSession['source'],
      triggerId: (row.trigger_id as string | null) ?? undefined,
      scheduleId: (row.schedule_id as string | null) ?? undefined,
      requestedBy: (row.requested_by as string | null) ?? undefined,
      startedAt: row.started_at as number,
      endedAt: (row.ended_at as number | null) ?? undefined,
      durationMs: (row.duration_ms as number | null) ?? undefined,
      byteCount: row.byte_count as number,
      lineCount: row.line_count as number,
      byteCap: row.byte_cap as number,
      lineCap: row.line_cap as number,
      terminationReason: (row.termination_reason as string | null) ?? undefined,
      targetNode: (row.target_node as string | null) ?? undefined,
      nodeSegments: parseNodeSegmentsJson(row.node_segments),
      counterSnapshots: decodeCounterSnapshots(row.counter_snapshots),
    };
  }

  async updateCaptureSession(
    id: string,
    patch: CaptureSessionPatch,
    options: UpdateCaptureSessionOptions = {},
  ): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');

    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.endedAt !== undefined) {
      sets.push('ended_at = ?');
      params.push(patch.endedAt);
    }
    if (patch.durationMs !== undefined) {
      sets.push('duration_ms = ?');
      params.push(patch.durationMs);
    }
    if (patch.byteCount !== undefined) {
      sets.push('byte_count = ?');
      params.push(patch.byteCount);
    }
    if (patch.lineCount !== undefined) {
      sets.push('line_count = ?');
      params.push(patch.lineCount);
    }
    if (patch.terminationReason !== undefined) {
      sets.push('termination_reason = ?');
      params.push(patch.terminationReason);
    }
    if (patch.nodeSegments !== undefined) {
      sets.push('node_segments = ?');
      params.push(JSON.stringify(patch.nodeSegments));
    }
    if (patch.counterSnapshots !== undefined) {
      sets.push('counter_snapshots = ?');
      params.push(encodeCounterSnapshots(patch.counterSnapshots));
    }

    if (sets.length === 0) return false;

    params.push(id);
    let where = 'id = ?';
    if (options.ifStatus !== undefined) {
      where += ' AND status = ?';
      params.push(options.ifStatus);
    }
    const result = this.db
      .prepare(`UPDATE capture_sessions SET ${sets.join(', ')} WHERE ${where}`)
      .run(...params);
    return result.changes > 0;
  }

  async saveCaptureChunk(chunk: StoredCaptureChunk): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');

    const result = this.db
      .prepare(
        `INSERT INTO capture_chunks (session_id, chunk_index, bytes, line_count, first_ts, last_ts, node_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chunk.sessionId,
        chunk.chunkIndex,
        chunk.bytes,
        chunk.lineCount,
        chunk.firstTs,
        chunk.lastTs,
        chunk.nodeId ?? null,
      );
    return result.changes;
  }

  async getCaptureChunks(sessionId: string): Promise<StoredCaptureChunk[]> {
    if (!this.db) throw new Error('Database not initialized');

    const rows = this.db
      .prepare(
        'SELECT session_id, chunk_index, bytes, line_count, first_ts, last_ts, node_id FROM capture_chunks WHERE session_id = ? ORDER BY chunk_index ASC',
      )
      .all(sessionId) as Record<string, unknown>[];

    return rows.map((row) => ({
      sessionId: row.session_id as string,
      chunkIndex: row.chunk_index as number,
      bytes: Buffer.isBuffer(row.bytes)
        ? (row.bytes as Buffer)
        : Buffer.from(row.bytes as ArrayBuffer),
      lineCount: row.line_count as number,
      firstTs: row.first_ts as number,
      lastTs: row.last_ts as number,
      nodeId: (row.node_id as string | null) ?? undefined,
    }));
  }

  async getCaptureChunkStats(sessionId: string): Promise<CaptureChunkStats | null> {
    if (!this.db) throw new Error('Database not initialized');
    // length() of a BLOB is its byte length; + COUNT(*) restores the newline the
    // writer counts for the last line of each chunk (see CaptureChunkTotals).
    const rows = this.db
      .prepare(
        `SELECT node_id,
                MAX(last_ts) AS last_ts,
                SUM(length(bytes)) + COUNT(*) AS byte_count,
                SUM(line_count) AS line_count
           FROM capture_chunks
          WHERE session_id = ?
          GROUP BY node_id`,
      )
      .all(sessionId) as Array<{
      node_id: string | null;
      last_ts: number;
      byte_count: number;
      line_count: number;
    }>;
    return foldChunkStatRows(
      rows.map((r) => ({
        nodeId: r.node_id,
        lastTs: Number(r.last_ts),
        byteCount: Number(r.byte_count),
        lineCount: Number(r.line_count),
      })),
    );
  }

  async saveCaptureTrigger(trigger: StoredCaptureTrigger): Promise<string> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO capture_triggers
          (id, connection_id, metric_type, anomaly_type, expires_at, created_at, created_by,
           status, fired_at, fired_session_id, skip_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trigger.id,
        trigger.connectionId,
        trigger.metricType,
        trigger.anomalyType,
        trigger.expiresAt,
        trigger.createdAt,
        trigger.createdBy ?? null,
        trigger.status,
        trigger.firedAt ?? null,
        trigger.firedSessionId ?? null,
        trigger.skipReason ?? null,
      );
    return trigger.id;
  }

  async updateCaptureTrigger(
    id: string,
    patch: CaptureTriggerPatch,
    fromStatuses?: readonly CaptureTriggerStatus[],
  ): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.firedAt !== undefined) {
      sets.push('fired_at = ?');
      params.push(patch.firedAt);
    }
    if (patch.firedSessionId !== undefined) {
      sets.push('fired_session_id = ?');
      params.push(patch.firedSessionId);
    }
    if (patch.skipReason !== undefined) {
      sets.push('skip_reason = ?');
      params.push(patch.skipReason);
    }
    if (sets.length === 0) return false;
    params.push(id);
    let where = 'id = ?';
    if (fromStatuses) {
      where += ` AND status IN (${fromStatuses.map(() => '?').join(', ')})`;
      params.push(...fromStatuses);
    }
    const result = this.db
      .prepare(`UPDATE capture_triggers SET ${sets.join(', ')} WHERE ${where}`)
      .run(...params);
    return result.changes > 0;
  }

  async getCaptureTrigger(id: string): Promise<StoredCaptureTrigger | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM capture_triggers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapCaptureTriggerRow(row) : null;
  }

  async getCaptureTriggers(
    options: CaptureTriggerQueryOptions = {},
  ): Promise<StoredCaptureTrigger[]> {
    if (!this.db) throw new Error('Database not initialized');
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.connectionId) {
      where.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.status) {
      where.push('status = ?');
      params.push(options.status);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM capture_triggers ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[];
    return rows.map((row) => this.mapCaptureTriggerRow(row));
  }

  private mapCaptureTriggerRow(row: Record<string, unknown>): StoredCaptureTrigger {
    return {
      id: row.id as string,
      connectionId: row.connection_id as string,
      metricType: row.metric_type as string,
      anomalyType: row.anomaly_type as string,
      expiresAt: row.expires_at as number,
      createdAt: row.created_at as number,
      createdBy: (row.created_by as string | null) ?? undefined,
      status: row.status as StoredCaptureTrigger['status'],
      firedAt: (row.fired_at as number | null) ?? undefined,
      firedSessionId: (row.fired_session_id as string | null) ?? undefined,
      skipReason: (row.skip_reason as string | null) ?? undefined,
    };
  }

  async saveScheduledCapture(schedule: StoredScheduledCapture): Promise<string> {
    if (!this.db) throw new Error('Database not initialized');
    this.db
      .prepare(
        `INSERT INTO scheduled_captures
          (id, connection_id, interval_seconds, cron_expression, duration_ms, status,
           created_at, created_by, last_fired_at, last_fired_session_id, last_skip_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        schedule.id,
        schedule.connectionId,
        schedule.intervalSeconds ?? null,
        schedule.cronExpression ?? null,
        schedule.durationMs,
        schedule.status,
        schedule.createdAt,
        schedule.createdBy ?? null,
        schedule.lastFiredAt ?? null,
        schedule.lastFiredSessionId ?? null,
        schedule.lastSkipReason ?? null,
      );
    return schedule.id;
  }

  async updateScheduledCapture(id: string, patch: ScheduledCapturePatch): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.intervalSeconds !== undefined) {
      sets.push('interval_seconds = ?');
      params.push(patch.intervalSeconds);
    }
    if (patch.cronExpression !== undefined) {
      sets.push('cron_expression = ?');
      params.push(patch.cronExpression);
    }
    if (patch.durationMs !== undefined) {
      sets.push('duration_ms = ?');
      params.push(patch.durationMs);
    }
    if (patch.lastFiredAt !== undefined) {
      sets.push('last_fired_at = ?');
      params.push(patch.lastFiredAt);
    }
    if (patch.lastFiredSessionId !== undefined) {
      sets.push('last_fired_session_id = ?');
      params.push(patch.lastFiredSessionId);
    }
    if (patch.lastSkipReason !== undefined) {
      sets.push('last_skip_reason = ?');
      params.push(patch.lastSkipReason);
    }
    if (sets.length === 0) {
      return false;
    }
    params.push(id);
    const result = this.db
      .prepare(`UPDATE scheduled_captures SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return result.changes > 0;
  }

  async deleteScheduledCapture(id: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.prepare('DELETE FROM scheduled_captures WHERE id = ?').run(id);
    return result.changes > 0;
  }

  async getScheduledCapture(id: string): Promise<StoredScheduledCapture | null> {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare('SELECT * FROM scheduled_captures WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapScheduledCaptureRow(row) : null;
  }

  async getScheduledCaptures(
    options: ScheduledCaptureQueryOptions = {},
  ): Promise<StoredScheduledCapture[]> {
    if (!this.db) throw new Error('Database not initialized');
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.connectionId) {
      where.push('connection_id = ?');
      params.push(options.connectionId);
    }
    if (options.status) {
      where.push('status = ?');
      params.push(options.status);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_captures ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[];
    return rows.map((row) => this.mapScheduledCaptureRow(row));
  }

  async pruneOldCaptureSessions(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return chunkedSqliteDelete(
      this.db,
      'capture_sessions',
      "ended_at IS NOT NULL AND ended_at < ? AND status != 'running'",
      [cutoffTimestamp],
    );
  }

  async pruneOldCaptureChunks(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return chunkedSqliteDelete(this.db, 'capture_chunks', 'last_ts < ?', [cutoffTimestamp]);
  }

  async pruneOldCaptureTriggers(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return chunkedSqliteDelete(
      this.db,
      'capture_triggers',
      "created_at < ? AND status IN ('fired','skipped','expired','cancelled')",
      [cutoffTimestamp],
    );
  }

  async pruneOldScheduledCaptures(cutoffTimestamp: number): Promise<number> {
    if (!this.db) throw new Error('Database not initialized');
    return chunkedSqliteDelete(
      this.db,
      'scheduled_captures',
      "created_at < ? AND status = 'disabled'",
      [cutoffTimestamp],
    );
  }

  private mapScheduledCaptureRow(row: Record<string, unknown>): StoredScheduledCapture {
    return {
      id: row.id as string,
      connectionId: row.connection_id as string,
      intervalSeconds: (row.interval_seconds as number | null) ?? undefined,
      cronExpression: (row.cron_expression as string | null) ?? undefined,
      durationMs: row.duration_ms as number,
      status: row.status as StoredScheduledCapture['status'],
      createdAt: row.created_at as number,
      createdBy: (row.created_by as string | null) ?? undefined,
      lastFiredAt: (row.last_fired_at as number | null) ?? undefined,
      lastFiredSessionId: (row.last_fired_session_id as string | null) ?? undefined,
      lastSkipReason: (row.last_skip_reason as string | null) ?? undefined,
    };
  }

  getInvitationRepository(): InvitationRepository {
    return this.invitationRepo;
  }

  getActivityRepository(): ActivityRepository {
    return this.activityRepo;
  }

  getLogCaptureGapRepository(): LogCaptureGapRepository {
    return this.logCaptureGapRepo;
  }
}

function parseNodeSegmentsJson(raw: unknown): StoredCaptureSession['nodeSegments'] | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}


